import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type MockVm, OwnerStep } from "@neo/host";
import { AGENT_OPS, type AgentOp, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ON_LAYER_TEXT } from "./layer-ops.js";
import { type LayerPoint, type TestLayers, testLayers } from "./layers-rig.js";
import type { AgentVm } from "./safe-write.js";
import {
	addMachine,
	emptyMockVm,
	startTestBox,
	type TestBox,
} from "./test-rig.js";
import { BUSY_TEXT } from "./volume-locks.js";

// The `vm.layer.*` operations through box 1's connection, with the real agent and the real keeper: its units run in this process.

const RUN = "abc123def456";
const OTHER_RUN = "zzz999zzz999";
const THIRD_RUN = "ccc333ccc333";
const GIB = 2 ** 30;
const BASE = "web-disk0.qcow2";
const LAYER = `web-disk0.neo-bk-${RUN}.qcow2`;
const OTHER_UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";

let vm: MockVm;
/** What the box's driver does differently in one test. */
let changed: Partial<AgentVm>;
let rig: TestLayers;
let box: TestBox;
let uuid: string;

/** The mock driver, with what a test changed. */
const driver = (): AgentVm =>
	new Proxy(vm, {
		get: (target, key) =>
			(changed as Record<string | symbol, unknown>)[key] ??
			(target as unknown as Record<string | symbol, unknown>)[key],
	});

beforeEach(async () => {
	vm = await emptyMockVm();
	await addMachine(vm, "web");
	await vm.power("web", "start");
	uuid = (await vm.get("web"))?.id ?? "";
	changed = {};
	rig = testLayers(driver());
	box = await startTestBox({
		vm: driver() as MockVm,
		layers: rig.deps,
		volumeLocks: rig.locks,
	});
});

afterEach(async () => {
	rig.stop();
	await box.stop();
});

const call = <O extends AgentOp>(
	op: O,
	args: unknown,
	signal?: AbortSignal,
): Promise<never> =>
	((AGENT_OPS[op] as { mode?: string }).mode === "call"
		? box.connection.call(op, args as never, signal ? { signal } : {})
		: box.connection.request(op, args as never)) as Promise<never>;

const machine = () => ({ name: "web", uuid });
const begin = (id = RUN, more: Record<string, unknown> = {}) =>
	call("vm.layer.begin", {
		id,
		...machine(),
		targets: ["vda"],
		floorBytes: 2 * GIB,
		...more,
	});
const keep = (id = RUN) => call("vm.layer.keep", { id });
const end = (id = RUN, signal?: AbortSignal) =>
	call("vm.layer.end", { id }, signal);
const merge = (id = RUN) => call("vm.layer.merge", { id, ...machine() });
const list = () => call("vm.layer.list", {});
const remove = (volume: string, go: boolean) =>
	call("vm.layer.remove", { volume, remove: go });
const volumes = async () =>
	(await vm.volumes("neo-vms")).map((v) => v.name).sort();
const onDisk = async () => (await vm.get("web"))?.disks[0]?.volume;
const jobFile = (id: string, name: string) =>
	readFileSync(join(rig.deps.jobsRoot, id, name), "utf8");

/** A step of the box's driver that waits until the test lets it go. */
function gate<K extends "endBackupSnapshot" | "beginBackupSnapshot">(name: K) {
	let release = () => {};
	let reached = () => {};
	const wait = new Promise<void>((done) => {
		release = done;
	});
	const at = new Promise<void>((done) => {
		reached = done;
	});
	changed[name] = (async (...args: unknown[]) => {
		reached();
		await wait;
		return await (vm[name] as (...a: unknown[]) => unknown)(...args);
	}) as AgentVm[K];
	return { at, release: () => release() };
}

/** A layer whose unit was killed while it held it: the left-over. */
async function leftover(id = RUN): Promise<void> {
	await begin(id);
	rig.kill(id);
}

describe("vm.layer.support", () => {
	test("says whether the machine can have a layer, with the reason when not", async () => {
		const ask = () =>
			call("vm.layer.support", { ...machine(), targets: ["vda"] });
		expect(await ask()).toEqual({ ok: true });
		await vm.power("web", "forceOff");
		expect(await ask()).toMatchObject({
			ok: false,
			reason: expect.stringContaining("not running"),
		});
	});

	test("checks that the name and the uuid belong together, and that the disks are there", async () => {
		const ask = (args: Record<string, unknown>) =>
			call("vm.layer.support", { ...machine(), targets: ["vda"], ...args });
		await expect(ask({ uuid: OTHER_UUID })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(ask({ name: "nobody" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(ask({ targets: ["vdz"] })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("without units nothing is offered (the box of the dev loop)", async () => {
		const plain = await startTestBox({ vm: driver() as MockVm });
		try {
			expect(
				await plain.connection.call("vm.layer.support", {
					...machine(),
					targets: ["vda"],
				}),
			).toMatchObject({
				ok: false,
				reason: expect.stringContaining("not offered"),
			});
			await expect(
				plain.connection.call("vm.layer.begin", {
					id: RUN,
					...machine(),
					targets: ["vda"],
					floorBytes: 0,
				}),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
			// the layers that are there can still be looked for: nothing holds one without units
			expect(await plain.connection.call("vm.layer.list", {})).toEqual({
				layers: [],
				unread: [],
			});
		} finally {
			await plain.stop();
		}
	});

	test("says the run of the unit that holds a layer of the machine right now", async () => {
		await begin();
		expect(
			await call("vm.layer.support", { ...machine(), targets: ["vda"] }),
		).toMatchObject({ ok: false, leftoverId: RUN });
	});

	test("says the run of a left-over layer, and a reason cut to its length on the box", async () => {
		await leftover();
		expect(
			await call("vm.layer.support", { ...machine(), targets: ["vda"] }),
		).toMatchObject({ ok: false });
		changed.backupSnapshotSupport = async () => ({
			ok: false,
			reason: `cannot read /var/lib/libvirt/images/neo-vms/${BASE} ${"x".repeat(3000)}`,
			leftoverId: RUN,
		});
		const found = (await call("vm.layer.support", {
			...machine(),
			targets: ["vda"],
		})) as { reason: string; leftoverId: string };
		expect(found.reason).toHaveLength(500);
		expect(found.reason).not.toContain("/var/lib");
		expect(found.leftoverId).toBe(RUN);
	});
});

describe("vm.layer.begin", () => {
	const held = {
		ok: true,
		disks: [{ target: "vda", base: BASE, overlay: LAYER }],
	};

	test("starts one unit that makes the layer, and answers the same when asked again", async () => {
		expect(await begin()).toEqual(held);
		expect(await begin()).toEqual(held);
		expect(rig.started).toHaveLength(1);
		expect(await onDisk()).toBe(LAYER);
	});

	test("the unit has no network and writes only its own folder and the locks", async () => {
		await begin();
		expect(rig.started[0]).toEqual({
			id: RUN,
			argv: ["node", "entry.js", "vm-layer", RUN],
			env: {},
			readWritePaths: [join(rig.deps.jobsRoot, RUN), rig.deps.lockDir],
			stateReadOnly: true,
			offline: true,
			signalMainOnly: true,
			stopTimeoutSec: 900,
			// stopped before polkit, libvirt and libvirt-guests at a shutdown, so that the merge of the stop still has them
			after: ["polkit.service", "libvirtd.service", "libvirt-guests.service"],
		});
	});

	test("a second run for the machine is turned away, also before the first one's layer is there", async () => {
		const hold = rig.holdAt("intent");
		const first = begin();
		await hold.reached;
		await expect(begin(OTHER_RUN)).rejects.toMatchObject({ code: "CONFLICT" });
		hold.release();
		expect(await first).toEqual(held);
		await expect(begin(OTHER_RUN)).rejects.toMatchObject({ code: "CONFLICT" });
		expect(rig.started).toHaveLength(1);
	});

	test("an id that has ended, or that is another run's, is refused", async () => {
		await begin();
		await expect(begin(RUN, { targets: ["vda", "vdb"] })).rejects.toMatchObject(
			{ code: "NOT_FOUND" },
		);
		await end();
		await expect(begin()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(rig.started).toHaveLength(1);
		expect(await onDisk()).toBe(BASE);
	});

	test("says why there is no layer in its answer", async () => {
		await vm.power("web", "forceOff");
		expect(await begin()).toEqual({
			ok: false,
			reason: expect.stringContaining("not running"),
		});
		rig.free = GIB;
		await vm.power("web", "start");
		expect(await begin(OTHER_RUN)).toMatchObject({
			ok: false,
			reason: expect.stringContaining("too full"),
		});
	});

	test("asked again after its unit gave up, it gives the reason, not that the run has ended", async () => {
		rig.free = 0;
		expect(await begin()).toMatchObject({ ok: false });
		rig.free = 100 * GIB;
		expect(await begin()).toEqual({
			ok: false,
			reason: expect.stringContaining("too full"),
		});
		expect(rig.started).toHaveLength(1);
	});

	// box 1 waits and asks again for these: nothing is wrong with the machine
	test("a refusal that passes says it is busy, and asked again with the same id the layer is made", async () => {
		changed.volumes = async () => {
			throw new NeoError("INTERNAL", "pool has asynchronous jobs running");
		};
		expect(await begin()).toEqual({
			ok: false,
			reason: expect.stringContaining("another copy"),
			busy: true,
		});
		delete changed.volumes;
		expect(await begin()).toEqual(held);
		expect(await begin()).toEqual(held);
		expect(rig.started).toHaveLength(2);
		expect(await end()).toMatchObject({ result: "merged", cause: "asked" });
		expect(await onDisk()).toBe(BASE);
	});

	test("a refusal that does not pass does not say so, and its id stays used", async () => {
		rig.free = 0;
		expect(await begin()).not.toHaveProperty("busy");
		rig.free = 100 * GIB;
		expect(await begin()).toMatchObject({ ok: false });
		expect(rig.started).toHaveLength(1);
	});

	test("on a machine with a left-over layer it says so at once, and the left-over can be merged", async () => {
		await leftover(OTHER_RUN);
		expect(await begin()).toEqual({
			ok: false,
			reason: expect.stringContaining("earlier run"),
		});
		expect(await merge(OTHER_RUN)).toMatchObject({ result: "merged" });
	}, 3_000);

	test("with two disks, one merged by someone else while box 1 read, ends as part", async () => {
		await vm.addDisk("web", 64 * 2 ** 20, "virtio");
		expect(await begin(RUN, { targets: ["vda", "vdb"] })).toMatchObject({
			ok: true,
		});
		vm.mergeBackupTarget("web", "vdb");
		expect(await end()).toMatchObject({ result: "part" });
	});

	test("with two disks both untouched, ends as merged because box 1 asked", async () => {
		await vm.addDisk("web", 64 * 2 ** 20, "virtio");
		await begin(RUN, { targets: ["vda", "vdb"] });
		expect(await end()).toMatchObject({ result: "merged", cause: "asked" });
	});

	test("goes on in the unit when the call is cut", async () => {
		const hold = rig.holdAt("locks");
		const cut = new AbortController();
		const asked = box.connection.call(
			"vm.layer.begin",
			{ id: RUN, ...machine(), targets: ["vda"], floorBytes: 0 },
			{ signal: cut.signal },
		);
		await hold.reached;
		cut.abort(new Error("cut"));
		await expect(asked).rejects.toThrow("cut");
		hold.release();
		await expect.poll(onDisk).toBe(LAYER);
		await expect.poll(() => begin().catch((e) => e.code)).toEqual(held);
	});

	test("takes the same lock as the agent: an operation on a disk meanwhile is turned away", async () => {
		const hold = rig.holdAt("locks");
		const asked = begin();
		await hold.reached;
		await expect(
			call("vm.volume.delete", { pool: "neo-vms", name: BASE }),
		).rejects.toMatchObject({ code: "UNAVAILABLE", message: BUSY_TEXT });
		await expect(
			call("vm.volume.create", {
				pool: "neo-vms",
				name: "new.qcow2",
				capacityBytes: GIB,
				format: "qcow2",
			}),
		).resolves.toBeNull();
		hold.release();
		await asked;
	});

	test("is refused while an agent of an earlier release has one of the disks, and starts nothing", async () => {
		let release = (): void => {};
		const old = rig.oldLocks.hold(
			[`neo-vms/${BASE}`],
			() =>
				new Promise<void>((done) => {
					release = done;
				}),
		);
		await expect(begin()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(rig.started).toEqual([]);
		release();
		await old;
		expect(await begin()).toEqual(held);
	});
});

describe("vm.layer.keep", () => {
	test("renews the lease and says how the layer stands", async () => {
		await begin();
		const first = await keep();
		expect(first).toMatchObject({ phase: "held", cause: null });
		const word = jobFile(RUN, "renew");
		await keep();
		expect(jobFile(RUN, "renew")).not.toBe(word);
		vm.writeToBackupOverlay("web", GIB);
		// the unit looks at the room every few seconds of its own clock
		rig.skip(16_000);
		await expect
			.poll(
				async () => ((await keep()) as { overlayBytes: number }).overlayBytes,
			)
			.toBeGreaterThanOrEqual(GIB);
	});

	test("knows no run it did not start, and no layer before it is there", async () => {
		await expect(keep()).rejects.toMatchObject({ code: "NOT_FOUND" });
		const hold = rig.holdAt("intent");
		const asked = begin();
		await hold.reached;
		await expect(keep()).rejects.toMatchObject({ code: "CONFLICT" });
		hold.release();
		await asked;
	});

	test("a unit that is gone holds nothing any more", async () => {
		await leftover();
		expect(await keep()).toMatchObject({ phase: "ended", cause: "stopped" });
	});

	test("says the end and why, once the unit has merged by itself", async () => {
		await begin();
		rig.free = 0;
		rig.skip(16_000);
		await rig.ended(RUN);
		expect(await keep()).toMatchObject({ phase: "ended", cause: "room" });
		expect(await onDisk()).toBe(BASE);
	});
});

describe("vm.layer.end", () => {
	const merged = {
		result: "merged",
		cause: "asked",
		message: "",
		ownerStep: "",
	};

	test("merges, and gives the same answer every time", async () => {
		await begin();
		expect(await end()).toEqual(merged);
		expect(await end()).toEqual(merged);
		expect(await onDisk()).toBe(BASE);
		expect(await volumes()).toEqual([BASE]);
	});

	test("a call that is cut does not stop the merge, and asked again it gives its answer", async () => {
		await begin();
		const merging = gate("endBackupSnapshot");
		const cut = new AbortController();
		const asked = end(RUN, cut.signal);
		await merging.at;
		cut.abort(new Error("cut"));
		await expect(asked).rejects.toThrow("cut");
		expect(await keep()).toMatchObject({ phase: "merging", cause: "asked" });
		merging.release();
		expect(await end()).toEqual(merged);
		expect(await onDisk()).toBe(BASE);
	});

	test("says that the disks are not merged when the unit is gone", async () => {
		await leftover();
		expect(await end()).toMatchObject({ result: "failed", cause: "stopped" });
		expect(await onDisk()).toBe(LAYER);
	});

	test("a step for the owner is a field of the answer, cut to its length on the box", async () => {
		await begin();
		changed.endBackupSnapshot = async () => {
			throw new OwnerStep(
				`In the Terminal: "sudo virsh -c qemu:///system blockcommit web vda" ${"x".repeat(3000)}`,
			);
		};
		const answer = (await end()) as { ownerStep: string; result: string };
		expect(answer.result).toBe("failed");
		expect(answer.ownerStep).toHaveLength(1000);
		expect(answer.ownerStep).toContain("qemu:///system blockcommit web vda");
	});

	test("knows no run it did not start", async () => {
		await expect(end()).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("vm.layer.list and vm.layer.merge", () => {
	test("lists a layer with its machine, and whether a unit works on it", async () => {
		expect(await list()).toEqual({ layers: [], unread: [] });
		await begin();
		const entry = { id: RUN, volume: LAYER, machine: "web" };
		expect(await list()).toEqual({
			layers: [{ ...entry, held: true }],
			unread: [],
		});
		rig.kill(RUN);
		expect(await list()).toEqual({
			layers: [{ ...entry, held: false }],
			unread: [],
		});
	});

	test.each([
		["intent", false],
		["locks", false],
		["snapshot", true],
	] as [LayerPoint, boolean][])(
		"a unit killed at %s: the list tells the truth, and the next run works",
		async (point, made) => {
			const hold = rig.holdAt(point);
			const asked = begin();
			await hold.reached;
			rig.kill(RUN);
			expect(await asked).toMatchObject({ ok: false });
			expect(await list()).toEqual({
				layers: made
					? [{ id: RUN, volume: LAYER, machine: "web", held: false }]
					: [],
				unread: [],
			});
			if (made) expect(await merge()).toMatchObject({ result: "merged" });
			expect(await begin(OTHER_RUN)).toMatchObject({ ok: true });
		},
	);

	test("merges a left-over in a unit of its own, and leaves the run's own answer as it was", async () => {
		await leftover();
		expect(await merge()).toEqual({
			result: "merged",
			cause: "asked",
			message: "",
			ownerStep: "",
		});
		expect(await onDisk()).toBe(BASE);
		expect(await volumes()).toEqual([BASE]);
		expect(rig.started.map((s) => s.id)).toEqual([RUN, expect.any(String)]);
		expect(rig.started[1]?.id).not.toBe(RUN);
		// a shutdown during this merge waits for it too
		expect(rig.started[1]?.after).toEqual(rig.started[0]?.after);
		// box 1 must never read "merged because you asked" for a run whose disk was written while it was read
		expect(await end()).toMatchObject({ result: "failed" });
		expect(await merge()).toMatchObject({ result: "nothing" });
	});

	test("is refused while a unit holds a layer of the machine, of that run or another", async () => {
		await begin();
		await expect(merge()).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(merge(OTHER_RUN)).rejects.toMatchObject({ code: "CONFLICT" });
		expect(rig.started).toHaveLength(1);
		expect(await onDisk()).toBe(LAYER);
	});

	test("asked again while it runs, it waits for the same merge; a new run is turned away", async () => {
		await leftover();
		const merging = gate("endBackupSnapshot");
		const cut = new AbortController();
		const first = call("vm.layer.merge", { id: RUN, ...machine() }, cut.signal);
		await merging.at;
		cut.abort(new Error("cut"));
		await expect(first).rejects.toThrow("cut");
		const again = merge();
		await expect(begin(OTHER_RUN)).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(merge(THIRD_RUN)).rejects.toMatchObject({ code: "CONFLICT" });
		merging.release();
		expect(await again).toMatchObject({ result: "merged" });
		expect(rig.started).toHaveLength(2);
	});

	test("checks the machine, and is refused while an agent of an earlier release has its disk", async () => {
		await leftover();
		await expect(
			call("vm.layer.merge", { id: RUN, name: "web", uuid: OTHER_UUID }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		let release = (): void => {};
		const old = rig.oldLocks.hold(
			[`neo-vms/${LAYER}`],
			() =>
				new Promise<void>((done) => {
					release = done;
				}),
		);
		await expect(merge()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(await onDisk()).toBe(LAYER);
		release();
		await old;
		expect(await merge()).toMatchObject({ result: "merged" });
	});
});

describe("vm.layer.remove", () => {
	/** A layer no machine uses: made and merged behind the driver's back, its file back again. */
	async function stray(id = OTHER_RUN): Promise<string> {
		const name = `web-disk0.neo-bk-${id}.qcow2`;
		await vm.createVolume("neo-vms", name, GIB, "qcow2");
		return name;
	}

	test.each([
		"../web-disk0.neo-bk-abc123def456.qcow2",
		"web-disk0..neo-bk-abc123def456.qcow2",
		BASE,
		"web-disk0.neo-au-abc123def456.qcow2",
		"web-disk0.neo-bk-abc123def456.mine.qcow2",
		"web-disk0.neo-bk-abc.qcow2",
	])("refuses %s: not the layer of a backup", async (volume) => {
		await expect(remove(volume, true)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(await volumes()).toContain(BASE);
	});

	test("says that a layer could go, and removes it only when asked to", async () => {
		const name = await stray();
		expect(await remove(name, false)).toEqual({
			outcome: "empty",
			machines: [],
		});
		expect(await volumes()).toContain(name);
		expect(await remove(name, true)).toEqual({
			outcome: "removed",
			machines: [],
		});
		expect(await volumes()).not.toContain(name);
	});

	test("never removes a layer a machine is on, or one a snapshot keeps", async () => {
		await leftover();
		expect(await remove(LAYER, true)).toMatchObject({ outcome: "used" });
		const name = await stray();
		changed.definitions = async (machineName) => [
			...(await vm.definitions(machineName)),
			{
				kind: "snapshot",
				xml: `<domainsnapshot><name>s</name><disks><disk name='vda' snapshot='external' type='file'><driver type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/${name}'/></disk></disks></domainsnapshot>`,
			},
		];
		expect(await remove(name, true)).toMatchObject({ outcome: "used" });
		expect(await volumes()).toEqual(expect.arrayContaining([LAYER, name]));
	});

	test("names the machines that keep a layer from being called unused", async () => {
		const name = await stray();
		changed.removeBackupLayer = async () => ({ unread: ["db"] });
		expect(await remove(name, true)).toEqual({
			outcome: "unread",
			machines: ["db"],
		});
	});

	test("is refused while a unit works on the layer of that run", async () => {
		await begin();
		await expect(remove(LAYER, true)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		rig.kill(RUN);
		const merging = gate("endBackupSnapshot");
		const merged = merge();
		await merging.at;
		await expect(remove(LAYER, true)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		merging.release();
		await merged;
	});
});

describe("a machine on a backup's layer is not changed", () => {
	const changes: [string, AgentOp, () => Promise<unknown>][] = [
		[
			"removed with its disks",
			"vm.delete",
			async () => ({ name: "web", deleteDisks: true }),
		],
		[
			"removed keeping its disks",
			"vm.delete",
			async () => ({ name: "web", deleteDisks: false }),
		],
		[
			"given a bigger disk",
			"vm.disk.expand",
			async () => ({ name: "web", target: "vda", newBytes: GIB }),
		],
		[
			"redefined",
			"vm.definexml",
			async () => ({ xml: await vm.dumpXml("web"), mode: "replace" }),
		],
		[
			"told to give freed memory back",
			"vm.freedmemory",
			async () => ({ name: "web" }),
		],
		[
			"given other hardware",
			"vm.hardware.update",
			async () => ({ name: "web", patch: { vcpus: 1 } }),
		],
		[
			"taken back to a snapshot",
			"vm.snapshot.revert",
			async () => ({ name: "web", snapshot: "s" }),
		],
		[
			"rid of a snapshot",
			"vm.snapshot.delete",
			async () => ({ name: "web", snapshot: "s" }),
		],
		["taken out of libvirt", "vm.retire", async () => ({ name: "web" })],
		[
			"snapshotted",
			"vm.snapshot.create",
			async () => ({
				name: "web",
				snapshot: "s",
				description: "",
				memory: false,
			}),
		],
		[
			"given a safety snapshot",
			"vm.safety.snapshot",
			async () => ({ name: "web", id: OTHER_RUN }),
		],
		[
			"taken back to a safety snapshot",
			"vm.safety.revert",
			async () => ({
				name: "web",
				id: OTHER_RUN,
				savedXml: await vm.dumpXml("web"),
			}),
		],
	];

	// box 1's rule, on box 2 too: the owner's way out of a layer that cannot be merged
	test("removed together with its left-over layer when the owner removes the disks", async () => {
		await leftover();
		await expect(
			call("vm.delete", { name: "web", deleteDisks: true }),
		).resolves.toBeNull();
		expect(await volumes()).toEqual([]);
		expect(await list()).toEqual({ layers: [], unread: [] });
	});

	test.each(changes.filter(([what]) => what !== "removed with its disks"))(
		"not %s while the layer is a left-over",
		async (_what, op, args) => {
			await leftover();
			await expect(call(op, await args())).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(await onDisk()).toBe(LAYER);
			expect(await volumes()).toEqual(expect.arrayContaining([BASE, LAYER]));
		},
	);

	test.each(changes.filter(([, op]) => op !== "vm.retire"))(
		"not %s while a unit is about to make the layer",
		async (_what, op, args) => {
			const hold = rig.holdAt("intent");
			const asked = begin();
			await hold.reached;
			await expect(call(op, await args())).rejects.toMatchObject({
				code: "CONFLICT",
				message: ON_LAYER_TEXT,
			});
			hold.release();
			expect(await asked).toMatchObject({ ok: true });
		},
	);

	test("nor its UEFI variables made anew while it is off", async () => {
		await leftover();
		await vm.power("web", "forceOff");
		await expect(
			call("vm.nvram.materialize", { name: "web" }),
		).rejects.toMatchObject({ code: "CONFLICT", message: ON_LAYER_TEXT });
	});

	test("a machine whose definitions cannot be read can still be removed", async () => {
		changed.definitions = async () => {
			throw new Error("unreadable");
		};
		await expect(
			call("vm.delete", { name: "web", deleteDisks: true }),
		).resolves.toBeNull();
	});

	test("once merged, it is changed again", async () => {
		await begin();
		await end();
		await expect(
			call("vm.delete", { name: "web", deleteDisks: true }),
		).resolves.toBeNull();
	});
});

describe("a box that does not know the operations", () => {
	test("ends only that call's session: the control session still answers", async () => {
		const older = await startTestBox({
			vm: driver() as MockVm,
			agentOps: (real) => {
				const { "vm.layer.support": _def, ...defs } = real.defs;
				const { "vm.layer.support": _handler, ...handlers } = real.handlers;
				return { ...real, defs, handlers } as typeof real;
			},
		});
		try {
			await expect(
				older.connection.call("vm.layer.support", {
					...machine(),
					targets: ["vda"],
				}),
			).rejects.toMatchObject({
				message: expect.stringContaining("unknown operation"),
			});
			expect(older.connection.state.link).toBe("online");
			expect(
				(await older.connection.request("box.ping", {})).t,
			).toBeGreaterThan(0);
		} finally {
			await older.stop();
		}
	});

	// the recovery asks every box for its layers, at the start and hourly: that must not cost the control session
	test("the list of layers ends only that call's session too", async () => {
		const older = await startTestBox({
			vm: driver() as MockVm,
			agentOps: (real) => {
				const { "vm.layer.list": _def, ...defs } = real.defs;
				const { "vm.layer.list": _handler, ...handlers } = real.handlers;
				return { ...real, defs, handlers } as typeof real;
			},
		});
		try {
			let links = 0;
			older.connection.onState(() => {
				links += 1;
			});
			await expect(
				older.connection.call("vm.layer.list", {}),
			).rejects.toMatchObject({
				message: expect.stringContaining("unknown operation"),
			});
			expect(older.connection.state.link).toBe("online");
			expect(links).toBeLessThanOrEqual(1);
		} finally {
			await older.stop();
		}
	});
});

test("nothing of a path leaves the box in a layer's answer", async () => {
	changed.backupLayers = async () => {
		throw new NeoError(
			"UNAVAILABLE",
			"error: cannot open '/var/lib/libvirt/images/neo-vms/x.qcow2'",
		);
	};
	await expect(list()).rejects.toMatchObject({
		code: "UNAVAILABLE",
		message: expect.not.stringContaining("/var/lib"),
	});
});
