import { DEFAULT_TARGETS, TargetInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import type { ConnectivityEvent } from "./events.js";
import { fail, off, ok, type ProbeResult } from "./probes.js";
import { OutageStore, ResultStore } from "./results.js";
import { ConnectivityService, type ProbeSpec } from "./service.js";
import { TargetStore } from "./targets.js";

const T0 = 20_000 * 24 * 3_600_000;
const SEC = 1000;

let db: Db;
let now: number;
let events: ConnectivityEvent[];
let errors: string[];
let answers: Map<string, ProbeResult | "throw">;
let calls: string[];
const services: ConnectivityService[] = [];
let ids = 0;
const next = () => ++ids;

/** The key a default target answers under: its builtin, host, URL or query. */
const keyOf = (s: ProbeSpec) => s.builtin ?? s.host ?? s.url ?? s.query ?? "";

function build(over: { maxInFlight?: number } = {}) {
	const clock = () => now;
	const svc = new ConnectivityService({
		db,
		clock,
		targets: new TargetStore(db, clock, () => `t${next()}`),
		results: new ResultStore(db),
		outages: new OutageStore(db),
		probe: async (spec) => {
			calls.push(keyOf(spec));
			const answer = answers.get(keyOf(spec));
			if (answer === "throw") throw new Error("boom /secret");
			return answer ?? ok(5);
		},
		events: { push: (e) => events.push(e) },
		onError: (what) => errors.push(what),
		newId: () => `o${next()}`,
		statsTtlMs: 0,
		...over,
	});
	services.push(svc);
	return svc;
}

/** Moves the clock and runs the probes that are due (more than one tick when more are due than may run at once). */
async function advance(ms: number, svc: ConnectivityService) {
	now += ms;
	let before: number;
	do {
		before = calls.length;
		await svc.tick();
	} while (calls.length > before);
}

/** A stored target as the editor would send it back, with changes. */
const edited = (t: object, over: object) => {
	const { id, position, isDefault, ...input } = t as Record<string, unknown>;
	return TargetInput.parse({ ...input, ...over });
};

const INTERNET = ["1.1.1.1", "8.8.8.8", "9.9.9.9"];
const stateOf = (svc: ConnectivityService, builtinOrName: string) =>
	svc
		.status()
		.targets.find(
			(t) => t.builtin === builtinOrName || t.name === builtinOrName,
		)?.state;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = T0;
	events = [];
	errors = [];
	calls = [];
	answers = new Map<string, ProbeResult | "throw">([
		["tunnel", off("No Cloudflare tunnel is set up")],
		["tailscale", off("Tailscale is not installed")],
		["nas", off("No NAS share is set up")],
	]);
});
afterEach(() => {
	for (const s of services.splice(0)) s.stop();
});

describe("ConnectivityService start and the first round", () => {
	test("writes the defaults once, every enabled target is probed after the staggered start, and nothing runs before it is due", async () => {
		const svc = build();
		svc.start();
		expect(svc.status().targets).toHaveLength(DEFAULT_TARGETS.length);
		expect(svc.status().internet.state).toBe("unknown");
		await svc.tick();
		// only the first one is due at the very start; the others are spread over the next second and a bit
		expect(calls).toHaveLength(1);
		await advance(2 * SEC, svc);
		expect(new Set(calls).size).toBe(DEFAULT_TARGETS.length);
		const status = svc.status();
		expect(status.internet).toMatchObject({
			state: "up",
			up: 3,
			total: 3,
			quorum: 2,
		});
		expect(status.targets.find((t) => t.builtin === "nas")?.state).toBe("off");
		expect(
			status.targets.find((t) => t.name.startsWith("Cloudflare 1")),
		).toMatchObject({
			state: "up",
			latencyMs: 5,
		});
		expect(status.checkedAt).toBe(now);
	});

	test("a target is probed again only after its interval", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		const first = calls.length;
		await advance(10 * SEC, svc);
		expect(calls.length).toBe(first);
		await advance(30 * SEC, svc);
		expect(calls.length).toBe(first * 2);
	});

	test("at most maxInFlight probes run at once, and a target is not probed twice at the same time", async () => {
		let running = 0;
		let peak = 0;
		const gates: (() => void)[] = [];
		const n = 0;
		const clock = () => now;
		const svc = new ConnectivityService({
			db,
			clock,
			targets: new TargetStore(db, clock),
			results: new ResultStore(db),
			outages: new OutageStore(db),
			probe: async () => {
				running += 1;
				peak = Math.max(peak, running);
				await new Promise<void>((resolve) => gates.push(resolve));
				running -= 1;
				return ok(1);
			},
			onError: () => {},
			maxInFlight: 2,
			newId: () => `o${next()}`,
		});
		services.push(svc);
		svc.start();
		now += 5 * SEC;
		const first = svc.tick();
		await Promise.resolve();
		expect(peak).toBe(2);
		const second = svc.tick();
		await Promise.resolve();
		expect(peak).toBe(2);
		for (let i = 0; i < 20; i += 1) {
			for (const g of gates.splice(0)) g();
			await Promise.resolve();
		}
		await Promise.all([first, second]);
		expect(running).toBe(0);
	});

	test("a probe that throws is a failed probe and nothing of its message is shown", async () => {
		answers.set("8.8.8.8", "throw");
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		const target = svc
			.status()
			.targets.find((t) => t.name.startsWith("Google"));
		expect(target?.failures).toBe(1);
		expect(target?.detail).toBe("The check could not run");
		expect(JSON.stringify(svc.status())).not.toContain("secret");
	});

	test("results are stored (after the minute's flush) and show in the 24 hour stats", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		await advance(60 * SEC, svc);
		const cf = svc
			.status()
			.targets.find((t) => t.name.startsWith("Cloudflare 1"));
		expect(cf?.uptime.h24).toBe(1);
		expect(cf?.p50Ms).toBe(5);
		const row = db.$client
			.prepare("select count(*) from connectivity_result")
			.pluck()
			.get();
		expect(row).toBeGreaterThan(0);
	});
});

describe("an internet outage", () => {
	/** Three rounds of 30 s: the failure threshold of the defaults is 3. */
	async function failRounds(svc: ConnectivityService, rounds: number) {
		for (let i = 0; i < rounds; i += 1) await advance(30 * SEC, svc);
	}

	test("one of three failing keeps the internet up; two failing past the threshold is an outage, back-dated, with an error item and an event; recovery closes it", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		expect(svc.attention()).toEqual([]);

		answers.set("8.8.8.8", fail("timeout", "No answer to a ping", "icmp"));
		await failRounds(svc, 3);
		expect(stateOf(svc, "Google 8.8.8.8")).toBe("down");
		expect(svc.status().internet.state).toBe("up");
		expect(svc.attention()).toEqual([]);
		expect(events).toEqual([]);

		answers.set("9.9.9.9", fail("timeout", "No answer to a ping", "icmp"));
		const firstBad = now + 30 * SEC;
		await failRounds(svc, 3);
		expect(svc.status().internet).toMatchObject({
			state: "down",
			up: 1,
			total: 3,
		});
		// the outage begins when the second target started failing, not when the third failure was counted
		expect(svc.outages(10)[0]).toMatchObject({
			scope: "internet",
			endedAt: null,
			startedAt: firstBad,
		});
		expect(svc.status().internet.since).toBe(firstBad);
		const items = svc.attention();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: "connectivity-internet-down",
			level: "error",
			title: "No internet connection",
			href: "/network/connectivity",
		});
		expect(items[0]?.detail).toContain(
			"1 of 3 internet checks answer (2 are needed)",
		);
		expect(items[0]?.detail).toContain("The router answers");
		expect(events.map((e) => [e.kind, e.scope, e.scopeName])).toEqual([
			["connectivity.outage.started", "internet", "Internet"],
		]);

		answers.delete("9.9.9.9");
		answers.delete("8.8.8.8");
		await advance(30 * SEC, svc);
		expect(svc.status().internet.state).toBe("up");
		const [outage] = svc.outages(10);
		expect(outage).toMatchObject({
			scope: "internet",
			endedAt: now,
			durationMs: now - firstBad,
		});
		expect(outage?.targets.map((t) => t.name).sort()).toEqual([
			"Google 8.8.8.8",
			"Quad9 9.9.9.9",
		]);
		expect(svc.attention()).toEqual([]);
		expect(events.at(-1)).toMatchObject({
			kind: "connectivity.outage.ended",
			durationMs: now - firstBad,
		});
		expect(svc.status().internet.uptime.h24).toBeLessThan(1);
		expect(svc.status().internet.uptime.h24).toBeGreaterThan(0);
	});

	test("internetState() is the quorum state: unknown before the first round, down in an outage, up again after it", async () => {
		const svc = build();
		expect(svc.internetState()).toBe("unknown");
		svc.start();
		await advance(2 * SEC, svc);
		expect(svc.internetState()).toBe("up");
		answers.set("8.8.8.8", fail("timeout", "No answer to a ping", "icmp"));
		answers.set("9.9.9.9", fail("timeout", "No answer to a ping", "icmp"));
		await failRounds(svc, 3);
		expect(svc.internetState()).toBe("down");
		answers.delete("9.9.9.9");
		answers.delete("8.8.8.8");
		await advance(30 * SEC, svc);
		expect(svc.internetState()).toBe("up");
	});

	test("when the router is down as well, the item says to look at the router", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		for (const key of [...INTERNET, "gateway"])
			answers.set(key, fail("timeout", "No answer"));
		await failRounds(svc, 3);
		expect(svc.attention()[0]?.detail).toContain(
			"The router does not answer either",
		);
	});

	test("a lone service target going down is an outage of its own, not of the internet", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		answers.set(
			"tunnel",
			fail("unreachable", "cloudflared is running but not connected"),
		);
		await failRounds(svc, 3);
		expect(svc.status().internet.state).toBe("up");
		const [outage] = svc.outages(10);
		expect(outage).toMatchObject({
			scope: "default-tunnel",
			scopeName: "Cloudflare tunnel",
			endedAt: null,
		});
		const item = svc
			.attention()
			.find((i) => i.id === "connectivity-tunnel-down");
		expect(item).toMatchObject({ level: "warn" });
		expect(item?.detail).toContain("cloudflared is running but not connected");
		answers.delete("tunnel");
		answers.set("tunnel", ok(null));
		await advance(30 * SEC, svc);
		expect(svc.outages(10)[0]?.endedAt).toBe(now);
		expect(svc.attention()).toEqual([]);
	});

	test("an off target is not an outage and records nothing", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		await failRounds(svc, 4);
		expect(svc.outages(10)).toEqual([]);
		const nas = svc.status().targets.find((t) => t.builtin === "nas");
		expect(nas).toMatchObject({ state: "off", failures: 0 });
		expect(nas?.uptime.h24).toBeNull();
	});

	test("a slow NAS is a warning after three slow answers, and not for fast ones", async () => {
		answers.set("nas", ok(900));
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		await advance(30 * SEC, svc);
		expect(svc.attention()).toEqual([]);
		await advance(30 * SEC, svc);
		const [item] = svc.attention();
		expect(item).toMatchObject({ id: "connectivity-nas-slow", level: "warn" });
		expect(item?.detail).toContain("900 ms");
		answers.set("nas", ok(20));
		for (let i = 0; i < 5; i += 1) await advance(30 * SEC, svc);
		expect(svc.attention()).toEqual([]);
	});
});

describe("restart, edits and the editor's test", () => {
	test("an outage that was open when neod stopped ends at the last heartbeat with a note, and the new run starts fresh", async () => {
		const first = build();
		first.start();
		await advance(2 * SEC, first);
		for (const key of INTERNET) answers.set(key, fail("timeout", "No answer"));
		for (let i = 0; i < 3; i += 1) await advance(30 * SEC, first);
		expect(first.outages(10)[0]?.endedAt).toBeNull();
		const startedAt = first.outages(10)[0]?.startedAt as number;
		first.stop();
		const heartbeat = now;

		// neo is off for an hour
		now += 3_600_000;
		events = [];
		const second = build();
		second.start();
		const [old] = second.outages(10);
		expect(old).toMatchObject({
			endedAt: heartbeat,
			note: "The monitor was stopped",
			startedAt,
		});
		expect(events).toEqual([
			expect.objectContaining({
				kind: "connectivity.outage.ended",
				at: heartbeat,
				outageId: old?.id,
			}),
		]);
		expect(second.status().internet.state).toBe("unknown");
		// the internet is still down: three rounds and a new record opens
		for (let i = 0; i < 4; i += 1) await advance(30 * SEC, second);
		expect(second.outages(10).filter((o) => o.endedAt === null)).toHaveLength(
			1,
		);
		expect(second.outages(10)).toHaveLength(2);
	});

	test("every event names its outage, and an outage ended by a restart is never reported ended again by a later restart", async () => {
		const first = build();
		first.start();
		await advance(2 * SEC, first);
		for (const key of INTERNET) answers.set(key, fail("timeout", "No answer"));
		for (let i = 0; i < 3; i += 1) await advance(30 * SEC, first);
		const [open] = first.outages(10);
		expect(events).toEqual([
			expect.objectContaining({
				kind: "connectivity.outage.started",
				outageId: open?.id,
			}),
		]);
		first.stop();

		// neo starts, finds the open outage, ends it, and is stopped again before its next heartbeat
		events = [];
		now += 10 * SEC;
		const second = build();
		second.start();
		second.stop();
		const ended = events.filter((e) => e.outageId === open?.id);
		expect(ended.map((e) => e.kind)).toEqual(["connectivity.outage.ended"]);

		// a third start finds nothing open for it
		events = [];
		now += 10 * SEC;
		const third = build();
		third.start();
		expect(events.filter((e) => e.outageId === open?.id)).toEqual([]);
		third.stop();
		// and the end of the record did not move
		expect(
			db.$client
				.prepare("select ended_at, note from connectivity_outage where id = ?")
				.get(open?.id),
		).toMatchObject({ note: "The monitor was stopped" });
	});

	test("reading the status, the attention items and the history writes nothing; the minute timer does", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		const count = () =>
			db.$client
				.prepare("select count(*) from connectivity_result")
				.pluck()
				.get();
		const before = count();
		now += 10 * SEC;
		for (let i = 0; i < 5; i += 1) {
			svc.status();
			svc.attention();
			svc.history(svc.status().targets[2]?.id as string, "24h");
		}
		expect(count()).toBe(before);
		// reads still see what is only in memory
		expect(svc.status().targets[2]?.uptime.h24).toBe(1);
		await advance(60 * SEC, svc);
		expect(count()).toBeGreaterThan(before as number);
	});

	test("the first start's time is kept: uptime counts from it", async () => {
		const first = build();
		first.start();
		first.stop();
		const since = db.$client
			.prepare("select value from setting where key = 'connectivity.since'")
			.pluck()
			.get();
		expect(JSON.parse(since as string)).toBe(T0);
		now += 6 * 3_600_000;
		const second = build();
		second.start();
		expect(second.status().internet.uptime.h24).toBe(1);
	});

	test("deleting a target forgets its results and ends its outage; switching one off stops its probes and ends its outage", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		answers.set("gateway", fail("timeout", "No answer"));
		for (let i = 0; i < 3; i += 1) await advance(30 * SEC, svc);
		expect(
			svc.outages(10).find((o) => o.scope === "default-gateway")?.endedAt,
		).toBeNull();

		// switch off
		const store = new TargetStore(db, () => now);
		const gateway = store.get("default-gateway");
		if (!gateway) throw new Error("no gateway");
		store.update("default-gateway", edited(gateway, { enabled: false }));
		svc.changed("default-gateway");
		await svc.tick();
		expect(
			svc.status().targets.find((t) => t.id === "default-gateway"),
		).toMatchObject({
			state: "off",
			detail: "Switched off",
		});
		expect(
			svc.outages(10).find((o) => o.scope === "default-gateway")?.endedAt,
		).toBe(now);
		const before = calls.filter((c) => c === "gateway").length;
		await advance(60 * SEC, svc);
		expect(calls.filter((c) => c === "gateway").length).toBe(before);

		// delete another: its rows go
		const dns = "default-dns";
		await advance(30 * SEC, svc);
		svc.status();
		store.remove(dns);
		svc.changed(dns, "removed");
		expect(
			db.$client
				.prepare("select count(*) from connectivity_result where target_id = ?")
				.pluck()
				.get(dns),
		).toBe(0);
		expect(svc.status().targets.map((t) => t.id)).not.toContain(dns);
	});

	test("a target that was edited starts again from unknown", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		expect(stateOf(svc, "Google 8.8.8.8")).toBe("up");
		const store = new TargetStore(db, () => now);
		const google = store.get("default-google");
		if (!google) throw new Error("no target");
		store.update("default-google", edited(google, { host: "8.8.4.4" }));
		svc.changed("default-google");
		expect(stateOf(svc, "Google 8.8.8.8")).toBe("unknown");
	});

	test("the quorum setting is read on the next evaluation", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		answers.set("9.9.9.9", fail("timeout", "x"));
		answers.set("8.8.8.8", fail("timeout", "x"));
		for (let i = 0; i < 3; i += 1) await advance(30 * SEC, svc);
		expect(svc.status().internet.state).toBe("down");
		new TargetStore(db, () => now).setSettings({ quorum: 1 });
		svc.changed();
		expect(svc.status().internet).toMatchObject({ state: "up", quorum: 1 });
		expect(svc.outages(10)[0]?.endedAt).toBe(now);
	});

	test("test() probes a definition without storing anything, and is limited to 12 a minute", async () => {
		const svc = build();
		svc.start();
		const value = TargetInput.parse({
			name: "Try",
			kind: "tcp",
			group: "network",
			host: "192.168.1.20",
			port: 22,
		});
		answers.set("192.168.1.20", ok(3));
		expect(await svc.test(value)).toMatchObject({
			outcome: "ok",
			latencyMs: 3,
		});
		expect(
			db.$client
				.prepare("select count(*) from connectivity_result")
				.pluck()
				.get(),
		).toBe(0);
		for (let i = 1; i < 12; i += 1) await svc.test(value);
		await expect(svc.test(value)).rejects.toThrow(/too many checks/i);
		now += 61 * SEC;
		await expect(svc.test(value)).resolves.toBeDefined();
	});

	test("history of a target comes from its results and an unknown id is NOT_FOUND", async () => {
		const svc = build();
		svc.start();
		await advance(2 * SEC, svc);
		const live = svc.history("default-cloudflare", "1h");
		expect(live.points.length).toBeGreaterThan(0);
		expect(() => svc.history("nope", "24h")).toThrow(/no such target/i);
	});

	test("listeners hear about a finished probe and an edit, and a listener that throws is reported, not fatal", async () => {
		const svc = build();
		svc.start();
		const heard = vi.fn();
		svc.onChange(heard);
		svc.onChange(() => {
			throw new Error("listener");
		});
		await advance(2 * SEC, svc);
		expect(heard).toHaveBeenCalled();
		expect(errors).toContain("connectivity listener");
		const count = heard.mock.calls.length;
		svc.changed();
		expect(heard.mock.calls.length).toBe(count + 1);
	});

	test("a probe that finishes after stop is ignored", async () => {
		let release: () => void = () => {};
		const clock = () => now;
		const svc = new ConnectivityService({
			db,
			clock,
			targets: new TargetStore(db, clock),
			results: new ResultStore(db),
			outages: new OutageStore(db),
			probe: () =>
				new Promise<ProbeResult>((resolve) => {
					release = () => resolve(ok(1));
				}),
			onError: () => {},
		});
		svc.start();
		const running = svc.tick();
		svc.stop();
		release();
		await running;
		expect(
			db.$client
				.prepare("select count(*) from connectivity_result")
				.pluck()
				.get(),
		).toBe(0);
	});
});
