import { createHost } from "@neo/host";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { createActivity } from "./wiring.js";

const T0 = 1_800_000_000_000;

function rig(host = createHost({ NEO_HOST: "mock" })) {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { now: T0 };
	const pending: { id: number; callback: () => void }[] = [];
	let nextId = 1;
	const timers: Timers = {
		setTimeout(callback) {
			const id = nextId++;
			pending.push({ id, callback });
			return id;
		},
		clearTimeout(handle) {
			const i = pending.findIndex((e) => e.id === handle);
			if (i >= 0) pending.splice(i, 1);
		},
	};
	const errors: unknown[] = [];
	const activity = createActivity({
		db,
		host,
		metrics: { snapshot: () => ({ kind: "snapshot", latest: null }) },
		docker: false,
		machines: false,
		version: "1",
		clock: () => state.now,
		timers,
		onError: (e) => errors.push(e),
	});
	async function tick(afterMs: number) {
		state.now += afterMs;
		pending.shift()?.callback();
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return { activity, host, tick, errors, db, state };
}

describe("createActivity and the hardware round", () => {
	test("builds the hardware collector from the host's hardware driver and helper, and saves its series", async () => {
		const h = rig();
		h.activity.start();
		await h.tick(0);
		for (let i = 0; i < 14; i++) await h.tick(5_000);
		h.activity.stop();
		const [tctl, power] = h.activity.service.hardwareSeries({
			names: ["cpu.temp.tctl", "power.package.w"],
			range: "1h",
		});
		expect(tctl?.points.length).toBeGreaterThan(0);
		expect(power?.points.length).toBeGreaterThan(0);
		expect(h.errors).toEqual([]);
	});

	test("power.read is called once per round, not more", async () => {
		const host = createHost({ NEO_HOST: "mock" });
		const calls: string[] = [];
		const call = host.helper.call.bind(host.helper);
		host.helper.call = (async (op: string, args: never) => {
			calls.push(op);
			return call(op as never, args);
		}) as typeof host.helper.call;
		const h = rig(host);
		h.activity.start();
		await h.tick(0);
		await h.tick(30_000);
		await h.tick(30_000);
		h.activity.stop();
		expect(calls.filter((c) => c === "power.read")).toHaveLength(3);
	});

	test("a helper that is not running is asked once, then left alone for five minutes (not on every round)", async () => {
		const host = createHost(
			{ NEO_HOST: "mock" },
			{ mockHelper: { running: false } },
		);
		let asked = 0;
		const call = host.helper.call.bind(host.helper);
		host.helper.call = (async (op: string, args: never) => {
			asked += 1;
			return call(op as never, args);
		}) as typeof host.helper.call;
		const h = rig(host);
		h.activity.start();
		await h.tick(0);
		await h.tick(30_000);
		h.activity.stop();
		expect(asked).toBe(1);
		const facts = await h.activity.service.hardwareFacts();
		expect(facts.sources.power?.ok).toBe(false);
		expect(facts.sources.cpu?.ok).toBe(true);
		expect(facts.sources.power?.reason).toMatch(/not running/);
	});
});
