import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { AddressTracker, MachineRuntime } from "./runtime.js";

describe("MachineRuntime", () => {
	test("remembers a start, replaces it and forgets it", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const runtime = new MachineRuntime(db);
		expect(runtime.startedAt("u")).toBeNull();
		runtime.set("u", 100);
		runtime.set("u", 200);
		expect(runtime.startedAt("u")).toBe(200);
		runtime.forget("u");
		expect(runtime.startedAt("u")).toBeNull();
		expect(runtime.stoppedAt("u")).toBeNull();
	});

	test("it survives a new instance on the same database", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		new MachineRuntime(db).set("u", 5);
		expect(new MachineRuntime(db).startedAt("u")).toBe(5);
	});

	function fresh() {
		const db = openDb(":memory:");
		runMigrations(db);
		return new MachineRuntime(db);
	}

	test("stop records stoppedAt, a start clears it, and a stopped machine has no uptime", () => {
		const runtime = fresh();
		runtime.set("u", 100);
		runtime.stopped("u", 500);
		expect(runtime.stoppedAt("u")).toBe(500);
		// the row stays (it is what "Ran 2 d ago" reads), but nothing says the machine runs
		expect(runtime.startedAt("u")).toBeNull();
		runtime.set("u", 900);
		expect(runtime.stoppedAt("u")).toBeNull();
		expect(runtime.startedAt("u")).toBe(900);
	});

	test("a stop is recorded once: a second event or poll keeps the first time", () => {
		const runtime = fresh();
		runtime.set("u", 100);
		runtime.stopped("u", 500);
		runtime.stopped("u", 700);
		runtime.reconcileStopped("u", 800);
		expect(runtime.stoppedAt("u")).toBe(500);
		// a new start and stop is a new time
		runtime.set("u", 1000);
		runtime.stopped("u", 1200);
		expect(runtime.stoppedAt("u")).toBe(1200);
	});

	test("a stop event for a machine that was never seen starting creates the row", () => {
		const runtime = fresh();
		runtime.stopped("u", 500);
		expect(runtime.stoppedAt("u")).toBe(500);
		expect(runtime.startedAt("u")).toBeNull();
	});

	test("restart reconciliation fills stoppedAt once", () => {
		const runtime = fresh();
		// neo saw the start, then was down while the machine stopped: the first poll that finds it stopped fills it
		runtime.set("u", 100);
		runtime.reconcileStopped("u", 5000);
		expect(runtime.stoppedAt("u")).toBe(5000);
		runtime.reconcileStopped("u", 9000);
		expect(runtime.stoppedAt("u")).toBe(5000);
		// a machine neo never saw start has no row: a poll does not invent a stop time
		runtime.reconcileStopped("never", 9000);
		expect(runtime.stoppedAt("never")).toBeNull();
	});

	test("a stop older than a missed start does not hide a running machine's uptime rules", () => {
		const runtime = fresh();
		runtime.set("u", 100);
		runtime.stopped("u", 500);
		// neo was down for the next start: the row still says stopped at 500 and started at 100, so no uptime is shown
		expect(runtime.startedAt("u")).toBeNull();
	});
});

function manualTimers() {
	const pending: { id: number; ms: number; callback: () => void }[] = [];
	let nextId = 1;
	const timers: Timers = {
		setTimeout(callback, ms) {
			const id = nextId++;
			pending.push({ id, ms, callback });
			return id;
		},
		clearTimeout(handle) {
			const index = pending.findIndex((e) => e.id === handle);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	return { timers, pending };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function tracker(
	answers: Array<
		{ ip: string; source: "agent" | "lease" | "arp" } | null | Error
	>,
) {
	const { timers, pending } = manualTimers();
	const changed: string[] = [];
	const agent: string[] = [];
	const errors: unknown[] = [];
	let call = 0;
	const t = new AddressTracker({
		driver: {
			addresses: async () => {
				const answer = answers[Math.min(call++, answers.length - 1)];
				if (answer instanceof Error) throw answer;
				return answer ?? null;
			},
		},
		onChange: (n) => changed.push(n),
		onAgent: (n) => agent.push(n),
		onError: (e) => errors.push(e),
		timers,
	});
	return { t, pending, changed, agent, errors, calls: () => call };
}

describe("AddressTracker", () => {
	test("poke looks up at once and, without an answer, again 10 s later up to 3 times", async () => {
		const r = tracker([null]);
		r.t.poke("dev");
		await settle();
		expect(r.calls()).toBe(1);
		expect(r.pending.map((p) => p.ms)).toEqual([10_000]);
		r.pending.shift()?.callback();
		await settle();
		expect(r.calls()).toBe(2);
		r.pending.shift()?.callback();
		await settle();
		expect(r.calls()).toBe(3);
		// three tries, then it gives up until the next poll
		expect(r.pending).toEqual([]);
		expect(r.t.get("dev")).toBeNull();
	});

	test("an answer stops the retries and is reported once", async () => {
		const r = tracker([null, { ip: "192.168.1.5", source: "arp" }]);
		r.t.poke("dev");
		await settle();
		r.pending.shift()?.callback();
		await settle();
		expect(r.t.get("dev")).toEqual({ ip: "192.168.1.5", source: "arp" });
		expect(r.changed).toEqual(["dev"]);
		expect(r.pending).toEqual([]);
	});

	test("refresh keeps a known address when an answer is empty, and reports a change", async () => {
		const r = tracker([
			{ ip: "10.0.0.2", source: "lease" },
			null,
			{ ip: "10.0.0.9", source: "agent" },
		]);
		await r.t.refresh(["dev"]);
		await r.t.refresh(["dev"]);
		expect(r.t.get("dev")?.ip).toBe("10.0.0.2");
		await r.t.refresh(["dev"]);
		expect(r.t.get("dev")).toEqual({ ip: "10.0.0.9", source: "agent" });
		expect(r.changed).toEqual(["dev", "dev"]);
	});

	test("the guest agent is announced once per start", async () => {
		const r = tracker([{ ip: "10.0.0.2", source: "agent" }]);
		await r.t.refresh(["dev"]);
		await r.t.refresh(["dev"]);
		expect(r.agent).toEqual(["dev"]);
		r.t.forget("dev");
		expect(r.t.get("dev")).toBeNull();
		await r.t.refresh(["dev"]);
		expect(r.agent).toEqual(["dev", "dev"]);
	});

	test("a failing lookup is reported and does not stop the others", async () => {
		const r = tracker([new Error("virsh is down")]);
		await r.t.refresh(["a", "b"]);
		expect(r.errors).toHaveLength(2);
	});

	test("forget cancels pending retries; stop cancels all", async () => {
		const r = tracker([null]);
		r.t.poke("dev");
		await settle();
		r.t.forget("dev");
		expect(r.pending).toEqual([]);
		r.t.poke("dev");
		await settle();
		r.t.stop();
		expect(r.pending).toEqual([]);
	});
});
