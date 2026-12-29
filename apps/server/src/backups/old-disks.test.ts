import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DiskMoveNotes } from "../machines/disk-move-notes.js";
import { type RigDisks, rigDisks } from "../machines/places-rig.js";
import { makeRig, type Rig } from "./test-rig.js";

// The list of old disks: what the owner reads about a file a move or a restore left, and that no file is lost from it.

const GIB = 2 ** 30;
const VM = { name: "vm-1", uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a70" };
const FILE = { pool: "neo-disk1", volume: "vm-1-disk0.qcow2" } as const;
const MOVED = "the disk vda was moved to System disk";

let rig: Rig;
let disks: RigDisks;
beforeEach(async () => {
	disks = rigDisks();
	rig = await makeRig({ disks });
	await rig.machines.places.ready("disk1");
	await rig.vm.createVolume(FILE.pool, FILE.volume, 3 * GIB, "qcow2");
});
afterEach(() => rig.dispose());

const record = (manual: boolean, why = "a snapshot still used it") =>
	rig.backups.recordOldDisks("local", VM, [{ ...FILE, why }], { manual });
const names = async () => (await rig.vm.volumes(FILE.pool)).map((v) => v.name);
const told = () =>
	rig.backups.attention().find((a) => a.id.startsWith("old-disk:"));

describe("a disk the owner decides about", () => {
	test("is said to stay until it is removed, on the disk it lies on, with its size", async () => {
		await record(true, MOVED);
		const item = told();
		expect(item?.title).toBe("An old disk of vm-1 is still on Films");
		expect(item?.detail).toContain(MOVED);
		expect(item?.detail).toContain("3.0 GiB");
		expect(item?.detail).toContain("until you remove it");
		expect(item?.detail).not.toMatch(/restore|by itself as soon/);
		await rig.backups.sweepOldDisks();
		expect(await names()).toEqual([FILE.volume]);
	});

	test("is not removed when it was on the list as one that goes by itself", async () => {
		await record(false);
		await record(true, MOVED);
		expect(rig.backups.oldDisks()).toEqual([
			expect.objectContaining({ ...FILE, manual: true, why: MOVED }),
		]);
		await rig.backups.sweepOldDisks();
		expect(await names()).toEqual([FILE.volume]);
	});

	test("stays the owner's when a restore names it later", async () => {
		await record(true, MOVED);
		await record(false);
		expect(rig.backups.oldDisks()).toEqual([
			expect.objectContaining({ manual: true, why: MOVED }),
		]);
	});
});

test("a disk of a restore is said to go by itself, and goes", async () => {
	await record(false);
	expect(told()?.detail).toContain("removed by itself as soon as");
	await rig.backups.sweepOldDisks();
	expect(await names()).toEqual([]);
	expect(rig.backups.oldDisks()).toEqual([]);
});

test("what is put on the list while it is worked off stays on it", async () => {
	await record(false);
	const other = { ...FILE, volume: "vm-1-disk1.qcow2" };
	await rig.vm.createVolume(other.pool, other.volume, GIB, "qcow2");
	const holders = rig.vm.volumeHolders.bind(rig.vm);
	rig.vm.volumeHolders = async (pool, volume) => {
		rig.vm.volumeHolders = holders;
		await rig.backups.recordOldDisks("local", VM, [{ ...other, why: MOVED }], {
			manual: true,
		});
		return holders(pool, volume);
	};
	await rig.backups.sweepOldDisks();
	expect(rig.backups.oldDisks().map((d) => d.volume)).toEqual([other.volume]);
	expect(await names()).toEqual([other.volume]);
});

test("one that becomes the owner's while the list is worked off is not removed", async () => {
	await record(false);
	const holders = rig.vm.volumeHolders.bind(rig.vm);
	rig.vm.volumeHolders = async (pool, volume) => {
		rig.vm.volumeHolders = holders;
		await record(true, MOVED);
		return holders(pool, volume);
	};
	await rig.backups.sweepOldDisks();
	expect(await names()).toEqual([FILE.volume]);
	expect(rig.backups.oldDisks()).toHaveLength(1);
});

describe("a file a move of a disk works on", () => {
	const note = (side: "from" | "to") => {
		const at = { pool: FILE.pool, volume: FILE.volume };
		const none = { pool: "neo-vms" as const, volume: "x.qcow2" };
		const notes = new DiskMoveNotes(rig.db, () => 1);
		notes.put({
			jobId: "move",
			...VM,
			target: "vda",
			from: {
				path: "/x",
				format: "qcow2",
				...(side === "from" ? at : none),
			},
			to: { made: true, ...(side === "to" ? at : none) },
			start: false,
			switched: true,
			picture: null,
			done: false,
			since: 1,
		});
		return notes;
	};

	test.each(["from", "to"] as const)("is not removed (%s)", async (side) => {
		await record(false);
		const notes = note(side);
		await rig.backups.sweepOldDisks();
		expect(await names()).toEqual([FILE.volume]);
		await expect(
			rig.backups.removeOldDisk("local", FILE.pool, FILE.volume),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await names()).toEqual([FILE.volume]);
		notes.drop("move");
		await rig.backups.sweepOldDisks();
		expect(await names()).toEqual([]);
	});

	test("becomes the owner's where it is on the list, and is not put there", async () => {
		rig.backups.keepOldDisk("local", FILE.pool, FILE.volume);
		expect(rig.backups.oldDisks()).toEqual([]);
		await record(false);
		rig.backups.keepOldDisk("local", FILE.pool, FILE.volume);
		await rig.backups.sweepOldDisks();
		expect(await names()).toEqual([FILE.volume]);
		expect(rig.backups.oldDisks()[0]?.manual).toBe(true);
	});
});

test("a disk whose place is away stays on the list", async () => {
	await record(false);
	await rig.vm.setDiskPool("neo-disk1", false);
	await rig.backups.sweepOldDisks();
	expect(rig.backups.oldDisks()).toHaveLength(1);
});
