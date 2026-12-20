import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { ActivityEvents, EVENT_CAP, EVENT_KEEP_MS } from "./events.js";

const NOW = 1_800_000_000_000;

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { now: NOW };
	const errors: unknown[] = [];
	const events = new ActivityEvents({
		db,
		clock: () => state.now,
		onError: (e) => errors.push(e),
	});
	return { db, state, events, errors };
}

const base = {
	at: NOW,
	kind: "deploy",
	title: "Deployed web",
	source: "stacks",
} as const;

describe("push", () => {
	test("stores an event and lists it newest first", () => {
		const { events } = setup();
		expect(events.push({ ...base, at: NOW - 10 })).toBe(true);
		expect(
			events.push({
				...base,
				at: NOW,
				title: "Second",
				severity: "warn",
				subjectKind: "stack",
				subjectKey: "web",
				detail: "why",
			}),
		).toBe(true);
		const list = events.list();
		expect(list.map((e) => e.title)).toEqual(["Second", "Deployed web"]);
		expect(list[0]).toMatchObject({
			kind: "deploy",
			severity: "warn",
			subjectKind: "stack",
			subjectKey: "web",
			detail: "why",
			source: "stacks",
		});
	});

	test("the same dedupe key is one event, however often a source pushes it", () => {
		const { events } = setup();
		const e = { ...base, dedupeKey: "deploy:x:1" };
		expect(events.push(e)).toBe(true);
		expect(events.push(e)).toBe(false);
		expect(events.push({ ...e, title: "again" })).toBe(false);
		expect(events.list()).toHaveLength(1);
		expect(events.push({ ...e, dedupeKey: "deploy:x:2" })).toBe(true);
	});

	test("the connectivity monitor's outage key (connectivity:<outageId>:<started|ended>) stores once per outage and state", () => {
		const { events } = setup();
		const outage = (id: string, state: "started" | "ended") => ({
			at: NOW,
			kind: "outage" as const,
			severity: state === "started" ? ("warn" as const) : ("info" as const),
			title: state === "started" ? "Internet offline" : "Internet back",
			source: "connectivity",
			dedupeKey: `connectivity:${id}:${state}`,
		});
		const id = "0123456789abcdefABCDEF";
		expect(events.push(outage(id, "started"))).toBe(true);
		expect(events.push(outage(id, "started"))).toBe(false);
		expect(events.push(outage(id, "ended"))).toBe(true);
		expect(events.push(outage(id, "ended"))).toBe(false);
		expect(events.push(outage("another", "started"))).toBe(true);
		expect(events.list().filter((e) => e.kind === "outage")).toHaveLength(3);
	});

	test("amend replaces the detail of the event under a dedupe key and nothing else", () => {
		const { events } = setup();
		events.push({ ...base, detail: "first", dedupeKey: "k" });
		events.push({ ...base, title: "other", dedupeKey: "k2" });
		events.amend("k", "3 times\nthis hour");
		const list = events.list();
		expect(list.find((e) => e.title === "Deployed web")?.detail).toBe(
			"3 times this hour",
		);
		expect(list.find((e) => e.title === "other")?.detail).toBeNull();
		events.amend("missing", "x");
	});

	test("text is one plain line: control characters become spaces, long text is cut", () => {
		const { events } = setup();
		events.push({
			...base,
			title: `a\nb\u0000c ${"x".repeat(300)}`,
			detail: `line1\r\nline2 ${"y".repeat(500)}`,
		});
		const [e] = events.list();
		expect(e?.title.includes("\n")).toBe(false);
		expect(e?.title.startsWith("a b c")).toBe(true);
		expect(e?.title.length).toBe(160);
		expect(e?.detail?.length).toBe(400);
		expect(e?.detail?.includes("\n")).toBe(false);
	});

	test("input that is not an event is refused without a throw, and reported", () => {
		const { events, errors } = setup();
		expect(events.push({ ...base, kind: "boom" as never })).toBe(false);
		expect(events.push({ ...base, title: "   " })).toBe(false);
		expect(events.push({ ...base, source: "" })).toBe(false);
		expect(events.list()).toEqual([]);
		expect(errors.length).toBe(3);
	});

	test("hostile text is stored as text only (it is a bound value)", () => {
		const { events, db } = setup();
		events.push({ ...base, title: "x'); drop table activity_event; --" });
		expect(events.list()[0]?.title).toContain("drop table");
		expect(
			db.$client.prepare("select count(*) from activity_event").pluck().get(),
		).toBe(1);
	});

	test("subscribers hear each stored event, not a repeat, and a failing one does not stop the push", () => {
		const { events, errors } = setup();
		const heard: string[] = [];
		events.subscribe(() => {
			throw new Error("listener broke");
		});
		const off = events.subscribe((e) => heard.push(e.title));
		events.push({ ...base, dedupeKey: "k" });
		events.push({ ...base, dedupeKey: "k" });
		expect(heard).toEqual(["Deployed web"]);
		expect(errors).toHaveLength(1);
		off();
		events.push({ ...base, title: "later" });
		expect(heard).toHaveLength(1);
	});
});

describe("list", () => {
	test("filters by time and by subject and limits", () => {
		const { events } = setup();
		for (let i = 0; i < 10; i++)
			events.push({
				...base,
				at: NOW + i,
				title: `e${i}`,
				subjectKind: i % 2 ? "stack" : "vm",
				subjectKey: i % 2 ? "web" : "uuid",
			});
		expect(events.list({ limit: 3 }).map((e) => e.title)).toEqual([
			"e9",
			"e8",
			"e7",
		]);
		expect(events.list({ since: NOW + 8 }).map((e) => e.title)).toEqual([
			"e9",
			"e8",
		]);
		expect(
			events
				.list({ subjectKind: "stack", subjectKey: "web" })
				.map((e) => e.title),
		).toEqual(["e9", "e7", "e5", "e3", "e1"]);
		expect(events.list({ subjectKind: "vm", subjectKey: "nope" })).toEqual([]);
	});
});

describe("retention", () => {
	test("events older than 30 days go, and so do those beyond the cap", () => {
		const { events, state, db } = setup();
		const insert = db.$client.prepare(
			"insert into activity_event (ts, kind, title, source) values (?, 'other', 't', 's')",
		);
		insert.run(NOW - EVENT_KEEP_MS - 1);
		insert.run(NOW - EVENT_KEEP_MS + 1);
		events.push({ ...base, title: "now" });
		expect(events.list({ limit: 200 }).map((e) => e.title)).toEqual([
			"now",
			"t",
		]);

		const many = db.$client.prepare(
			"insert into activity_event (ts, kind, title, source) values (?, 'other', 'bulk', 's')",
		);
		db.$client.transaction(() => {
			for (let i = 0; i < EVENT_CAP + 50; i++) many.run(NOW - 1000 + i);
		})();
		state.now += 11 * 60_000;
		events.push({ ...base, title: "trigger", at: state.now });
		const n = db.$client
			.prepare("select count(*) from activity_event")
			.pluck()
			.get() as number;
		expect(n).toBeLessThanOrEqual(EVENT_CAP + 1);
		expect(events.list({ limit: 1 })[0]?.title).toBe("trigger");
	});
});
