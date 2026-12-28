import type { VmDriver } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { type DiskRig, diskRig, pathIn, VM1 } from "./disk-move-rig.js";
import {
	assertPlaceOnBox,
	diskWorkOf,
	MachinePlaces,
	UNSEEN_MACHINES,
} from "./places.js";

let rig: DiskRig;
afterEach(() => rig?.dispose());
const OP = "00000000-0000-4000-8000-000000000001";
const pools = async () =>
	(await rig.host.pools())
		.filter((p) => p.name.startsWith("neo-disk"))
		.map((p) => [p.name, p.active]);

describe("a data disk as a place for machines", () => {
	test("has its folder made and its pool started when it is wanted, and not before", async () => {
		rig = await diskRig();
		await rig.places.follow();
		expect(await pools()).toEqual([]);
		expect(await rig.places.ready("disk1")).toBe("neo-disk1");
		expect(rig.calls).toEqual([
			{ op: "datadisk.folder", args: { slot: "disk1", folder: "machines" } },
		]);
		expect(await pools()).toEqual([["neo-disk1", true]]);
		expect(await rig.places.ready("system")).toBe("neo-vms");
	});

	test("nothing is made on a disk that is away, and its name is said", async () => {
		rig = await diskRig();
		rig.disks.disk1.state = "missing";
		await expect(rig.places.ready("disk1")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The disk Films is not connected",
		});
		expect(rig.calls).toEqual([]);
		expect(await pools()).toEqual([]);
	});

	test("its pool goes and comes with the disk", async () => {
		rig = await diskRig();
		await rig.places.ready("disk1");
		rig.disks.disk1.state = "missing";
		await rig.places.follow();
		expect(await pools()).toEqual([["neo-disk1", false]]);
		rig.disks.disk1.state = "ready";
		await rig.places.follow();
		expect(await pools()).toEqual([["neo-disk1", true]]);
	});

	test("the places are listed with their names and their room", async () => {
		rig = await diskRig();
		rig.disks.disk2.state = "missing";
		expect(await rig.places.list()).toEqual([
			{
				place: "system",
				name: "System disk",
				ready: true,
				totalBytes: expect.any(Number),
				freeBytes: expect.any(Number),
			},
			{
				place: "disk1",
				name: "Films",
				ready: true,
				totalBytes: 1000,
				freeBytes: 600,
			},
			{
				place: "disk2",
				name: "Games",
				ready: false,
				totalBytes: 1000,
				freeBytes: 600,
			},
		]);
	});

	test("a machine on another box has no data disk of this server", () => {
		expect(() => assertPlaceOnBox("disk1", "box-2")).toThrow(/another box/);
		assertPlaceOnBox("disk1", "local");
		assertPlaceOnBox("system", "box-2");
		assertPlaceOnBox(undefined, "box-2");
	});
});

describe("a machine with its disk on a data disk", () => {
	const onDisk1 = async () => {
		rig = await diskRig();
		await rig.places.ready("disk1");
		await rig.addMachine("vm-2", "neo-disk1");
		await rig.machines.refresh();
	};

	test("does not start while the disk is away, says its name, and is stopped, not crashed", async () => {
		await onDisk1();
		rig.disks.disk1.state = "missing";
		await expect(rig.machines.power("vm-2", "start", OP)).rejects.toMatchObject(
			{ message: "The disk Films is not connected" },
		);
		expect((await rig.host.get("vm-2"))?.state).toBe("stopped");
		// one on the system disk is not held up by it
		await rig.machines.power(VM1, "start", OP);
	});

	test("starts when the disk is back, also when its pool was not started since", async () => {
		await onDisk1();
		await rig.host.setDiskPool("neo-disk1", false);
		await rig.machines.power("vm-2", "start", OP);
		expect((await rig.host.get("vm-2"))?.state).toBe("running");
	});

	test("holds the disk while it runs, and not when it is off", async () => {
		await onDisk1();
		expect(await rig.places.usedBy("disk1")).toEqual([]);
		await rig.machines.power("vm-2", "start", OP);
		expect(await rig.places.usedBy("disk1")).toEqual(["vm-2"]);
		expect(await rig.places.usedBy("disk2")).toEqual([]);
		await rig.host.power("vm-2", "pause");
		expect(await rig.places.usedBy("disk1")).toEqual(["vm-2"]);
		await rig.host.power("vm-2", "forceOff");
		expect(await rig.places.usedBy("disk1")).toEqual([]);
	});

	test("the disk counts as in use when libvirt does not say what runs", async () => {
		await onDisk1();
		const places = new MachinePlaces({
			driver: {
				...rig.host,
				list: async () => {
					throw new Error("libvirt is not there");
				},
			} as VmDriver,
			helper: { call: async () => ({ ok: true }) as never },
			disks: () => undefined,
			work: () => [],
			onError: () => {},
		});
		expect(await places.usedBy("disk1")).toEqual([UNSEEN_MACHINES]);
	});
});

test("the jobs that write on a data disk count as its users", () => {
	const active: Record<string, unknown[]> = {
		"machine.create": [{ name: "vm-3", place: "disk1" }, { name: "vm-4" }],
		"machine.disk-move": [{ name: "vm-5", from: "disk2", to: "system" }],
		"vm.restore": [{ name: "vm-6", diskPool: { vda: "neo-disk1" } }, null],
	};
	const work = diskWorkOf({
		activeParams: (kind) =>
			(active[kind] ?? []).map((params, i) => ({ id: String(i), params })),
	});
	expect(work).toEqual([
		{ name: "vm-6", pools: ["neo-disk1"] },
		{ name: "", pools: [] },
		{ name: "vm-3", pools: ["neo-disk1"] },
		{ name: "vm-4", pools: [] },
		{ name: "vm-5", pools: ["neo-vms", "neo-disk2"] },
	]);
	expect(pathIn("disk1", "x")).toBe("/srv/disks/disk1/neod/machines/x");
});
