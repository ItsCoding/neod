import { createMockHwcheck, type MockHwcheckOptions } from "@neo/host";
import type { BoxId, HwDiskMode, HwPart } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { hwCheck } from "../db/schema.js";
import type { NetMeasure } from "./net.js";
import { type HwBoxes, HwcheckService } from "./service.js";
import type { LocalHelper } from "./target.js";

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
	boxLink?: string;
	measure?: (
		conn: unknown,
		seconds: number,
		signal: AbortSignal,
	) => Promise<NetMeasure>;
	lostMs?: number;
	graceMs?: number;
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
		runningMachines: async (box) => (box === "local" ? 2 : 0),
		pollMs: 1000,
		lostMs: o.lostMs,
		startGraceMs: o.graceMs,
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
		// nothing keeps running: every check of these tests is waited for
	});
	return {
		service,
		db,
		calls,
		errors,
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
				throw new Error("the unit could not be started");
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
		let release: (() => void) | null = null;
		let hold: Promise<void> | null = null;
		const r = rig({
			local: { toolsMissing: false },
			hold: () => hold,
		});
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const run = await r.service.start(all());
		await r.service.cancel("local");
		expect(r.service.status("local")?.message).toBe("Cancelling");
		release?.();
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
