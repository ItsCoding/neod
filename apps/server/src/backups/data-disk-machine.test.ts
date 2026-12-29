import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { qcow2Header } from "@neo/host";
import type { RestoreInput, VmPoolName } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { minimalSpec } from "../../../../packages/host/src/contract/vm.contract.js";
import { permissiveGuard } from "../machines/guard.js";
import { type RigDisks, rigDisks } from "../machines/places-rig.js";
import { startRestore } from "./restore.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// Backup and restore of a machine with a disk on the system disk and one on a data disk.

const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
const MIB = 2 ** 20;
const SYSTEM = Buffer.concat([
	qcow2Header({ sizeBytes: 64 * MIB }),
	Buffer.alloc(2 * MIB, 3),
]);
const DATA = Buffer.concat([
	qcow2Header({ sizeBytes: 64 * MIB }),
	Buffer.alloc(3 * MIB, 5),
]);

let rig: Rig;
let disks: RigDisks;
let asked: { bytes: number; pool: string }[];

beforeEach(async () => {
	disks = rigDisks();
	asked = [];
	rig = await makeRig({
		dataKey: randomBytes(32),
		disks,
		guard: {
			...permissiveGuard,
			check: async (need) => {
				asked.push({
					bytes: need.bytes,
					pool: ("pool" in need && need.pool) || "neo-vms",
				});
				return () => {};
			},
		},
	});
	// the mock host keeps no bytes of an upload: here they are what the test looks at
	const upload = rig.vm.uploadVolume.bind(rig.vm);
	rig.vm.uploadVolume = async (pool, name, file) => {
		await upload(pool, name, file);
		rig.vm.putVolume(pool as VmPoolName, name, readFileSync(file));
	};
	const spec = minimalSpec("vm-1", await rig.vm.capabilities());
	const [disk] = spec.disks;
	if (!disk) throw new Error("no disk in the spec");
	await rig.machines.places.ready("disk1");
	await rig.vm.createVolume("neo-vms", "vm-1-disk0.qcow2", 64 * MIB, "qcow2");
	await rig.vm.createVolume("neo-disk1", "vm-1-vdb.qcow2", 64 * MIB, "qcow2");
	rig.vm.putVolume("neo-vms", "vm-1-disk0.qcow2", SYSTEM);
	rig.vm.putVolume("neo-disk1", "vm-1-vdb.qcow2", DATA);
	await rig.vm.define({
		...spec,
		firmware: { kind: "bios" },
		disks: [
			{ ...disk, pool: "neo-vms", volume: "vm-1-disk0.qcow2" },
			{
				...disk,
				target: "vdb",
				pool: "neo-disk1",
				volume: "vm-1-vdb.qcow2",
			},
		],
	});
	await rig.machines.refresh();
});
afterEach(() => rig.dispose());

async function backup() {
	const started = await rig.backups.run({ name: "vm-1", target: TARGET });
	return {
		id: started.backupId,
		view: await finished(rig.jobs, started.jobId),
	};
}

async function restore(input: Record<string, unknown>) {
	const started = await startRestore(rig.backups, {
		opId: crypto.randomUUID(),
		...input,
	} as unknown as RestoreInput);
	return finished(rig.jobs, started.jobId);
}
const asNew = (backupId: string, name: string, more = {}) =>
	restore({ mode: "new", startAfter: false, backupId, name, ...more });

const bytesOf = async (pool: VmPoolName, volume: string) => {
	const parts: Buffer[] = [];
	for await (const part of (await rig.vm.readVolume(pool, volume)).stream)
		parts.push(part as Buffer);
	return Buffer.concat(parts);
};
const poolsNow = async (name: string) =>
	Object.fromEntries(
		((await rig.vm.get(name))?.disks ?? []).map((d) => [d.target, d.pool]),
	);
const names = async (pool: VmPoolName) =>
	(await rig.vm.volumes(pool)).map((v) => v.name).sort();

/** Both disks of a restored machine hold what the backup held. */
async function same(name: string) {
	for (const [target, want] of [
		["vda", SYSTEM],
		["vdb", DATA],
	] as const) {
		const disk = (await rig.vm.get(name))?.disks.find(
			(d) => d.target === target,
		);
		const got = await bytesOf(disk?.pool as VmPoolName, disk?.volume ?? "");
		expect(got.equals(want), `${name} ${target}`).toBe(true);
	}
}

describe("a machine with a disk on a data disk", () => {
	test("is backed up, and goes back to the places its disks lay in", async () => {
		const made = await backup();
		expect(made.view.state).toBe("succeeded");
		asked = [];
		expect((await asNew(made.id, "vm-2")).state).toBe("succeeded");
		expect(await poolsNow("vm-2")).toEqual({
			vda: "neo-vms",
			vdb: "neo-disk1",
		});
		await same("vm-2");
		// the room is asked of the disk that is written to
		expect(asked.map((a) => a.pool).sort()).toEqual(["neo-disk1", "neo-vms"]);
	});

	test("a running one is read in place, and nothing of the backup stays on either disk", async () => {
		await rig.vm.power("vm-1", "start");
		await rig.machines.refresh();
		const before = [await names("neo-vms"), await names("neo-disk1")];
		asked = [];
		const made = await backup();
		expect(made.view.state).toBe("succeeded");
		expect(new Set(asked.map((a) => a.pool))).toEqual(
			new Set(["neo-disk1", "neo-vms"]),
		);
		expect([await names("neo-vms"), await names("neo-disk1")]).toEqual(before);
		expect(await rig.vm.backupOverlays()).toEqual([]);
		expect((await asNew(made.id, "vm-2")).state).toBe("succeeded");
		await same("vm-2");
	});

	test("the backup is refused with the disk's name while the data disk is away", async () => {
		disks.disk1.state = "missing";
		await expect(backup()).rejects.toThrow("The disk Films is not connected");
	});

	test("goes to the system disk when the data disk is not there at the restore", async () => {
		const made = await backup();
		disks.disk1.state = "missing";
		expect((await asNew(made.id, "vm-2")).state).toBe("succeeded");
		expect(await poolsNow("vm-2")).toEqual({ vda: "neo-vms", vdb: "neo-vms" });
		await same("vm-2");
	});

	test("a place the owner chose is used, or refused when it is away", async () => {
		const made = await backup();
		expect(
			(
				await asNew(made.id, "vm-2", {
					diskPool: { vda: "neo-disk2", vdb: "neo-vms" },
				})
			).state,
		).toBe("succeeded");
		expect(await poolsNow("vm-2")).toEqual({
			vda: "neo-disk2",
			vdb: "neo-vms",
		});
		await same("vm-2");
		disks.disk2.state = "missing";
		await expect(
			asNew(made.id, "vm-3", { diskPool: { vda: "neo-disk2" } }),
		).rejects.toThrow("The disk Games is not connected");
		expect(rig.machines.isReserved("vm-3")).toBe(false);
	});

	test("in place it leaves the machine off, also when it had waited for its data disk", async () => {
		const made = await backup();
		const left: string[] = [];
		rig.machines.places.leaveOff = (id) => void left.push(id);
		await restore({
			backupId: made.id,
			mode: "overwrite",
			confirmName: "vm-1",
			safetySnapshot: false,
		});
		expect(left).toEqual([(await rig.vm.get("vm-1"))?.id]);
	});

	test("in place it takes the old disks away where they lay", async () => {
		const made = await backup();
		rig.vm.putVolume("neo-disk1", "vm-1-vdb.qcow2", SYSTEM);
		expect(
			(
				await restore({
					backupId: made.id,
					mode: "overwrite",
					confirmName: "vm-1",
					safetySnapshot: false,
				})
			).state,
		).toBe("succeeded");
		expect(await poolsNow("vm-1")).toEqual({
			vda: "neo-vms",
			vdb: "neo-disk1",
		});
		await same("vm-1");
	});
});
