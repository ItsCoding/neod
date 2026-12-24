import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MockVm, OwnerStep } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	END_FILE,
	LAYER_KIND,
	type LayerState,
	RENEW_FILE,
	readLayerState,
	type VmLayerParams,
} from "../../agent/layer-files.js";
import { addMachine, emptyMockVm } from "../../agent/test-rig.js";
import { memoryLocks, type VolumeLocks } from "../../agent/volume-locks.js";
import {
	keepLayer,
	LEASE_MS,
	MAX_HELD_MS,
	systemClock,
	type VmLayerDeps,
} from "./vm-layer.js";

// The keeper: the unit that makes a machine's backup layer, watches it and merges it back. The driver is the mock's, with the calls
// that matter watched; the clock is the test's own and only moves when the keeper sleeps.

const RUN = "abc123def456";
const OTHER_RUN = "zzz999zzz999";
const GIB = 2 ** 30;
const BASE = "web-disk0.qcow2";
const LAYER = `web-disk0.neo-bk-${RUN}.qcow2`;

/** A clock that moves only by what the keeper sleeps; `at` runs something when it gets there. */
function fakeClock() {
	let t = 1_000_000;
	const start = t;
	const events: { at: number; run(): void }[] = [];
	return {
		now: () => t,
		/** Milliseconds since the test began (the layer is held from 0: nothing sleeps before). */
		elapsed: () => t - start,
		at(ms: number, run: () => void) {
			events.push({ at: start + ms, run });
			events.sort((a, b) => a.at - b.at);
		},
		async sleep(ms: number) {
			// long tests: a turn of the loop now and then is enough
			if (t % 60_000 < ms) await new Promise((done) => setImmediate(done));
			t += ms;
			while (events[0] && events[0].at <= t) events.shift()?.run();
		},
	};
}

let dir: string;
let vm: MockVm;
let uuid: string;
let locks: VolumeLocks;
let clock: ReturnType<typeof fakeClock>;
let stop: AbortController;
let free: number;
/** When the merge was asked for, and what the keeper had written down then. */
let merges: { at: number; state: LayerState | null }[];
let log: string[];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-layer-"));
	vm = await emptyMockVm();
	await addMachine(vm, "web");
	await vm.power("web", "start");
	uuid = (await vm.get("web"))?.id ?? "";
	locks = memoryLocks({ waitMs: 50, pollMs: 5 });
	clock = fakeClock();
	stop = new AbortController();
	free = 100 * GIB;
	merges = [];
	log = [];
});

afterEach(() => {
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

const params = (more: Partial<VmLayerParams> = {}): VmLayerParams => ({
	kind: LAYER_KIND,
	mode: "backup",
	run: RUN,
	name: "web",
	uuid,
	targets: ["vda"],
	floorBytes: 2 * GIB,
	...more,
});

const deps = (more: Partial<VmLayerDeps> = {}): VmLayerDeps => ({
	vm: {
		...vm,
		endBackupSnapshot: async (name, id, targets) => {
			merges.push({ at: clock.elapsed(), state: readLayerState(dir) });
			return await vm.endBackupSnapshot(name, id, targets);
		},
	},
	locks,
	freeBytes: async () => free,
	clock,
	...more,
});

const keep = (d: VmLayerDeps = deps(), p: VmLayerParams = params()) =>
	keepLayer(p, dir, d, stop.signal, (line) => log.push(line));

const renew = (word: string) => writeFileSync(join(dir, RENEW_FILE), word);
const askEnd = () => writeFileSync(join(dir, END_FILE), "");
const volumes = async () =>
	(await vm.volumes("neo-vms")).map((v) => v.name).sort();
const onDisk = async () => (await vm.get("web"))?.disks[0]?.volume;

describe("how a held layer ends", () => {
	test("on request: the cause is written before the merge, and the machine is back on its disk", async () => {
		clock.at(3_000, () => askEnd());
		const state = await keep();
		expect(state).toMatchObject({
			phase: "ended",
			cause: "asked",
			result: "merged",
			message: "",
			ownerStep: "",
		});
		expect(state.disks).toEqual([
			{ target: "vda", base: BASE, overlay: LAYER },
		]);
		expect(merges).toHaveLength(1);
		expect(merges[0]?.state).toMatchObject({
			phase: "merging",
			cause: "asked",
		});
		expect(await onDisk()).toBe(BASE);
		expect(await volumes()).toEqual([BASE]);
		expect(readLayerState(dir)).toEqual(state);
	});

	test("without a renewal it merges after 5 minutes and not before", async () => {
		const state = await keep();
		expect(state).toMatchObject({ cause: "lease", result: "merged" });
		expect(merges.map((m) => m.at)).toEqual([LEASE_MS]);
		expect(LEASE_MS).toBe(5 * 60_000);
		expect(await onDisk()).toBe(BASE);
	});

	test("a renewal at 4:59 keeps it for 5 minutes more", async () => {
		clock.at(299_000, () => renew("one"));
		await keep();
		expect(merges.map((m) => m.at)).toEqual([299_000 + LEASE_MS]);
	});

	test.each([
		["forwards", 24 * 3_600_000],
		["backwards", -24 * 3_600_000],
	])(
		"a jump of the wall clock by a day %s neither ends nor lengthens the lease",
		async (_way, jump) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			clock.at(100_000, () => vi.setSystemTime(Date.now() + jump));
			clock.at(200_000, () => renew("one"));
			clock.at(400_000, () => vi.setSystemTime(Date.now() + jump));
			await keep();
			expect(merges.map((m) => m.at)).toEqual([200_000 + LEASE_MS]);
		},
	);

	test("the clock a unit measures with does not follow the wall clock", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const before = systemClock.now();
		vi.setSystemTime(Date.now() + 24 * 3_600_000);
		expect(Math.abs(systemClock.now() - before)).toBeLessThan(60_000);
	});

	test("after 48 h in any case, also while it is renewed", async () => {
		for (let at = 60_000; at <= MAX_HELD_MS + 60_000; at += 60_000)
			clock.at(at, () => renew(String(at)));
		const state = await keep();
		expect(MAX_HELD_MS).toBe(48 * 3_600_000);
		expect(merges.map((m) => m.at)).toEqual([MAX_HELD_MS]);
		expect(state).toMatchObject({ cause: "lease", result: "merged" });
		expect(state.message).toContain("48 hours");
	}, 60_000);

	test("when the room is no longer enough to merge: 1 GiB plus what the layers take", async () => {
		clock.at(1_000, () => vm.writeToBackupOverlay("web", GIB));
		// 1 GiB and the layer's 1 GiB (and a little) are needed
		clock.at(20_000, () => {
			free = 2 * GIB;
		});
		clock.at(1_000_000, () => askEnd());
		const state = await keep();
		expect(state).toMatchObject({ cause: "room", result: "merged" });
		expect(state.message).toMatch(/too full/);
		expect(merges[0]?.at).toBeGreaterThanOrEqual(20_000);
		expect(merges[0]?.at).toBeLessThanOrEqual(36_000);
	});

	test("the layers of another run count too: two backups do not count the same room", async () => {
		await addMachine(vm, "db");
		await vm.power("db", "start");
		await vm.beginBackupSnapshot("db", OTHER_RUN, ["vda"]);
		vm.writeToBackupOverlay("db", 5 * GIB);
		// enough for this machine's layer alone, not beside the other one's
		const d = deps({ freeBytes: async () => free });
		free = 8 * GIB;
		clock.at(5_000, () => {
			free = 5 * GIB;
		});
		clock.at(1_000_000, () => askEnd());
		const state = await keep(d);
		expect(state.cause).toBe("room");
	});

	test("looks every 15 s, and every 3 s once the room is close", async () => {
		const looks: number[] = [];
		const d = deps({
			freeBytes: async () => {
				looks.push(clock.elapsed());
				return free;
			},
		});
		clock.at(30_000, () => {
			free = 3 * GIB;
		});
		clock.at(52_000, () => askEnd());
		await keep(d);
		// the first is the look before the snapshot
		expect(looks).toEqual([
			0, 0, 15_000, 30_000, 33_000, 36_000, 39_000, 42_000, 45_000, 48_000,
			51_000,
		]);
	});

	test("a look at the room that fails stops nothing, and is said once", async () => {
		let looks = 0;
		const d = deps({
			freeBytes: async () => {
				looks += 1;
				if (looks > 1) throw new Error("no statfs");
				return free;
			},
		});
		clock.at(100_000, () => askEnd());
		const state = await keep(d);
		expect(state).toMatchObject({ cause: "asked", result: "merged" });
		expect(log.filter((l) => l.includes("room"))).toHaveLength(1);
	});

	test("on SIGTERM while held", async () => {
		clock.at(2_000, () => stop.abort());
		const state = await keep();
		expect(state).toMatchObject({ cause: "stopped", result: "merged" });
		expect(merges[0]?.state?.cause).toBe("stopped");
		expect(await onDisk()).toBe(BASE);
	});

	test("SIGTERM while it merges changes neither the merge nor its cause", async () => {
		clock.at(2_000, () => askEnd());
		const d = deps();
		const state = await keep({
			...d,
			vm: {
				...d.vm,
				endBackupSnapshot: async (name, id, targets) => {
					stop.abort();
					return await d.vm.endBackupSnapshot(name, id, targets);
				},
			},
		});
		expect(state).toMatchObject({ cause: "asked", result: "merged" });
	});

	test("a merge that fails leaves the layer, with what there is to do", async () => {
		clock.at(1_000, () => askEnd());
		const d = deps();
		const state = await keep({
			...d,
			vm: {
				...d.vm,
				endBackupSnapshot: async () => {
					throw new OwnerStep(
						'Merge your file with "sudo virsh -c qemu:///system blockcommit web vda"',
					);
				},
			},
		});
		expect(state).toMatchObject({ result: "failed", cause: "asked" });
		expect(state.ownerStep).toContain("qemu:///system blockcommit web vda");
		expect(await onDisk()).toBe(LAYER);
	});

	test("a driver's words keep no path and are cut to their length on this computer", async () => {
		clock.at(1_000, () => askEnd());
		const d = deps();
		const state = await keep({
			...d,
			vm: {
				...d.vm,
				endBackupSnapshot: async () => {
					throw new NeoError(
						"INTERNAL",
						`error: cannot open '/var/lib/libvirt/images/neo-vms/${BASE}': ${"x".repeat(3000)}`,
					);
				},
			},
		});
		expect(state.message).not.toContain("/var/lib");
		expect(state.message.length).toBe(1000);
	});

	test("a part of the disks no longer on its layer is said", async () => {
		clock.at(1_000, () => {
			void vm.endBackupSnapshot("web", RUN);
		});
		clock.at(3_000, () => askEnd());
		const state = await keep();
		expect(state.result).toBe("nothing");
	});

	test.each([
		["the frozen disk", `neo-vms/${BASE}`],
		["the layer", `neo-vms/${LAYER}`],
	])(
		"%s held by another operation is waited for, then merged",
		async (_what, key) => {
			let release = (): void => {};
			clock.at(1_000, () => {
				void locks.hold(
					[key],
					() =>
						new Promise<void>((done) => {
							release = done;
						}),
				);
				askEnd();
			});
			clock.at(20_000, () => release());
			const state = await keep();
			expect(state).toMatchObject({ cause: "asked", result: "merged" });
			expect(merges[0]?.at).toBeGreaterThanOrEqual(20_000);
		},
	);
});

describe("making the layer", () => {
	test("writes the intent first, and holds the disks and the layer's name from the look to the snapshot", async () => {
		const seen: string[] = [];
		const busy = (key: string) =>
			locks.hold([key], async () => "free").catch(() => "busy");
		const state = await keep(
			deps({
				point: async (at) => {
					seen.push(
						`${at}:${readLayerState(dir)?.phase}:${await busy(`neo-vms/${BASE}`)}:${await busy(`neo-vms/${LAYER}`)}`,
					);
					if (at === "snapshot") askEnd();
				},
			}),
		);
		expect(seen).toEqual([
			"intent:starting:free:free",
			"locks:starting:busy:free",
			"snapshot:starting:busy:busy",
		]);
		expect(state.result).toBe("merged");
	});

	test("holds no disk while the layer is held", async () => {
		let held = "";
		clock.at(2_000, () => {
			void locks
				.hold([`neo-vms/${BASE}`, `neo-vms/${LAYER}`], async () => "free")
				.then((v) => {
					held = v;
				});
		});
		clock.at(120_000, () => askEnd());
		await keep();
		expect(held).toBe("free");
	});

	test("a snapshot that fails leaves nothing, and the reason is kept", async () => {
		const d = deps();
		const state = await keep({
			...d,
			vm: {
				...d.vm,
				beginBackupSnapshot: async () => {
					throw new NeoError("CONFLICT", "web is paused");
				},
			},
		});
		expect(state).toMatchObject({
			phase: "ended",
			result: "failed",
			disks: null,
			message: "web is paused",
		});
		expect(await onDisk()).toBe(BASE);
		expect(await volumes()).toEqual([BASE]);
	});

	test("a snapshot whose answer was lost is merged back at once", async () => {
		const d = deps();
		const state = await keep({
			...d,
			vm: {
				...d.vm,
				beginBackupSnapshot: async (name, id, targets) => {
					await vm.beginBackupSnapshot(name, id, targets);
					throw new NeoError("UNAVAILABLE", "libvirt did not answer");
				},
			},
		});
		expect(state).toMatchObject({ result: "failed", disks: null });
		expect(state.message).toContain("did not answer");
		expect(await onDisk()).toBe(BASE);
		expect(await volumes()).toEqual([BASE]);
	});

	test.each([
		["less than box 1 asked for", 2 * GIB - 1, 2 * GIB],
		["less than 1 GiB, whatever box 1 asked for", GIB - 1, 0],
	])("is refused with %s free", async (_what, room, floorBytes) => {
		free = room;
		const state = await keep(deps(), params({ floorBytes }));
		expect(state).toMatchObject({ result: "failed", disks: null });
		expect(state.message).toMatch(/too full/);
		expect(await volumes()).toEqual([BASE]);
		expect(merges).toEqual([]);
	});

	test("is refused for another machine of the same name", async () => {
		const state = await keep(
			deps(),
			params({ uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61" }),
		);
		expect(state).toMatchObject({ result: "failed", disks: null });
		expect(await volumes()).toEqual([BASE]);
	});

	test("is not made when the unit was stopped before it", async () => {
		const state = await keep(
			deps({
				point: async (at) => {
					if (at === "locks") stop.abort();
				},
			}),
		);
		expect(state).toMatchObject({ result: "failed", disks: null });
		expect(await volumes()).toEqual([BASE]);
	});

	test("waits for no second unit of the machine: the machine's layer is one unit's", async () => {
		let release = (): void => {};
		const other = locks.hold(
			["layer/web"],
			() =>
				new Promise<void>((done) => {
					release = done;
				}),
		);
		const state = await keep();
		expect(state).toMatchObject({ result: "failed", disks: null });
		expect(await volumes()).toEqual([BASE]);
		release();
		await other;
	});
});

describe("a layer that was left behind", () => {
	test("is merged, with no layer made and nothing held", async () => {
		await vm.beginBackupSnapshot("web", RUN, ["vda"]);
		const state = await keep(deps(), params({ mode: "merge", targets: [] }));
		expect(state).toMatchObject({
			phase: "ended",
			cause: "asked",
			result: "merged",
		});
		expect(merges[0]?.state).toMatchObject({
			phase: "merging",
			cause: "asked",
		});
		expect(await onDisk()).toBe(BASE);
		expect(await volumes()).toEqual([BASE]);
		expect(existsSync(join(dir, END_FILE))).toBe(false);
	});
});
