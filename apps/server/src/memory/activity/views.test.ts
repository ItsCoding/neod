import { randomBytes } from "node:crypto";
import {
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryActivityEvent,
	MemoryDays,
	MemoryLimits,
	MemorySpend,
	MemoryTimeline,
	type MemoryTimelineEntry,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { SecretStore } from "../../secrets/store.js";
import { createFacts, type FactInput, type Facts } from "../facts/store.js";
import { createActivityKeys, createFactKeys } from "../keys.js";
import { type Activity, createActivity } from "./store.js";
import { type ActivityViews, createActivityViews } from "./views.js";

// What the timeline and usage screens are answered with. Every value here is made up.
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RESET = NOW + 50 * HOUR;
const ACCOUNT = "0123456789abcdef";

let db: Db;
let clock: number;
let activity: Activity;
let views: ActivityViews;
let facts: Facts;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	clock = NOW;
	const secrets = new SecretStore(db, randomBytes(32), () => clock);
	const keys = createActivityKeys(secrets);
	activity = createActivity({ db, keys, clock: () => clock });
	facts = createFacts({
		db,
		keys: createFactKeys(secrets),
		clock: () => clock,
	});
	views = createActivityViews({ db, activity, facts, clock: () => clock });
	for (const id of ["p1", "p2"])
		db.$client
			.prepare(
				"insert into memory_project (id, name, created_at) values (?, ?, 1)",
			)
			.run(id, `garden-${id}`);
	computer("laptop", NOW);
	computer("desk", NOW);
});
afterEach(() => db.$client.close());

function computer(id: string, lastSeenAt: number) {
	db.$client
		.prepare(
			"insert into memory_device (id, name, platform, token_id, created_at, last_seen_at) values (?, ?, 'linux', ?, 1, ?)",
		)
		.run(id, id, `t-${id}`, lastSeenAt);
}
function conversation(id: string, key: string, at: number, device = "laptop") {
	db.$client
		.prepare(
			"insert into memory_session (id, project_id, device_id, external_id, title, started_at, last_at, rows) values (?, 'p1', ?, ?, 'Raise the garden beds', ?, ?, 4)",
		)
		.run(id, device, key, at, at + HOUR);
}

const send = (
	events: MemoryActivityEvent[],
	from: Partial<Parameters<Activity["add"]>[0]> = {},
) =>
	activity.add(
		{
			device: "laptop",
			project: "p1",
			session: "claude-1",
			full: true,
			...from,
		},
		events,
	);

let serial = 0;
const usage = (
	at = NOW - HOUR,
	extra: Partial<Extract<MemoryActivityEvent, { type: "usage" }>> = {},
): MemoryActivityEvent => ({
	type: "usage",
	key: `t:main:${serial++}`,
	at,
	model: "claude-opus-5-6",
	agent: false,
	input: 100,
	output: 10,
	cacheRead: 1000,
	cacheWrite: 40,
	...extra,
});
const limit = (
	percent: number,
	at = NOW - HOUR,
	extra: Partial<Extract<MemoryActivityEvent, { type: "limit" }>> = {},
): MemoryActivityEvent => ({
	type: "limit",
	at,
	window: "seven_day",
	percent,
	resetsAt: RESET,
	account: ACCOUNT,
	...extra,
});
const commit = (sha: string, at = NOW - HOUR): MemoryActivityEvent => ({
	type: "commit",
	at,
	sha: sha.repeat(40),
	author: sha.repeat(16),
	nth: 0,
	branch: "main",
	added: 12,
	removed: 3,
	files: 2,
	subject: "raise the beds",
	byClaude: true,
});

const week = { from: NOW - 7 * DAY, to: NOW + DAY };
const timeline = (extra: object = {}) =>
	MemoryTimeline.parse(views.timeline({ ...week, ...extra }));
const of = <K extends MemoryTimelineEntry["kind"]>(
	entries: MemoryTimelineEntry[],
	kind: K,
) =>
	entries.filter(
		(e): e is Extract<MemoryTimelineEntry, { kind: K }> => e.kind === kind,
	);

describe("settings", () => {
	test("start as the defaults and are kept", () => {
		expect(views.settings()).toEqual(MEMORY_TIMELINE_DEFAULTS);
		views.setSettings({ ...MEMORY_TIMELINE_DEFAULTS, dayEnds: 4 });
		expect(views.settings().dayEnds).toBe(4);
	});
});

describe("timeline", () => {
	test("sessions, their commits and pull requests, and notes, newest first", () => {
		conversation("s-1", "claude-1", NOW - 3 * HOUR);
		send([
			usage(NOW - 3 * HOUR),
			commit("a", NOW - 2 * HOUR),
			{ type: "pr", at: NOW - HOUR, number: 7, action: "created" },
			{ type: "pr", at: NOW - HOUR / 2, number: 7, action: "merged" },
		]);
		activity.notes.add("p1", NOW - 10, "order the soil");
		const found = timeline();
		expect(found.entries.map((e) => e.kind)).toEqual([
			"note",
			"pr",
			"commit",
			"session",
		]);
		expect(of(found.entries, "session")[0]).toMatchObject({
			session: "s-1",
			key: "claude-1",
			title: "Raise the garden beds",
			tokens: 150,
			model: "claude-opus-5-6",
			late: null,
		});
		expect(of(found.entries, "commit")[0]).toMatchObject({
			session: "s-1",
			subject: "raise the beds",
		});
		expect(of(found.entries, "pr")).toEqual([
			expect.objectContaining({ number: 7, state: "merged", session: "s-1" }),
		]);
		expect(found.first).toBe(NOW - 3 * HOUR);
	});

	test("filters by kind, project and computer", () => {
		conversation("s-1", "claude-1", NOW - 3 * HOUR);
		send([commit("a")]);
		activity.notes.add(null, NOW - 10, "little time");
		expect(timeline({ kinds: ["commit"] }).entries.map((e) => e.kind)).toEqual([
			"commit",
		]);
		expect(timeline({ project: "p2" }).entries).toEqual([]);
		// a note is of no computer
		expect(
			timeline({ device: "laptop" }).entries.some((e) => e.kind === "note"),
		).toBe(false);
	});

	test("a session of an Only facts folder has no title", () => {
		send([usage()], { full: false, session: "claude-facts" });
		expect(of(timeline().entries, "session")).toEqual([
			expect.objectContaining({
				session: null,
				key: "claude-facts",
				title: "",
				tokens: 150,
			}),
		]);
	});

	test("a session over several days stands on each, with that day's tokens", () => {
		conversation("s-1", "claude-1", NOW - 2 * DAY);
		db.$client
			.prepare("update memory_session set last_at = ? where id = 's-1'")
			.run(NOW - HOUR);
		send([
			usage(NOW - 2 * DAY),
			usage(NOW - DAY),
			usage(NOW - DAY + 1),
			usage(NOW - HOUR),
		]);
		const found = of(timeline({ zone: "UTC" }).entries, "session");
		expect(found.map((e) => [e.at, e.tokens])).toEqual([
			[NOW - HOUR, 150],
			[NOW - DAY, 300],
			[NOW - 2 * DAY, 150],
		]);
		expect(new Set(found.map((e) => e.session))).toEqual(new Set(["s-1"]));
	});

	test("a session that only spans the days asked for, and did nothing in them, stands on none", () => {
		conversation("s-1", "claude-1", NOW - 10 * DAY);
		db.$client
			.prepare("update memory_session set last_at = ? where id = 's-1'")
			.run(NOW - HOUR);
		send([usage(NOW - 10 * DAY), usage(NOW - HOUR)]);
		const found = views.timeline({
			from: NOW - 6 * DAY,
			to: NOW - 3 * DAY,
			zone: "UTC",
		});
		expect(of(found.entries, "session")).toEqual([]);
	});

	test("which day a report belongs to is the asked zone's, and the day's end", () => {
		// 23:30 UTC and 00:30 UTC are one day in Europe/Berlin, two in UTC
		const at = Date.parse("2026-12-20T23:30:00Z");
		clock = at + 4 * HOUR;
		send([usage(at), usage(at + HOUR)]);
		const sessions = (zone: string) =>
			of(
				views.timeline({ from: at - DAY, to: at + DAY, zone }).entries,
				"session",
			).map((e) => e.tokens);
		expect(sessions("Europe/Berlin")).toEqual([300]);
		expect(sessions("UTC")).toEqual([150, 150]);
		views.setSettings({ ...MEMORY_TIMELINE_DEFAULTS, dayEnds: 4 });
		expect(sessions("UTC")).toEqual([300]);
	});

	test("a late delivery is named, for a day", () => {
		clock = NOW - 2 * HOUR;
		send([commit("b", NOW - 3 * DAY)]);
		clock = NOW;
		const found = timeline();
		expect(of(found.entries, "commit")[0]?.late).toBe(NOW - 2 * HOUR);
		expect(found.late).toEqual([{ device: "laptop", count: 1 }]);
		clock = NOW + DAY;
		expect(views.timeline(week).late).toEqual([]);
	});

	test("reports a computer could not keep are named for a week", () => {
		activity.lost("laptop", 12);
		expect(timeline().lost).toEqual([{ device: "laptop", count: 12 }]);
		expect(timeline({ device: "desk" }).lost).toEqual([]);
		clock = NOW + 8 * DAY;
		expect(views.timeline(week).lost).toEqual([]);
	});

	test("a computer not heard from that was in use is said to be silent", () => {
		send([usage(NOW - 2 * DAY)]);
		db.$client
			.prepare("update memory_device set last_seen_at = ?")
			.run(NOW - 2 * DAY);
		// "desk" was not in use
		expect(timeline().silent).toEqual([
			{ device: "laptop", since: NOW - 2 * DAY },
		]);
	});

	test("a switched-off source is in no answer", () => {
		send([
			usage(),
			limit(10),
			commit("c"),
			{ type: "pr", at: NOW - HOUR, number: 7, action: "created" },
		]);
		views.setSettings({
			...MEMORY_TIMELINE_DEFAULTS,
			collect: { usage: false, git: false, prs: false, usageOff: [] },
		});
		expect(timeline().entries).toEqual([]);
		expect(views.limits(0).accounts).toEqual([]);
		expect(views.spend({ period: "30d", by: "project" }).rows).toEqual([]);
		expect(views.days({ ...week, by: "model" }).rows).toEqual([]);
	});

	test("a computer whose usage is switched off has no tokens and no limits", () => {
		send([usage(), limit(10)]);
		send([usage()], { device: "desk", session: "claude-2" });
		views.setSettings({
			...MEMORY_TIMELINE_DEFAULTS,
			collect: { ...MEMORY_TIMELINE_DEFAULTS.collect, usageOff: ["laptop"] },
		});
		expect(views.limits(0).accounts).toEqual([]);
		expect(
			views.spend({ period: "30d", by: "computer" }).rows.map((r) => r.key),
		).toEqual(["desk"]);
	});
});

describe("limits", () => {
	test("two computers reporting one window make one line", () => {
		send([limit(20, NOW - 2 * HOUR)]);
		send([limit(30, NOW - HOUR, { resetsAt: RESET + 3000 })], {
			device: "desk",
		});
		const { accounts } = MemoryLimits.parse(views.limits(0));
		expect(accounts).toHaveLength(1);
		expect(accounts[0]?.devices).toEqual(["laptop", "desk"]);
		expect(accounts[0]?.limits).toHaveLength(1);
		expect(accounts[0]?.limits[0]).toMatchObject({
			window: "seven_day",
			percent: 30,
			device: "desk",
			asOf: NOW - HOUR,
			samples: [
				{ at: NOW - 2 * HOUR, percent: 20 },
				{ at: NOW - HOUR, percent: 30 },
			],
			earlier: false,
		});
		expect(accounts[0]?.limits[0]?.forecast?.verdict).toBeDefined();
	});

	test("two accounts make two", () => {
		send([limit(20)]);
		send([limit(70, NOW - HOUR, { account: "fedcba9876543210" })], {
			device: "desk",
		});
		expect(views.limits(0).accounts.map((a) => a.devices)).toEqual([
			["laptop"],
			["desk"],
		]);
	});

	test("a reading without an account belongs to the only one known", () => {
		send([limit(20, NOW - 2 * HOUR)]);
		send([limit(25, NOW - HOUR, { account: "" })], { device: "desk" });
		expect(views.limits(0).accounts).toHaveLength(1);
	});

	test("a window that is over says so, and the one before can be asked", () => {
		send([
			limit(90, NOW - 9 * DAY, { resetsAt: NOW - 8 * DAY }),
			limit(40, NOW - 2 * DAY, { resetsAt: NOW - DAY }),
		]);
		const now = views.limits(0).accounts[0]?.limits[0];
		expect(now).toMatchObject({ percent: null, forecast: null, earlier: true });
		const before = views.limits(1).accounts[0]?.limits[0];
		expect(before).toMatchObject({ percent: 90, earlier: false });
	});
});

describe("spend", () => {
	const spend = (by: "computer" | "project" | "model") =>
		MemorySpend.parse(views.spend({ period: "week", by }));

	test("a row's part of the limit follows its share of the cost", () => {
		send([usage(NOW - 2 * HOUR, { cost: 3 }), limit(40)]);
		send([usage(NOW - HOUR, { cost: 1 })], {
			device: "desk",
			session: "claude-2",
		});
		const found = spend("computer");
		expect(found.rows).toEqual([
			{
				key: "laptop",
				tokens: 150,
				cacheRead: 1000,
				costUsd: 3,
				limitPart: 30,
			},
			{ key: "desk", tokens: 150, cacheRead: 1000, costUsd: 1, limitPart: 10 },
		]);
		expect(found.total).toEqual({
			tokens: 300,
			cacheRead: 2000,
			costUsd: 4,
			unpriced: 0,
		});
		expect(found.from).toBe(RESET - 7 * DAY);
	});

	test("a request without a price counts in the shares at its model's rate, and the total says it is left out", () => {
		send([usage(NOW - 2 * HOUR, { cost: 3 }), limit(40)]);
		send([usage(NOW - HOUR)], { device: "desk", session: "claude-2" });
		const found = spend("computer");
		expect(
			found.rows.map((r) => [r.key, r.costUsd, Math.round(r.limitPart ?? 0)]),
		).toEqual([
			["laptop", 3, 20],
			["desk", null, 20],
		]);
		expect(found.total).toMatchObject({ costUsd: 3, unpriced: 150 });
	});

	test("a model nothing has a price for leaves every share open, not the others too high", () => {
		send([
			usage(NOW - 2 * HOUR, { cost: 3 }),
			usage(NOW - HOUR, { model: "claude-next-1" }),
			limit(40),
		]);
		const found = spend("model");
		expect(found.rows.map((r) => r.limitPart)).toEqual([null, null]);
		expect(found.total).toMatchObject({ costUsd: 3, unpriced: 150 });
	});

	test("no cost means no part and no invented 0", () => {
		send([usage(), limit(40)]);
		expect(spend("project").rows[0]).toMatchObject({
			costUsd: null,
			limitPart: null,
		});
		expect(spend("project").total.costUsd).toBeNull();
	});

	test("cost switched off is in no row", () => {
		send([usage(NOW - HOUR, { cost: 3 }), limit(40)]);
		views.setSettings({ ...MEMORY_TIMELINE_DEFAULTS, cost: false });
		expect(spend("model").rows[0]?.costUsd).toBeNull();
		// the part of the limit is no amount of money: it stays
		expect(spend("model").rows[0]?.limitPart).toBe(40);
	});
});

describe("folders answered No", () => {
	const count = (model: string, tokens: number) =>
		db.$client
			.prepare(
				"insert into memory_count (device_id, hour, model, input, output, cache_read, cache_write) values ('laptop', ?, ?, ?, 0, 0, 0)",
			)
			.run(NOW - (NOW % HOUR) - HOUR, model, tokens);
	const spend = () =>
		MemorySpend.parse(views.spend({ period: "week", by: "project" }));

	test("their part of a limit is estimated at the model's cost per token", () => {
		send([usage(NOW - 2 * HOUR, { cost: 3 }), limit(40)]);
		// half as many tokens as the request that cost 3
		count("claude-opus-5-6", 575);
		const [known, unnamed] = spend().rows;
		expect(known).toMatchObject({ key: "p1", costUsd: 3 });
		expect(known?.limitPart).toBeCloseTo((40 * 3) / 4.5);
		expect(unnamed).toMatchObject({ key: null, tokens: 575, costUsd: null });
		expect(unnamed?.limitPart).toBeCloseTo((40 * 1.5) / 4.5);
	});

	test("with a model nothing was paid for, no part is shown at all", () => {
		send([usage(NOW - 2 * HOUR, { cost: 3 }), limit(40)]);
		count("claude-haiku-5-5", 575);
		expect(spend().rows.map((row) => row.limitPart)).toEqual([null, null]);
	});
});

describe("days", () => {
	test("tokens by the hour, and a day nobody reported is not zero", () => {
		send([usage(NOW - 3 * DAY), usage(NOW - 3 * DAY + 1)]);
		db.$client
			.prepare("update memory_device set last_seen_at = ?")
			.run(NOW - 2 * DAY);
		const found = MemoryDays.parse(views.days({ ...week, by: "project" }));
		expect(found.rows).toEqual([
			{
				at: Math.floor((NOW - 3 * DAY) / HOUR) * HOUR,
				key: "p1",
				tokens: 300,
			},
		]);
		expect(found.noReport).toEqual([
			{ from: week.from, to: NOW - 3 * DAY },
			{ from: NOW - 2 * DAY, to: NOW },
		]);
	});

	test("with nothing reported ever, every day is unknown", () => {
		expect(views.days({ ...week, by: "model" })).toEqual({
			rows: [],
			noReport: [{ from: week.from, to: NOW }],
		});
	});
});

describe("without what GitHub told", () => {
	// for a computer: it names its repository itself, so this would let it read what the owner's key can
	test("no title, no address, no state and no pull request that only GitHub knows", () => {
		const url = "https://github.com/example-user/garden/pull/4";
		send([{ type: "pr", at: NOW - HOUR, number: 4, action: "created", url }]);
		for (const number of [4, 9])
			activity.github.put("p1", {
				number,
				url: `https://github.com/example-user/garden/pull/${number}`,
				title: "MARKERtitle from GitHub",
				state: "merged",
				openedAt: NOW - 2 * HOUR,
				mergedAt: NOW - HOUR,
				closedAt: NOW - HOUR,
			});
		const found = views.timeline({ ...week }, { github: false });
		expect(
			found.entries.flatMap((e) =>
				e.kind === "pr" ? [[e.number, e.title, e.url, e.state]] : [],
			),
		).toEqual([[4, null, null, "open"]]);
		expect(JSON.stringify(found)).not.toContain("MARKERtitle");
		expect(JSON.stringify(timeline())).toContain("MARKERtitle");
	});
});

describe("facts on the timeline", () => {
	const fact = (text: string, extra: Partial<FactInput> = {}) =>
		facts.add({
			project: "p1",
			kind: "decision",
			text,
			level: "said",
			origin: "session",
			source: { type: "none", device: "laptop" },
			happenedAt: NOW - HOUR,
			...extra,
		}).fact as NonNullable<ReturnType<Facts["add"]>["fact"]>;
	const shown = (extra: object = {}) =>
		timeline(extra).entries.flatMap((e) => (e.kind === "fact" ? [e.text] : []));

	test("a fact stands on its day, newest first among the rest", () => {
		const made = fact("The beds get cedar boards", {
			happenedAt: NOW - 2 * DAY,
		});
		send([usage(NOW - HOUR)]);
		const entries = timeline().entries;
		expect(entries.map((e) => e.kind)).toEqual(["session", "fact"]);
		expect(entries[1]).toEqual({
			kind: "fact",
			at: NOW - 2 * DAY,
			id: made.id,
			project: "p1",
			factKind: "decision",
			level: "said",
			text: "The beds get cedar boards",
		});
		expect(timeline().first).toBe(NOW - 2 * DAY);
	});

	test("only what happened in the range, and only facts of a project", () => {
		fact("in the week");
		fact("long ago", { happenedAt: NOW - 30 * DAY });
		fact("of no project", { project: null });
		expect(shown()).toEqual(["in the week"]);
	});

	test("the filters for project, computer and kind hold", () => {
		fact("from the laptop");
		fact("from the desk", { source: { type: "none", device: "desk" } });
		fact("of the other project", { project: "p2" });
		expect(shown({ project: "p2" })).toEqual(["of the other project"]);
		expect(shown({ device: "desk" })).toEqual(["from the desk"]);
		expect(shown({ kinds: ["commit"] })).toEqual([]);
		expect(shown({ kinds: ["fact"] })).toHaveLength(3);
	});

	test("a wrong or replaced fact is not shown", () => {
		const wrong = fact("The shed is green");
		const old = fact("The gate opens inwards");
		facts.markWrong([wrong.id]);
		facts.correct(old.id, "The gate opens outwards");
		expect(shown()).toEqual(["The gate opens outwards"]);
	});

	test("more facts than one page of the store holds are all there", () => {
		for (let i = 0; i < 201; i++) fact(`board number ${i} is cut`);
		expect(shown()).toHaveLength(201);
		expect(timeline().more).toBe(false);
	});
});
