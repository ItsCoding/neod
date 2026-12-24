import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MergeRefused, type MockVm, OwnerStep } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	END_FILE,
	LAYER_KIND,
	type LayerState,
	RENEW_FILE,
	readLayerState,
	type VmLayerParams,
	writeLayerState,
} from "../../agent/layer-files.js";
import { addMachine, emptyMockVm } from "../../agent/test-rig.js";
import {
	memoryLocks,
	type VolumeLocks,
	volumeKey,
} from "../../agent/volume-locks.js";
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
		endBackupSnapshot: async (...args) => {
			merges.push({ at: clock.elapsed(), state: readLayerState(dir) });
			return await vm.endBackupSnapshot(...args);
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

	const unread = async (): Promise<never> => {
		throw new NeoError("INTERNAL", "libvirt did not answer");
	};

	test("a free room that cannot be read counts as full", async () => {
		let looks = 0;
		clock.at(1_000_000, () => askEnd());
		const state = await keep(
			deps({
				freeBytes: async () => {
					looks += 1;
					if (looks > 1) throw new Error("no statfs");
					return free;
				},
			}),
		);
		expect(state).toMatchObject({ cause: "room", result: "merged" });
		expect(state.message).toMatch(/could not be read/);
		expect(await onDisk()).toBe(BASE);
	});

	test("layer sizes that cannot be read stop nothing while the room stays, and are said once", async () => {
		const d = deps();
		let held = false;
		clock.at(1_000, () => {
			held = true;
		});
		clock.at(100_000, () => askEnd());
		const state = await keep({
			...d,
			vm: {
				...d.vm,
				backupLayerVolumes: async () =>
					held ? await unread() : await vm.backupLayerVolumes(),
				backupOverlayBytes: unread,
			},
		});
		expect(state).toMatchObject({ cause: "asked", result: "merged" });
		expect(log.filter((l) => l.includes("size"))).toHaveLength(1);
	});

	test.each(["the list of layers", "the size of one layer"])(
		"when %s cannot be read, all the room that went is taken to be in the layers",
		async (what) => {
			const d = deps();
			let held = false;
			clock.at(1_000, () => {
				held = true;
			});
			// 60 GiB went since the last whole reading: the merge is taken to need them, and there are only 40
			clock.at(20_000, () => {
				free = 40 * GIB;
			});
			clock.at(1_000_000, () => askEnd());
			const state = await keep({
				...d,
				vm: {
					...d.vm,
					backupOverlayBytes: unread,
					backupLayerVolumes: async () => {
						const listed = await vm.backupLayerVolumes();
						if (!held) return listed;
						if (what === "the list of layers") return await unread();
						return listed.map((v) => ({ ...v, allocationBytes: null }));
					},
				},
			});
			expect(state).toMatchObject({ cause: "room", result: "merged" });
		},
	);

	// libvirt refuses a refresh of the pool while a clone or a transfer runs in it
	describe("while libvirt refuses to refresh the pool", () => {
		/** The strict listing fails once `from` is true: a clone runs in the pool from then on. */
		const busy = (from: () => boolean): VmLayerDeps => {
			const d = deps();
			return {
				...d,
				vm: {
					...d.vm,
					volumes: async (pool, opts) => {
						if (!from()) return await vm.volumes(pool, opts);
						throw new NeoError(
							"INTERNAL",
							"pool 'neo-vms' has asynchronous jobs running",
						);
					},
				},
			};
		};
		const afterwards = () => readLayerState(dir)?.phase !== "starting";

		test("no layer is made: the pool would not learn of its file", async () => {
			const state = await keep(busy(() => true));
			expect(state).toMatchObject({
				result: "failed",
				disks: null,
				busy: true,
			});
			expect(state.message).toMatch(/another copy/i);
			expect(await volumes()).toEqual([BASE]);
			expect(merges).toEqual([]);
		});

		test("a layer that is held is still merged on request", async () => {
			clock.at(40_000, () => askEnd());
			const state = await keep(busy(afterwards));
			expect(state).toMatchObject({ cause: "asked", result: "merged" });
			expect(await volumes()).toEqual([BASE]);
		});

		test("too little room still merges it", async () => {
			clock.at(20_000, () => {
				free = 0;
			});
			clock.at(1_000_000, () => askEnd());
			const state = await keep(busy(afterwards));
			expect(state).toMatchObject({ cause: "room", result: "merged" });
		});

		test("a copy that started while the layer was made: the pool does not know it, and it is merged at once", async () => {
			const d = deps();
			const state = await keep({
				...d,
				vm: { ...d.vm, backupLayerVolumes: async () => [] },
			});
			expect(state).toMatchObject({ result: "failed", disks: null });
			expect(state.message).toMatch(/another copy/i);
			expect(merges.map((m) => m.at)).toEqual([0]);
			expect(await onDisk()).toBe(BASE);
			expect(await volumes()).toEqual([BASE]);
		});

		// the pool does not list the layer and nothing is written down yet: only the unit knows which two files hold the machine
		test("a merge of such a layer that fails is tried again with base and layer locked", async () => {
			const d = deps();
			const claimed: string[] = [];
			let tries = 0;
			await keep({
				...d,
				locks: {
					hold: (keys, work) =>
						locks.hold(keys, (take) =>
							work((more) => {
								claimed.push(...more);
								return take(more);
							}),
						),
				},
				vm: {
					...d.vm,
					backupLayerVolumes: async () => [],
					endBackupSnapshot: async (...args) => {
						tries += 1;
						if (tries > 1) return await vm.endBackupSnapshot(...args);
						claimed.length = 0;
						throw new NeoError("INTERNAL", "libvirtd is restarting");
					},
				},
			});
			expect(tries).toBe(2);
			expect(claimed).toEqual(
				expect.arrayContaining([
					volumeKey("neo-vms", BASE),
					volumeKey("neo-vms", LAYER),
				]),
			);
		});

		test("the cause of a listing that failed is written to the log, and the words do not claim to know it", async () => {
			const state = await keep(busy(() => true));
			expect(state.message).toMatch(/could not be refreshed/);
			expect(state.message).toMatch(/is another copy running\?/i);
			expect(log.join("\n")).toContain("asynchronous jobs running");
		});
	});

	test("after a stop the wait for the pool to learn of a merged file is given up", async () => {
		let giveUp: (() => boolean) | undefined;
		const d = deps();
		clock.at(3_000, () => stop.abort());
		await keep({
			...d,
			vm: {
				...d.vm,
				endBackupSnapshot: async (name, id, targets, opts) => {
					giveUp = opts?.giveUp;
					return await vm.endBackupSnapshot(name, id, targets, opts);
				},
			},
		});
		expect(giveUp?.()).toBe(false);
		await clock.sleep(61_000);
		expect(giveUp?.()).toBe(true);
	});

	test("a disk another operation holds is a refusal that passes", async () => {
		const state = await locks.hold([volumeKey("neo-vms", BASE)], () => keep());
		expect(state).toMatchObject({
			result: "failed",
			disks: null,
			busy: true,
		});
		expect(merges).toEqual([]);
	});

	describe("only a try that can work is repeated", () => {
		/** The driver's merge failing with `error` every time. */
		const failingWith = (error: () => Error) => {
			const tries: number[] = [];
			const d = deps();
			return {
				tries,
				deps: {
					...d,
					vm: {
						...d.vm,
						endBackupSnapshot: async () => {
							tries.push(clock.elapsed());
							throw error();
						},
					},
				},
			};
		};

		test.each([
			["a merge the driver refuses", () => new MergeRefused("not this layer")],
			["a step for the owner", () => new OwnerStep("do this")],
			["a machine that is not there", () => new NeoError("NOT_FOUND", "gone")],
			["a disk that is not one", () => new NeoError("INVALID", "unsafe")],
		])("not %s", async (_what, error) => {
			clock.at(1_000, () => askEnd());
			const f = failingWith(error);
			const state = await keep(f.deps);
			expect(state).toMatchObject({ result: "failed" });
			expect(f.tries).toHaveLength(1);
		});

		test("not a left-over that is another run's", async () => {
			await vm.beginBackupSnapshot("web", OTHER_RUN, ["vda"]);
			const state = await keep(deps(), params({ mode: "merge", targets: [] }));
			expect(state).toMatchObject({ result: "failed" });
			expect(merges).toHaveLength(1);
		});

		test("not a machine that is another one now", async () => {
			await vm.beginBackupSnapshot("web", RUN, ["vda"]);
			const state = await keep(
				deps(),
				params({
					mode: "merge",
					targets: [],
					uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
				}),
			);
			expect(state).toMatchObject({ result: "failed" });
			expect(clock.elapsed()).toBe(0);
		});

		// the driver refuses it before it makes anything: there is nothing to merge back
		test("a machine that cannot take a layer is refused at once, with no merge", async () => {
			await vm.beginBackupSnapshot("web", OTHER_RUN, ["vda"]);
			const state = await keep();
			expect(state).toMatchObject({ result: "failed", disks: null });
			expect(state.message).toContain("earlier run");
			expect(merges).toEqual([]);
			expect(clock.elapsed()).toBe(0);
		});
	});

	describe("a stop while libvirt does not answer", () => {
		const gone = () => new NeoError("UNAVAILABLE", "Failed to connect socket");

		test.each(["the merge", "the look at the machine"])(
			"ends within a minute when %s fails",
			async (what) => {
				let stopped = false;
				clock.at(2_000, () => {
					stopped = true;
					stop.abort();
				});
				const d = deps();
				const state = await keep({
					...d,
					vm: {
						...d.vm,
						definitions: async (name) => {
							if (stopped && what === "the look at the machine") throw gone();
							return await vm.definitions(name);
						},
						endBackupSnapshot: async () => {
							throw gone();
						},
					},
				});
				expect(state).toMatchObject({ cause: "stopped", result: "failed" });
				expect(clock.elapsed() - 2_000).toBeLessThanOrEqual(60_000);
			},
			30_000,
		);

		test("waits for a merge that runs", async () => {
			clock.at(2_000, () => stop.abort());
			const d = deps();
			const state = await keep({
				...d,
				vm: {
					...d.vm,
					endBackupSnapshot: async (...args) => {
						await clock.sleep(5 * 60_000);
						return await vm.endBackupSnapshot(...args);
					},
				},
			});
			expect(state).toMatchObject({ cause: "stopped", result: "merged" });
		});
	});

	describe("on a full disk, where nothing can be written", () => {
		const full = (): never => {
			throw Object.assign(new Error("no space left on device"), {
				code: "ENOSPC",
			});
		};
		/** Every write fails once `when` is true of a state about to be written; a log line cannot be written then either. */
		const keepFull = async (when: (s: LayerState) => boolean) => {
			let filled = false;
			const d = deps({
				write: (folder, state, durable) => {
					filled ||= when(state);
					if (filled) full();
					writeLayerState(folder, state, durable);
				},
			});
			return await keepLayer(params(), dir, d, stop.signal, (line) => {
				if (filled) full();
				log.push(line);
			});
		};

		test("from the start: no layer is made", async () => {
			const state = await keepFull(() => true);
			expect(state).toMatchObject({ result: "failed", disks: null });
			expect(await volumes()).toEqual([BASE]);
			expect(await onDisk()).toBe(BASE);
		});

		test("when the layer is made: it is merged at once", async () => {
			clock.at(1_000_000, () => askEnd());
			const state = await keepFull((s) => s.phase === "held");
			expect(state).toMatchObject({ cause: "room", result: "merged" });
			expect(merges[0]?.at).toBe(0);
			expect(await onDisk()).toBe(BASE);
		});

		test.each([
			[
				"the room goes",
				"room",
				() => {
					free = 0;
				},
			],
			["box 1 asks", "asked", () => askEnd()],
			["box 1 is gone", "lease", () => {}],
		] as const)("later: it is merged when %s", async (_what, cause, happen) => {
			let filled = false;
			clock.at(5_000, () => {
				filled = true;
			});
			clock.at(20_000, happen);
			const state = await keepFull(() => filled);
			expect(state).toMatchObject({ cause, result: "merged" });
			expect(await onDisk()).toBe(BASE);
			expect(await volumes()).toEqual([BASE]);
		});
	});

	describe("a merge that fails for a passing reason", () => {
		/** The driver's merge, failing the first `times` times. */
		const failing = (times: number) => {
			const tries: number[] = [];
			const written: string[] = [];
			const d = deps({
				write: (folder, state, durable) => {
					written.push(state.message);
					writeLayerState(folder, state, durable);
				},
			});
			return {
				tries,
				written,
				deps: {
					...d,
					vm: {
						...d.vm,
						endBackupSnapshot: async (
							...args: Parameters<MockVm["endBackupSnapshot"]>
						) => {
							tries.push(clock.elapsed());
							if (tries.length <= times)
								throw new NeoError(
									"CONFLICT",
									"cannot acquire state change lock",
								);
							return await vm.endBackupSnapshot(...args);
						},
					},
				},
			};
		};

		test("is tried again with a pause, and each try is written down", async () => {
			clock.at(1_000, () => askEnd());
			const f = failing(2);
			const state = await keep(f.deps);
			expect(state).toMatchObject({ cause: "asked", result: "merged" });
			expect(state.message).toBe("");
			expect(f.tries).toHaveLength(3);
			expect((f.tries[1] as number) - (f.tries[0] as number)).toBe(30_000);
			expect(log.filter((l) => l.includes("state change lock"))).toHaveLength(
				2,
			);
			expect(f.written.filter((m) => m.includes("Try 2"))).not.toHaveLength(0);
		});

		test("is given up at the unit's stop limit", async () => {
			clock.at(1_000, () => askEnd());
			const f = failing(Number.POSITIVE_INFINITY);
			const state = await keep(f.deps);
			expect(state).toMatchObject({ cause: "asked", result: "failed" });
			expect(state.message).toContain("state change lock");
			const spent = (f.tries.at(-1) as number) - (f.tries[0] as number);
			expect(spent).toBeGreaterThanOrEqual(14 * 60_000);
			expect(spent).toBeLessThanOrEqual(15 * 60_000);
			expect(await onDisk()).toBe(LAYER);
		}, 30_000);
	});

	describe("two disks", () => {
		const two = () => params({ targets: ["vda", "vdb"] });
		beforeEach(async () => {
			await vm.addDisk("web", 64 * 2 ** 20, "virtio");
		});

		test("both still on their layers: merged", async () => {
			clock.at(3_000, () => askEnd());
			const state = await keep(deps(), two());
			expect(state).toMatchObject({ cause: "asked", result: "merged" });
			expect(state.disks).toHaveLength(2);
		});

		test("one merged by someone else while box 1 read: part, never merged", async () => {
			clock.at(1_000, () => vm.mergeBackupTarget("web", "vdb"));
			clock.at(3_000, () => askEnd());
			const state = await keep(deps(), two());
			expect(state.result).toBe("part");
			expect((await volumes()).filter((v) => v.includes(".neo-bk-"))).toEqual(
				[],
			);
		});

		/** A first try that does `first` and then loses libvirt; the next one is the driver's. */
		const cut = (
			first: (
				...args: Parameters<MockVm["endBackupSnapshot"]>
			) => Promise<unknown>,
		): VmLayerDeps => {
			let tries = 0;
			const d = deps();
			return {
				...d,
				vm: {
					...d.vm,
					endBackupSnapshot: async (...args) => {
						tries += 1;
						if (tries > 1) return await vm.endBackupSnapshot(...args);
						await first(...args);
						throw new NeoError("UNAVAILABLE", "libvirt went away");
					},
				},
			};
		};

		test.each([
			[
				"every disk",
				async (...args: Parameters<MockVm["endBackupSnapshot"]>) => {
					await vm.endBackupSnapshot(...args);
				},
			],
			[
				"one disk",
				async (...args: Parameters<MockVm["endBackupSnapshot"]>) => {
					args[3]?.judged?.(true);
					vm.mergeBackupTarget("web", "vda");
				},
			],
		])(
			"merged, when a try that was cut had merged %s",
			async (_what, first) => {
				clock.at(3_000, () => askEnd());
				const state = await keep(cut(first), two());
				expect(state).toMatchObject({
					cause: "asked",
					result: "merged",
					message: "",
				});
			},
		);

		// another merge got to a disk between the driver's look and its own: the driver's "part" stands, as on this server
		test("part, when the driver's first look was overtaken by another merge", async () => {
			clock.at(3_000, () => askEnd());
			const d = deps();
			const state = await keep(
				{
					...d,
					vm: {
						...d.vm,
						endBackupSnapshot: async (...args) => {
							args[3]?.judged?.(true);
							await vm.endBackupSnapshot(args[0], args[1], args[2]);
							return "part";
						},
					},
				},
				two(),
			);
			expect(state).toMatchObject({ cause: "asked", result: "part" });
		});

		// the driver says so at once: its answer is lost when the call then fails, and the next try sees nothing wrong
		test.each([1, 2])(
			"part, when another merge finished a disk first in try %i, which then failed or was not the only one",
			async (overtaken) => {
				clock.at(3_000, () => askEnd());
				let tries = 0;
				const d = deps();
				const state = await keep(
					{
						...d,
						vm: {
							...d.vm,
							endBackupSnapshot: async (...args) => {
								tries += 1;
								if (tries === 1) args[3]?.judged?.(true);
								if (tries === overtaken) {
									args[3]?.overtaken?.();
									vm.mergeBackupTarget("web", "vda");
								}
								if (tries === 1)
									throw new NeoError("UNAVAILABLE", "libvirt went away");
								return await vm.endBackupSnapshot(...args);
							},
						},
					},
					two(),
				);
				expect(state).toMatchObject({ cause: "asked", result: "part" });
			},
		);

		// a disk that was off its layer (or had somebody's block job) when the read ended was written into while it was read
		test("never merged, when the first try found a disk that was not wholly its own", async () => {
			clock.at(3_000, () => askEnd());
			const state = await keep(
				cut(async (...args) => args[3]?.judged?.(false)),
				two(),
			);
			expect(state.result).toBe("part");
			expect(state.message).toContain("libvirt went away");
		});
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

	test("a disk merged by someone else while held leaves nothing to merge, which is not merged", async () => {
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
