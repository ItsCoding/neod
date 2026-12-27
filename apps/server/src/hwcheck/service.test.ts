import { createMockHwcheck, type MockHwcheckOptions } from "@neo/host";
import {
	AttentionItem,
	type BoxId,
	type HwDiskMode,
	type HwPart,
	NeoError,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { hwCheck } from "../db/schema.js";
import type { NetMeasure } from "./net.js";
import { type HwBoxes, HwcheckService } from "./service.js";
import type { HwTarget, LocalHelper } from "./target.js";

// The service on the mock host's scripted check (the same helper operations and the same report format as the real script) and a
// fake second box. The clock is fake: the pause between two looks advances it, so a check of "five seconds" takes no time.

const T0 = 1_800_000_000_000;
const BOX2: BoxId = "box-0a1b2c3d";
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

interface RigOptions {
	local?: MockHwcheckOptions;
	remote?: MockHwcheckOptions;
	busy?: (box: BoxId) => Promise<string | null>;
	busyNow?: (box: BoxId) => string | null;
	boxLink?: string;
	measure?: (
		conn: unknown,
		seconds: number,
		signal: AbortSignal,
	) => Promise<NetMeasure>;
	lostMs?: number;
	graceMs?: number;
	lateMs?: number;
	stuckMs?: number;
	stopWaitMs?: number;
	noBoxes?: boolean;
	/** While this returns a promise, the pause between two looks waits for it. */
	hold?: () => Promise<void> | null;
}

function rig(o: RigOptions = {}) {
	let t = T0;
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const local = createMockHwcheck({ durationMs: 5000, ...o.local }, () => t);
	const remote = createMockHwcheck({ durationMs: 5000, ...o.remote }, () => t);
	const calls: string[] = [];
	const errors: string[] = [];
	let remoteDown = false;
	const helper: LocalHelper = {
		call: async (op, args) => {
			calls.push(`local ${op}`);
			return local.call(op as never, args) as never;
		},
	};
	const boxes: HwBoxes = {
		list: () => [
			{
				id: "local",
				name: "neo-host",
				link: "online",
				memoryBytes: 16 * 1024 ** 3,
				diskFreeBytes: 500 * 1024 ** 3,
			},
			{
				id: BOX2,
				name: "box-2",
				link: o.boxLink ?? "online",
				memoryBytes: 8 * 1024 ** 3,
				diskFreeBytes: 200 * 1024 ** 3,
			},
		],
		connection: () =>
			({
				call: async (_name: string, p: { op: string; args: unknown }) => {
					if (remoteDown) throw new Error("connection lost");
					calls.push(`box ${p.op}`);
					return remote.call(p.op as never, p.args);
				},
				stream: async () => {
					throw new Error("no stream in this rig");
				},
			}) as never,
	};
	let n = 0;
	const service = new HwcheckService({
		db,
		clock: () => t,
		local: helper,
		boxes: o.noBoxes ? undefined : boxes,
		localFacts: async () => ({
			memoryAvailableBytes: 12 * 1024 ** 3,
			diskFreeBytes: 400 * 1024 ** 3,
		}),
		busy: o.busy,
		busyNow: o.busyNow,
		runningMachines: async (box) => (box === "local" ? 2 : 0),
		pollMs: 1000,
		lostMs: o.lostMs,
		startGraceMs: o.graceMs,
		lateStartMs: o.lateMs,
		stuckMs: o.stuckMs,
		stopWaitMs: o.stopWaitMs,
		netSeconds: 10,
		newId: () => {
			n += 1;
			return n.toString(16).padStart(16, "0");
		},
		measure: o.measure as never,
		onError: (what, error) => errors.push(`${what}: ${String(error)}`),
		sleep: async (ms) => {
			const held = o.hold?.();
			if (held) await held;
			t += ms;
		},
	});
	cleanup.push(() => {
		// nothing keeps running: every check of these tests is waited for; the timers of a hanging check are cleared
		void service.stop();
	});
	/** Replaces what the service's target of a box does (a start that throws, a status that says something else). */
	const patch = (
		over: (real: HwTarget) => Partial<HwTarget>,
		only?: BoxId,
	): void => {
		const inner = service as unknown as {
			targetOf: (id: BoxId) => HwTarget;
		};
		const real = inner.targetOf.bind(service);
		inner.targetOf = (id) => {
			const target = real(id);
			return only && id !== only ? target : { ...target, ...over(target) };
		};
	};
	return {
		service,
		db,
		calls,
		errors,
		/** The scripted unit of this box (to start a check behind the service's back). */
		unit: local,
		patch,
		advance: (ms: number) => {
			t += ms;
		},
		now: () => t,
		takeRemoteDown: (down: boolean) => {
			remoteDown = down;
		},
	};
}

const all = (box: BoxId = "local", disk: HwDiskMode = "quick") => ({
	box,
	parts: ["memory", "disk", "cpu"] as HwPart[],
	disk,
	installPackages: true,
});

describe("prepare", () => {
	test("says what the check would write and which packages it would install, and starts nothing", async () => {
		const { service, calls, db } = rig();
		const plan = await service.prepare({
			box: "local",
			parts: ["memory", "disk", "cpu"],
			disk: "quick",
		});
		expect(plan.refusal).toBeNull();
		expect(plan.boxName).toBe("neo-host");
		expect(plan.installPackages.sort()).toEqual([
			"fio",
			"memtester",
			"smartmontools",
			"sysbench",
		]);
		expect(plan.diskWriteBytes).toBe(10 * 1024 ** 3);
		expect(plan.memoryTestBytes).toBeGreaterThan(0);
		expect(plan.memoryEstimated).toBe(false);
		expect(plan.runningMachines).toBe(2);
		expect(plan.minutes).toBeGreaterThan(0);
		expect(calls).toEqual(["local hwcheck.status"]);
		expect(db.select().from(hwCheck).all()).toEqual([]);
	});

	test("only the packages of the chosen parts are listed", async () => {
		const { service } = rig();
		const plan = await service.prepare({
			box: "local",
			parts: ["cpu"],
			disk: "quick",
		});
		expect(plan.installPackages).toEqual(["sysbench"]);
	});

	test("another box: memory is a guess and says so; the numbers come from what the box reported", async () => {
		const { service } = rig({ remote: { toolsMissing: false } });
		const plan = await service.prepare({
			box: BOX2,
			parts: ["memory", "disk"],
			disk: "full",
		});
		expect(plan.boxName).toBe("box-2");
		expect(plan.memoryEstimated).toBe(true);
		expect(plan.installPackages).toEqual([]);
		// full: all free space except 10 % and at least 20 GiB
		expect(plan.diskWriteBytes).toBe(Math.round(200 * 1024 ** 3 * 0.9));
	});

	test("refuses while something else runs on the box, with its reason", async () => {
		const { service } = rig({ busy: async () => "A backup is running" });
		const plan = await service.prepare({
			box: "local",
			parts: ["cpu"],
			disk: "quick",
		});
		expect(plan.refusal).toBe("A backup is running");
	});

	test("refuses a box that is not reachable, and the network test with no second box", async () => {
		const off = rig({ boxLink: "offline" });
		expect(
			(await off.service.prepare({ box: BOX2, parts: ["cpu"], disk: "quick" }))
				.refusal,
		).toMatch(/not reachable/);
		expect(
			(
				await off.service.prepare({
					box: "local",
					parts: ["network"],
					disk: "quick",
				})
			).refusal,
		).toMatch(/second box/);
		const none = rig({ noBoxes: true });
		expect(
			(
				await none.service.prepare({
					box: "local",
					parts: ["network"],
					disk: "quick",
				})
			).refusal,
		).toMatch(/second box/);
	});

	test("an unknown box is NOT_FOUND", async () => {
		const { service } = rig();
		await expect(
			service.prepare({ box: "box-ffffffff", parts: ["cpu"], disk: "quick" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a box that was removed is refused by start, cancel and the drive read too, and nothing is saved or sent to it", async () => {
		const { service, calls, db } = rig();
		await expect(service.start(all("box-ffffffff"))).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(service.cancel("box-ffffffff")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(service.smart("box-ffffffff")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(service.status("box-ffffffff")).toBeNull();
		expect(db.select().from(hwCheck).all()).toHaveLength(0);
		expect(calls).toEqual([]);
	});
});

describe("start and follow", () => {
	test("runs the three unit parts, saves the result and ends as succeeded", async () => {
		const { service, calls } = rig();
		const run = await service.start(all());
		expect(run.state).toBe("running");
		expect(service.status("local")).toMatchObject({
			id: run.id,
			box: "local",
			state: "running",
		});
		await service.ended("local");
		expect(service.status("local")).toBeNull();
		const done = service.get(run.id);
		expect(done.state).toBe("succeeded");
		expect(done.endedAt).not.toBeNull();
		expect(done.verdict).toBe("good");
		expect(done.result?.memory).toBeDefined();
		expect(done.result?.disk?.drives[0]?.model).toMatch(/NVMe/);
		expect(done.result?.cpu).toBeDefined();
		expect(done.result?.network).toBeUndefined();
		// the owner agreed, so the unit was asked to install
		expect(calls.filter((c) => c === "local hwcheck.start")).toHaveLength(1);
	});

	test("the packages are installed only when the owner agreed", async () => {
		const { service, db, calls } = rig();
		await expect(
			service.start({ ...all(), installPackages: false }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(calls).not.toContain("local hwcheck.start");
		expect(db.select().from(hwCheck).all()).toEqual([]);
		// with the tools there already nothing is needed
		const ready = rig({ local: { toolsMissing: false } });
		await ready.service.start({ ...all(), installPackages: false });
		await ready.service.ended("local");
		expect(ready.service.history()[0]?.state).toBe("succeeded");
	});

	test("one check per box at a time; two boxes can be checked together", async () => {
		const { service } = rig({ remote: { toolsMissing: false } });
		await service.start(all());
		await expect(service.start(all())).rejects.toMatchObject({
			code: "CONFLICT",
		});
		const second = await service.start(all(BOX2));
		expect(second.box).toBe(BOX2);
		await service.ended("local");
		await service.ended(BOX2);
		expect(service.history().map((r) => r.state)).toEqual([
			"succeeded",
			"succeeded",
		]);
	});

	test("two starts that arrive together: one wins", async () => {
		const { service } = rig({ local: { toolsMissing: false } });
		const results = await Promise.allSettled([
			service.start(all()),
			service.start(all()),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		await service.ended("local");
		expect(service.history()).toHaveLength(1);
	});

	test("work that began while the box was looked at keeps the check from being written down or started", async () => {
		const why = "A disk is being set up or formatted. Wait until that is done.";
		const { service, calls, db } = rig({
			busy: async () => null,
			busyNow: () => why,
		});
		await expect(service.start(all())).rejects.toMatchObject({
			code: "CONFLICT",
			message: why,
		});
		expect(JSON.stringify(calls)).not.toContain("start");
		expect(db.select().from(hwCheck).all()).toEqual([]);
	});

	test("refuses while a backup, move, update or disk job runs, and starts nothing", async () => {
		const { service, calls, db } = rig({
			busy: async () => "An update is running on this server",
		});
		await expect(service.start(all())).rejects.toMatchObject({
			code: "CONFLICT",
			message: "An update is running on this server",
		});
		expect(calls).toEqual([]);
		expect(db.select().from(hwCheck).all()).toEqual([]);
	});

	test("refuses a box that is offline and a network test with no second box", async () => {
		const off = rig({ boxLink: "offline" });
		await expect(off.service.start(all(BOX2))).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(
			off.service.start({
				box: "local",
				parts: ["network"],
				disk: "quick",
				installPackages: false,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a failing start is recorded as failed and frees the box", async () => {
		const { service, errors, advance } = rig({
			local: { toolsMissing: false },
		});
		const original = service as unknown as { targetOf: (id: BoxId) => unknown };
		const real = original.targetOf.bind(service);
		original.targetOf = (id) => ({
			...(real(id) as object),
			start: async () => {
				throw new NeoError("CONFLICT", "the unit could not be started");
			},
		});
		await expect(service.start(all())).rejects.toThrow(/could not be started/);
		expect(service.status("local")).toBeNull();
		expect(service.history()[0]).toMatchObject({
			state: "failed",
			message: "the unit could not be started",
		});
		expect(errors).toEqual([]);
		original.targetOf = real;
		advance(1000);
		await service.start(all());
		await service.ended("local");
		expect(service.history()[0]?.state).toBe("succeeded");
	});

	test("a disk that reads back wrong is bad and says it holds less than it claims", async () => {
		const { service } = rig({ local: { scenario: "bad-disk" } });
		const run = await service.start(all());
		await service.ended("local");
		const done = service.get(run.id);
		expect(done.state).toBe("succeeded");
		expect(done.verdict).toBe("bad");
		expect(done.result?.disk?.verdict).toBe("bad");
		expect(done.result?.disk?.summary).toMatch(/less than it claims/i);
	});

	test("a memory fault is bad, a throttling processor is a warning", async () => {
		const fault = rig({ local: { scenario: "fault" } });
		const a = await fault.service.start(all());
		await fault.service.ended("local");
		expect(fault.service.get(a.id).result?.memory?.verdict).toBe("bad");
		const slow = rig({ local: { scenario: "throttle" } });
		const b = await slow.service.start(all());
		await slow.service.ended("local");
		expect(slow.service.get(b.id).result?.cpu?.verdict).toBe("warning");
	});

	test("the quick disk test says it covers only the part that was tested", async () => {
		const { service } = rig();
		const run = await service.start({
			...all(),
			parts: ["disk"],
			disk: "quick",
		});
		await service.ended("local");
		const disk = service.get(run.id).result?.disk;
		expect(disk?.mode).toBe("quick");
		expect(JSON.stringify(disk)).toMatch(/only|part that was tested/i);
	});
});

describe("cancel", () => {
	test("asks the unit to stop and ends as cancelled", async () => {
		let release: () => void = () => {};
		let hold: Promise<void> | null = null;
		const r = rig({
			local: { toolsMissing: false },
			hold: () => hold,
		});
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const run = await r.service.start(all());
		expect(r.service.status("local")?.cancelling).toBe(false);
		await r.service.cancel("local");
		expect(r.service.status("local")?.message).toBe("Cancelling");
		// the fact is data, not the words of the message (the next look at the box writes its own line over them)
		expect(r.service.status("local")?.cancelling).toBe(true);
		release();
		hold = null;
		await r.service.ended("local");
		expect(r.calls).toContain("local hwcheck.cancel");
		expect(r.service.get(run.id)).toMatchObject({
			state: "cancelled",
			message: "Cancelled",
		});
		// the box is free again
		await r.service.start(all());
		await r.service.ended("local");
	});

	test("with nothing running it is NOT_FOUND", async () => {
		const { service } = rig();
		await expect(service.cancel("local")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("a box that goes away", () => {
	test("is followed again when it comes back within the time", async () => {
		let looks = 0;
		// the box goes quiet for two looks in the middle of the check
		const r = rig({
			remote: { toolsMissing: false },
			hold: () => {
				looks += 1;
				if (looks === 2) r.takeRemoteDown(true);
				if (looks === 4) r.takeRemoteDown(false);
				return null;
			},
			lostMs: 60_000,
		});
		await r.service.start(all(BOX2));
		await r.service.ended(BOX2);
		expect(looks).toBeGreaterThan(4);
		expect(r.service.history()[0]).toMatchObject({
			state: "succeeded",
			verdict: "good",
		});
	});

	test("is given up as interrupted after the time without contact", async () => {
		const r = rig({ remote: { toolsMissing: false }, lostMs: 5000 });
		await r.service.start(all(BOX2));
		r.takeRemoteDown(true);
		await r.service.ended(BOX2);
		const run = r.service.history()[0];
		expect(run?.state).toBe("interrupted");
		expect(run?.message).toMatch(/Lost contact with box-2/);
		expect(r.service.status(BOX2)).toBeNull();
	});

	test("the unit that never shows up fails after the grace time", async () => {
		const r = rig({ local: { toolsMissing: false }, graceMs: 3000 });
		const target = (
			r.service as unknown as {
				targetOf: (id: BoxId) => Record<string, unknown>;
			}
		).targetOf.bind(r.service);
		(r.service as unknown as { targetOf: (id: BoxId) => unknown }).targetOf = (
			id,
		) => ({
			...target(id),
			start: async () => {},
		});
		await r.service.start(all());
		await r.service.ended("local");
		expect(r.service.history()[0]).toMatchObject({ state: "failed" });
		expect(r.service.history()[0]?.message).toMatch(/did not start/);
	});
});

describe("network part", () => {
	const measured: NetMeasure = {
		upBytes: 1_100_000_000,
		upMs: 10_000,
		downBytes: 1_000_000_000,
		downMs: 10_000,
	};

	test("is measured by box 1 against the other box and labelled as through ssh", async () => {
		const seen: number[] = [];
		const r = rig({
			measure: async (_conn, seconds) => {
				seen.push(seconds);
				return measured;
			},
		});
		const run = await r.service.start({
			box: "local",
			parts: ["network"],
			disk: "quick",
			installPackages: false,
		});
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("succeeded");
		expect(seen).toEqual([10]);
		expect(done.result?.network).toMatchObject({
			peer: "box-2",
			via: "ssh",
		});
		expect(done.result?.network?.upMbps).toBeGreaterThan(800);
		expect(done.result?.network?.note).toMatch(/ssh/);
		// no unit was started for the network alone
		expect(r.calls.filter((c) => c.includes("hwcheck.start"))).toEqual([]);
	});

	test("checking box 2 measures between box 1 and box 2 too, after the unit parts", async () => {
		const r = rig({
			remote: { toolsMissing: false },
			measure: async () => measured,
		});
		const run = await r.service.start({
			box: BOX2,
			parts: ["cpu", "network"],
			disk: "quick",
			installPackages: false,
		});
		await r.service.ended(BOX2);
		const done = r.service.get(run.id);
		expect(done.state).toBe("succeeded");
		expect(done.result?.cpu).toBeDefined();
		expect(done.result?.network?.peer).toBe("box-2");
	});

	test("a measurement that fails is unknown, the check still ends as succeeded", async () => {
		const r = rig({
			measure: async () => {
				throw new Error("the box did not answer");
			},
		});
		const run = await r.service.start({
			box: "local",
			parts: ["network"],
			disk: "quick",
			installPackages: false,
		});
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("succeeded");
		expect(done.result?.network?.verdict).toBe("unknown");
		expect(done.result?.network?.summary).toMatch(/did not finish/);
	});

	test("cancelling during the measurement ends it as cancelled", async () => {
		const r = rig({
			measure: (_conn, _seconds, signal) =>
				new Promise<NetMeasure>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		});
		const run = await r.service.start({
			box: "local",
			parts: ["network"],
			disk: "quick",
			installPackages: false,
		});
		await new Promise((resolve) => setImmediate(resolve));
		await r.service.cancel("local");
		await r.service.ended("local");
		expect(r.service.get(run.id).state).toBe("cancelled");
	});
});

describe("history, compare and prune", () => {
	test("history lists newest first, by box, with a limit", async () => {
		const r = rig({
			local: { toolsMissing: false },
			remote: { toolsMissing: false },
		});
		await r.service.start({ ...all(), parts: ["cpu"] });
		await r.service.ended("local");
		r.advance(1000);
		await r.service.start({ ...all(BOX2), parts: ["cpu"] });
		await r.service.ended(BOX2);
		r.advance(1000);
		await r.service.start({ ...all(), parts: ["cpu"] });
		await r.service.ended("local");
		const list = r.service.history();
		expect(list).toHaveLength(3);
		expect(list[0]?.startedAt).toBeGreaterThan(list[1]?.startedAt ?? 0);
		expect(r.service.history({ box: BOX2 })).toHaveLength(1);
		expect(r.service.history({ limit: 2 })).toHaveLength(2);
		expect(r.service.count()).toBe(3);
	});

	test("compare puts the two results side by side and says which is better", async () => {
		const r = rig({ local: { toolsMissing: false } });
		const a = await r.service.start({ ...all(), parts: ["cpu", "disk"] });
		await r.service.ended("local");
		r.advance(1000);
		const b = await r.service.start({ ...all(), parts: ["cpu", "disk"] });
		await r.service.ended("local");
		const cmp = r.service.compare(a.id, b.id);
		expect(cmp.a.id).toBe(a.id);
		expect(cmp.rows.map((row) => row.key)).toContain("cpu.single");
		expect(cmp.rows.find((row) => row.key === "cpu.single")?.better).toBe(
			"same",
		);
		expect(() => r.service.compare(a.id, "ffffffffffffffff")).toThrow(
			/No such check/,
		);
	});

	test("only the newest 50 per box are kept", async () => {
		const r = rig({ local: { toolsMissing: false } });
		for (let i = 0; i < 52; i += 1) {
			r.advance(10);
			await r.service.start({ ...all(), parts: ["cpu"] });
			await r.service.ended("local");
		}
		expect(r.service.history({ limit: 100 })).toHaveLength(50);
	});
});

describe("smart", () => {
	test("reads the drives of a box on its own", async () => {
		const r = rig({ local: { toolsMissing: false } });
		const drives = await r.service.smart("local");
		expect(drives[0]).toMatchObject({ model: expect.stringMatching(/NVMe/) });
	});

	test("is refused while a check runs there", async () => {
		const r = rig({ local: { toolsMissing: false } });
		await r.service.start(all());
		await expect(r.service.smart("local")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await r.service.ended("local");
	});

	test("a box that is away is UNAVAILABLE", async () => {
		const r = rig({ boxLink: "offline" });
		await expect(r.service.smart(BOX2)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});

describe("recover and stop", () => {
	const insertRunning = (
		r: ReturnType<typeof rig>,
		id: string,
		box: BoxId,
		parts: HwPart[],
	) =>
		r.db
			.insert(hwCheck)
			.values({
				id,
				box,
				boxName: box === "local" ? "neo-host" : "box-2",
				state: "running",
				parts: JSON.stringify(parts),
				disk: "quick",
				actor: null,
				startedAt: r.now(),
			})
			.run();

	test("stopping neod leaves the check running in its unit: the row stays open and no cancel is sent", async () => {
		const r = rig({ local: { toolsMissing: false } });
		await r.service.start(all());
		const id = r.service.history()[0]?.id as string;
		// neod restarts: a new service on the same database, the unit of the box goes on
		await r.service.stop();
		expect(r.service.status("local")).toBeNull();
		expect(r.service.get(id).state).toBe("running");
		expect(r.calls).not.toContain("local hwcheck.cancel");
	});

	test("a check that ended while neod was away is settled from its report", async () => {
		const r = rig({ local: { toolsMissing: false } });
		const run = await r.service.start(all());
		await r.service.stop();
		r.advance(10_000);
		// a new neod
		const again = new HwcheckService(
			(
				r.service as unknown as {
					d: ConstructorParameters<typeof HwcheckService>[0];
				}
			).d,
		);
		again.recover();
		await again.ended("local");
		expect(again.get(run.id)).toMatchObject({
			state: "succeeded",
			verdict: "good",
		});
	});

	test("a check whose unit is gone (the box was restarted) is interrupted", async () => {
		const r = rig({ local: { toolsMissing: false } });
		insertRunning(r, "00000000000000aa", "local", ["cpu"]);
		r.service.recover();
		await r.service.ended("local");
		expect(r.service.get("00000000000000aa")).toMatchObject({
			state: "interrupted",
		});
		expect(r.service.get("00000000000000aa").message).toMatch(/restarted/);
	});

	test("a network-only check or a removed box is interrupted at once", () => {
		const r = rig();
		insertRunning(r, "00000000000000bb", "local", ["network"]);
		insertRunning(r, "00000000000000cc", "box-ffffffff", ["cpu"]);
		r.service.recover();
		expect(r.service.get("00000000000000bb").state).toBe("interrupted");
		expect(r.service.get("00000000000000cc")).toMatchObject({
			state: "interrupted",
			message: "The box was removed",
		});
	});
});

describe("a start call that failed", () => {
	const timeout = () =>
		new NeoError("UNAVAILABLE", "the box did not answer in time");

	test("after the box started the unit all the same: the check is followed to its end", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.patch((real) => ({
			start: async (args) => {
				await real.start(args);
				throw timeout();
			},
		}));
		const run = await r.service.start(all());
		expect(run.state).toBe("running");
		expect(r.service.status("local")).toMatchObject({ id: run.id });
		await r.service.ended("local");
		expect(r.service.get(run.id)).toMatchObject({
			state: "succeeded",
			verdict: "good",
		});
		// the failure is logged, not hidden
		expect(r.errors.join()).toContain("hwcheck.start");
	});

	test("when the box starts it only a little later (its helper was busy), it is still followed", async () => {
		const r = rig({ local: { toolsMissing: false } });
		let later: (() => Promise<void>) | null = null;
		let looks = 0;
		r.patch((real) => ({
			start: async (args) => {
				later = () => real.start(args);
				throw timeout();
			},
			status: async () => {
				looks += 1;
				if (later && looks >= 3) {
					const go = later;
					later = null;
					await go();
				}
				return real.status();
			},
		}));
		const run = await r.service.start(all());
		expect(r.service.status("local")?.message).toMatch(/Waiting for the box/);
		await r.service.ended("local");
		expect(r.service.get(run.id).state).toBe("succeeded");
	});

	test("when nothing ever starts, the row fails after the longer wait, not after the usual one", async () => {
		const r = rig({
			local: { toolsMissing: false },
			graceMs: 5000,
			lateMs: 40_000,
		});
		r.patch(() => ({
			start: async () => {
				throw timeout();
			},
		}));
		const run = await r.service.start(all());
		const began = r.now();
		await r.service.ended("local");
		expect(r.service.get(run.id).state).toBe("failed");
		expect(r.service.get(run.id).message).toMatch(/did not start/);
		expect(r.now() - began).toBeGreaterThanOrEqual(40_000);
		expect(r.service.status("local")).toBeNull();
	});

	test("a start that the box refused fails at once", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.patch(() => ({
			start: async () => {
				throw new NeoError("CONFLICT", "neod is being updated");
			},
		}));
		await expect(r.service.start(all())).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(r.service.history()[0]?.state).toBe("failed");
		expect(r.service.status("local")).toBeNull();
	});

	/** A check that was given up as "did not start" and then starts anyway: nothing follows it. */
	async function orphan() {
		const r = rig({ local: { toolsMissing: false }, lateMs: 3000 });
		let later: (() => Promise<void>) | null = null;
		r.patch((real) => ({
			start: async (args) => {
				later = () => real.start(args);
				throw timeout();
			},
		}));
		const run = await r.service.start(all());
		await r.service.ended("local");
		expect(r.service.get(run.id).state).toBe("failed");
		await (later as unknown as () => Promise<void>)();
		return { r, run };
	}

	test("one that runs with no row following it is found by the plan, and can be cancelled", async () => {
		const { r, run } = await orphan();
		const plan = await r.service.prepare({
			box: "local",
			parts: ["cpu"],
			disk: "quick",
		});
		expect(plan.refusal).toMatch(/already running/);
		expect(r.service.status("local")).toMatchObject({ id: run.id });
		expect(r.service.get(run.id).state).toBe("running");
		await r.service.cancel("local");
		await r.service.ended("local");
		expect(r.service.get(run.id).state).toBe("cancelled");
	});

	test("cancel finds it too, with no look at the plan first", async () => {
		const { r, run } = await orphan();
		expect(r.service.status("local")).toBeNull();
		await r.service.cancel("local");
		await r.service.ended("local");
		expect(r.service.get(run.id)).toMatchObject({ state: "cancelled" });
	});

	test("a unit that no row knows can still be cancelled", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.unit.call("hwcheck.start", {
			run: "ffffffffffffffff",
			parts: ["cpu"],
			disk: "quick",
			install: false,
		});
		await r.service.cancel("local");
		expect(r.calls).toContain("local hwcheck.cancel");
		expect((r.unit.call("hwcheck.status", {}) as { state: string }).state).toBe(
			"cancelled",
		);
	});
});

describe("a cancel", () => {
	test("while packages are installed says that it waits for the installation", async () => {
		let release: () => void = () => {};
		let hold: Promise<void> | null = null;
		const r = rig({ local: { toolsMissing: false }, hold: () => hold });
		r.patch((real) => ({
			status: async () => {
				const s = await real.status();
				return s.state === "running" ? { ...s, part: "install" } : s;
			},
		}));
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const run = await r.service.start(all());
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(r.service.status("local")?.installing).toBe(true);
		await r.service.cancel("local");
		expect(r.service.status("local")?.message).toMatch(/installation is over/);
		release();
		hold = null;
		await r.service.ended("local");
		expect(r.service.get(run.id).state).toBe("cancelled");
	});

	test("is sent again while the unit still runs, so one that came too early (or was not taken) is not lost", async () => {
		const r = rig({ local: { toolsMissing: false, durationMs: 60_000 } });
		let sent = 0;
		r.patch(() => ({
			cancel: async () => {
				sent += 1;
			},
		}));
		const run = await r.service.start(all());
		await r.service.cancel("local");
		await r.service.ended("local");
		expect(sent).toBeGreaterThan(2);
		expect(r.service.get(run.id).state).toBe("cancelled");
	});

	test("isRunning says whether a check holds the box", async () => {
		const r = rig({ local: { toolsMissing: false } });
		expect(r.service.isRunning("local")).toBe(false);
		await r.service.start(all());
		expect(r.service.isRunning("local")).toBe(true);
		expect(r.service.isRunning(BOX2)).toBe(false);
		await r.service.ended("local");
		expect(r.service.isRunning("local")).toBe(false);
	});
});

describe("good only with evidence", () => {
	const cutBefore =
		(marker: string, state?: "cancelled") => (real: HwTarget) => ({
			status: async () => {
				const s = await real.status();
				if (s.state !== "done" || !s.report) return s;
				return {
					...s,
					...(state ? { state } : {}),
					report: s.report.split(marker)[0] ?? "",
				};
			},
		});

	test("a report with no processor part and no end is not a success, and its verdict is unknown", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.patch(cutBefore("@@ section cpu"));
		const run = await r.service.start(all());
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/incomplete.*cpu/);
		// what is there is kept, and the part that is missing keeps the whole from being "good"
		expect(done.result?.memory?.verdict).toBe("good");
		expect(done.result?.disk?.verdict).toBe("good");
		expect(done.result?.cpu).toBeUndefined();
		expect(done.verdict).toBe("unknown");
	});

	test("a report whose end is missing is incomplete even when every part is there", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.patch((real) => ({
			status: async () => {
				const s = await real.status();
				return s.report
					? { ...s, report: s.report.replace(/@@ end done\n?$/, "") }
					: s;
			},
		}));
		const run = await r.service.start(all());
		await r.service.ended("local");
		expect(r.service.get(run.id)).toMatchObject({ state: "failed" });
		expect(r.service.get(run.id).message).toMatch(/end is missing/);
	});

	test("a check cancelled after the memory part keeps what it measured, and is unknown, not good", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.patch(cutBefore("@@ section disk", "cancelled"));
		const run = await r.service.start(all());
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("cancelled");
		expect(done.result?.memory?.verdict).toBe("good");
		expect(done.verdict).toBe("unknown");
	});

	test("a bad part still shows as bad when other parts are missing", async () => {
		const r = rig({ local: { toolsMissing: false, scenario: "fault" } });
		r.patch(cutBefore("@@ section disk", "cancelled"));
		const run = await r.service.start(all());
		await r.service.ended("local");
		expect(r.service.get(run.id).verdict).toBe("bad");
	});
});

describe("good only when the check ran to its end", () => {
	test("a check cancelled during the processor test: its processor part is unknown and the check is not good", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.patch((real) => ({
			status: async () => {
				const s = await real.status();
				if (s.state !== "done" || !s.report) return s;
				// the report as the script leaves it when it is stopped in the all-threads run: the single run is whole
				return {
					...s,
					state: "cancelled" as const,
					report: s.report.split("@@ begin raw sysbench_multi")[0] ?? "",
				};
			},
		}));
		const run = await r.service.start(all());
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("cancelled");
		expect(done.result?.cpu).toMatchObject({
			singleScore: 1180.4,
			multiScore: null,
			verdict: "unknown",
		});
		expect(done.result?.memory?.verdict).toBe("good");
		expect(done.verdict).toBe("unknown");
	});

	test("a sysbench that the kernel killed in the all-threads run: the check ends, but the processor is unknown and so is the whole", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.patch((real) => ({
			status: async () => {
				const s = await real.status();
				return s.report
					? {
							...s,
							report: s.report.replace(
								"@@ kv sysbench_multi_exit=0",
								"@@ kv sysbench_multi_exit=137",
							),
						}
					: s;
			},
		}));
		const run = await r.service.start(all());
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("succeeded");
		expect(done.result?.cpu?.verdict).toBe("unknown");
		expect(done.verdict).toBe("unknown");
	});

	test("a check that was cancelled is never good, even when every part it has is", async () => {
		const r = rig({ local: { toolsMissing: false } });
		r.patch((real) => ({
			status: async () => {
				const s = await real.status();
				return s.state === "done" ? { ...s, state: "cancelled" as const } : s;
			},
		}));
		const run = await r.service.start({
			box: "local",
			parts: ["memory"],
			disk: "quick",
			installPackages: true,
		});
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("cancelled");
		expect(done.result?.memory?.verdict).toBe("good");
		expect(done.verdict).toBe("unknown");
	});

	test("a finding stays a finding on a check that was cancelled", async () => {
		const r = rig({ local: { toolsMissing: false, scenario: "fault" } });
		r.patch((real) => ({
			status: async () => {
				const s = await real.status();
				return s.state === "done" ? { ...s, state: "cancelled" as const } : s;
			},
		}));
		const run = await r.service.start({
			box: "local",
			parts: ["memory"],
			disk: "quick",
			installPackages: true,
		});
		await r.service.ended("local");
		expect(r.service.get(run.id).verdict).toBe("bad");
	});
});

describe("a start whose outcome is unknown, on a box that shows the previous check", () => {
	const timeout = () =>
		new NeoError("UNAVAILABLE", "the box did not answer in time");

	/** A check that ran before: the box's status file still says "done" for it. */
	async function afterAnEarlierCheck(o: RigOptions = {}) {
		const r = rig({ local: { toolsMissing: false }, ...o });
		const first = await r.service.start(all());
		await r.service.ended("local");
		expect(r.service.get(first.id).state).toBe("succeeded");
		return { r, first };
	}

	test("is followed until the box starts it, not given up as 'replaced' on the first look", async () => {
		const { r } = await afterAnEarlierCheck();
		let later: (() => Promise<void>) | null = null;
		let looks = 0;
		const heldWhile: boolean[] = [];
		r.patch((real) => ({
			start: async (args) => {
				later = () => real.start(args);
				throw timeout();
			},
			status: async () => {
				looks += 1;
				// the first look is the check before the start; the rest are looks of the followed check
				if (looks > 1) heldWhile.push(r.service.isRunning("local"));
				if (later && looks >= 4) {
					const go = later;
					later = null;
					await go();
				}
				return real.status();
			},
		}));
		const run = await r.service.start(all());
		expect(run.state).toBe("running");
		await r.service.ended("local");
		expect(r.service.get(run.id)).toMatchObject({
			state: "succeeded",
			verdict: "good",
		});
		// the box held the previous run's status for the first looks, and the gate stayed shut for all of them
		expect(heldWhile.length).toBeGreaterThan(3);
		expect(heldWhile.every(Boolean)).toBe(true);
	});

	test("when nothing starts it fails after the longer wait, as 'did not start', never as interrupted", async () => {
		const { r } = await afterAnEarlierCheck({ lateMs: 30_000, graceMs: 5000 });
		r.patch(() => ({
			start: async () => {
				throw timeout();
			},
		}));
		const run = await r.service.start(all());
		const began = r.now();
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/did not start/);
		expect(r.now() - began).toBeGreaterThanOrEqual(30_000);
	});

	test("another run that is up on the box is still 'replaced'", async () => {
		const r = rig({ local: { toolsMissing: false, durationMs: 60_000 } });
		let looks = 0;
		r.patch((real) => ({
			status: async () => {
				looks += 1;
				const s = await real.status();
				return looks >= 3 && s.state === "running"
					? { ...s, run: "ffffffffffffffff" }
					: s;
			},
		}));
		const run = await r.service.start(all());
		await r.service.ended("local");
		expect(r.service.get(run.id)).toMatchObject({ state: "interrupted" });
		expect(r.service.get(run.id).message).toMatch(/replaced/);
	});
});

describe("a check that shows no progress", () => {
	const MIN = 60_000;

	test("is stopped after the time without progress, and ends as failed with the reason", async () => {
		const r = rig({
			local: { toolsMissing: false, durationMs: 24 * 60 * MIN },
			stuckMs: 20 * MIN,
			stopWaitMs: 5 * MIN,
		});
		let stopped = false;
		let cancels = 0;
		r.patch((real) => ({
			status: async () => {
				const s = await real.status();
				if (stopped)
					return {
						...s,
						state: "cancelled" as const,
						part: null,
						message: "Cancelled",
					};
				return s.state === "running"
					? { ...s, part: "memory", percent: 10, message: "Testing memory" }
					: s;
			},
			cancel: async () => {
				cancels += 1;
				stopped = true;
			},
		}));
		const run = await r.service.start(all());
		const began = r.now();
		expect(r.service.isRunning("local")).toBe(true);
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/no progress for 20 minutes and was stopped/);
		expect(cancels).toBeGreaterThanOrEqual(1);
		expect(r.now() - began).toBeGreaterThanOrEqual(20 * MIN);
		expect(r.service.isRunning("local")).toBe(false);
		expect(r.service.attention()).toEqual([]);
	});

	test("one that cannot be stopped (a program hangs in the kernel) is given up: the gate opens and the owner is told", async () => {
		const r = rig({
			local: { toolsMissing: false, durationMs: 24 * 60 * MIN },
			stuckMs: 20 * MIN,
			stopWaitMs: 5 * MIN,
		});
		let cancels = 0;
		r.patch((real) => ({
			status: async () => {
				const s = await real.status();
				return s.state === "running"
					? { ...s, part: "disk", percent: 40, message: "Writing test files" }
					: s;
			},
			cancel: async () => {
				cancels += 1; // the unit does not take it
			},
		}));
		const run = await r.service.start(all());
		await r.service.ended("local");
		const done = r.service.get(run.id);
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/does not stop/);
		expect(cancels).toBeGreaterThan(1);
		// nothing is held back any more
		expect(r.service.isRunning("local")).toBe(false);
		expect(r.service.status("local")).toBeNull();
		// the owner is told, once, until the unit is gone
		expect(r.service.attention()).toEqual([
			expect.objectContaining({
				id: "hwcheck-stuck:local",
				level: "error",
				title: expect.stringContaining("neo-host"),
			}),
		]);
		// the item is one Home's list accepts
		for (const item of r.service.attention())
			expect(AttentionItem.safeParse(item).success).toBe(true);
		// a look at the plan does not take hold of the hanging unit again
		const plan = await r.service.prepare({
			box: "local",
			parts: ["cpu"],
			disk: "quick",
		});
		expect(plan.refusal).toMatch(/already running/);
		expect(r.service.isRunning("local")).toBe(false);
		// when the unit is gone the notice goes
		r.patch(() => ({
			status: async () => ({
				state: "idle" as const,
				run: null,
				part: null,
				percent: 0,
				message: "",
				startedAt: null,
				endedAt: null,
				missing: [],
				report: null,
			}),
		}));
		await r.service.recheckHung("local");
		expect(r.service.attention()).toEqual([]);
	});

	test("a long check that keeps moving is not stopped, however long it takes", async () => {
		const r = rig({
			local: { toolsMissing: false, durationMs: 6 * 60 * MIN },
		});
		let cancels = 0;
		r.patch(() => ({
			cancel: async () => {
				cancels += 1;
			},
		}));
		const run = await r.service.start(all());
		await r.service.ended("local");
		expect(r.service.get(run.id).state).toBe("succeeded");
		expect(cancels).toBe(0);
	});
});
