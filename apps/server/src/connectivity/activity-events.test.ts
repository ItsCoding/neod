import { afterEach, describe, expect, test } from "vitest";
import { ActivityEvents } from "../activity/events.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { activityEventSink, outageDuration } from "./events.js";
import { fail, off, ok, type ProbeResult } from "./probes.js";
import { OutageStore, ResultStore } from "./results.js";
import { ConnectivityService, type ProbeSpec } from "./service.js";
import { TargetStore } from "./targets.js";

// The monitor and the Activity events timeline, joined the way app.ts joins them: an outage that starts and ends is two
// lines of the timeline, once each.

const T0 = 20_000 * 24 * 3_600_000;
const SEC = 1000;
const keyOf = (s: ProbeSpec) => s.builtin ?? s.host ?? s.url ?? s.query ?? "";

const services: ConnectivityService[] = [];
afterEach(() => {
	for (const s of services.splice(0)) s.stop();
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { now: T0, ids: 0 };
	const clock = () => state.now;
	const timeline = new ActivityEvents({ db, clock });
	const answers = new Map<string, ProbeResult>([
		["tunnel", off("No Cloudflare tunnel is set up")],
		["tailscale", off("Tailscale is not installed")],
		["nas", off("No NAS share is set up")],
	]);
	const service = new ConnectivityService({
		db,
		clock,
		targets: new TargetStore(db, clock, () => `t${++state.ids}`),
		results: new ResultStore(db),
		outages: new OutageStore(db),
		probe: async (spec) => answers.get(keyOf(spec)) ?? ok(5),
		events: activityEventSink(timeline),
		onError: () => {},
		newId: () => `o${++state.ids}`,
		statsTtlMs: 0,
	});
	services.push(service);
	const advance = async (ms: number) => {
		state.now += ms;
		let before: number;
		do {
			before = state.ids;
			await service.tick();
		} while (state.ids > before);
	};
	return { state, timeline, service, answers, advance };
}

describe("an outage in the Activity events timeline", () => {
	test("a started outage is a warning line, its end an info line, each stored once", async () => {
		const { state, timeline, service, answers, advance } = setup();
		service.start();
		await advance(2 * SEC);
		expect(timeline.list()).toEqual([]);

		answers.set("8.8.8.8", fail("timeout", "No answer to a ping", "icmp"));
		answers.set("9.9.9.9", fail("timeout", "No answer to a ping", "icmp"));
		for (let i = 0; i < 3; i += 1) await advance(30 * SEC);
		const started = timeline.list();
		expect(started).toHaveLength(1);
		expect(started[0]).toMatchObject({
			kind: "outage",
			severity: "warn",
			title: "Internet offline",
			source: "connectivity",
		});
		expect(started[0]?.detail).toContain("Google 8.8.8.8");

		answers.delete("8.8.8.8");
		answers.delete("9.9.9.9");
		await advance(30 * SEC);
		const lines = timeline.list();
		expect(lines).toHaveLength(2);
		const ended = lines[0];
		expect(ended).toMatchObject({
			kind: "outage",
			severity: "info",
			source: "connectivity",
		});
		expect(ended?.title).toMatch(/^Internet back after \d+ (s|min)/);
		expect(lines[1]?.title).toBe("Internet offline");
		expect(state.now).toBeGreaterThan(T0);

		// the same outage again (a restart closing it, a repeated push) is not a third line
		await advance(30 * SEC);
		expect(timeline.list()).toHaveLength(2);
	});

	test("the dedupe key is per outage and per half", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const timeline = new ActivityEvents({ db, clock: () => T0 });
		const sink = activityEventSink(timeline);
		const event = {
			kind: "connectivity.outage.started" as const,
			outageId: "o1",
			scope: "internet",
			scopeName: "Internet",
			at: T0,
			startedAt: T0,
			targets: [],
		};
		sink.push(event);
		sink.push(event);
		sink.push({ ...event, kind: "connectivity.outage.ended", durationMs: 1 });
		sink.push({ ...event, outageId: "o2" });
		expect(timeline.list()).toHaveLength(3);
	});
});

describe("outageDuration", () => {
	test("seconds, minutes, hours", () => {
		expect(outageDuration(40_000)).toBe("40 s");
		expect(outageDuration(120_000)).toBe("2 min");
		expect(outageDuration(3_600_000)).toBe("1 h");
		expect(outageDuration(3_900_000)).toBe("1 h 5 min");
		expect(outageDuration(-5)).toBe("0 s");
	});
});
