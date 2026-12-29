import type { VmDriver } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { type DiskRig, diskRig, pathIn, VM1 } from "./disk-move-rig.js";
import {
	assertPlaceOnBox,
	diskWorkOf,
	MachinePlaces,
	UNSEEN_MACHINES,
} from "./places.js";
import { rigPlaces } from "./places-rig.js";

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

	test("the helper is asked for the folder once, not at every use", async () => {
		rig = await diskRig();
		await Promise.all([rig.places.ready("disk1"), rig.places.ready("disk1")]);
		await rig.places.ready("disk1");
		expect(rig.calls).toHaveLength(1);
		// a pool that was stopped is looked after again
		await rig.host.setDiskPool("neo-disk1", false);
		await rig.places.ready("disk1");
		expect(rig.calls).toHaveLength(2);
		expect(await pools()).toEqual([["neo-disk1", true]]);
	});

	test("a pool of that name that points somewhere else is refused, also when it runs", async () => {
		rig = await diskRig();
		await rig.places.ready("disk1");
		rig.host.setDiskPool = async () => {
			throw new Error("The storage pool neo-disk1 was made by something else");
		};
		await expect(rig.places.ready("disk1")).rejects.toThrow(/something else/);
	});

	test("the pools run once neod has started, and not only at the first look later", async () => {
		rig = await diskRig();
		await rig.places.ready("disk1");
		await rig.host.setDiskPool("neo-disk1", false);
		const places = rig.again().places;
		await places.start();
		places.stop();
		expect(await pools()).toEqual([["neo-disk1", true]]);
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

	// a disk that was just set up or came back counts as away until the next look, and a machine may be copied to it already
	test("its pool is not stopped for what a disk was before it was ready", async () => {
		rig = await diskRig();
		await rig.places.ready("disk1");
		rig.disks.disk1.seen = "not-finished";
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

	test("holds the disk while a job reads its files, though it is off", async () => {
		await onDisk1();
		const reading = (kind: string, params: unknown) =>
			rigPlaces(rig.host, rig.disks, {
				work: () =>
					diskWorkOf({
						activeParams: (k) => (k === kind ? [{ id: "1", params }] : []),
					}),
			}).usedBy("disk1");
		for (const [kind, params] of [
			["vm.backup", { machine: "vm-2" }],
			["disk.export", { name: "vm-2" }],
			["machine.move", { name: "vm-2", from: "local", to: "box-2" }],
			["machine.create", { source: { kind: "clone", from: "vm-2" } }],
		] as const)
			expect(await reading(kind, params), kind).toEqual(["vm-2"]);
		// one of that name on another box, and one that lies elsewhere
		expect(await reading("vm.backup", { machine: "vm-2", box: "b" })).toEqual(
			[],
		);
		expect(await reading("vm.backup", { machine: VM1 })).toEqual([]);
	});

	test("is known to be kept there also when it is off", async () => {
		await onDisk1();
		expect(await rig.places.keptOn("disk1")).toEqual(["vm-2"]);
		expect(await rig.places.keptOn("disk2")).toEqual([]);
	});

	describe("when the disk was away and is back", () => {
		const away = async (autostart: boolean) => {
			await onDisk1();
			await rig.host.updateHardware("vm-2", { autostart });
			rig.disks.disk1.state = "missing";
		};
		const back = async () => {
			rig.disks.disk1.state = "ready";
			await rig.places.follow();
			return (await rig.host.get("vm-2"))?.state;
		};

		test("it is started when the host could not start it", async () => {
			await away(true);
			rig.host.goesOff("vm-2", "failed");
			await rig.places.follow();
			expect((await rig.host.get("vm-2"))?.state).toBe("stopped");
			expect(await back()).toBe("running");
		});

		test("it stays off when it is not set to start with the host, or was turned off", async () => {
			await away(false);
			rig.host.goesOff("vm-2", "failed");
			await rig.places.follow();
			expect(await back()).toBe("stopped");
			rig.dispose();
			await away(true);
			await rig.places.follow();
			expect(await back()).toBe("stopped");
		});

		test("a machine neod works on is started once that is over", async () => {
			await away(true);
			rig.host.goesOff("vm-2", "failed");
			await rig.places.follow();
			const release = await rig.machines.hold("vm-2", "disk", "local");
			expect(await back()).toBe("stopped");
			rig.now.value += 30_000;
			expect(await back()).toBe("stopped");
			expect(rig.said).toEqual([
				"vm-2: Its data disk is back, but neod cannot start it yet: vm-2 is busy: disk",
			]);
			expect(rig.log).toEqual([]);
			release();
			rig.now.value += 60_000;
			expect(await back()).toBe("running");
			expect(rig.said.at(-1)).toBe(
				"vm-2: Its data disk is back, so neod started it",
			);
		});

		test("a disk that drops right before the start does not use up the try", async () => {
			await away(true);
			rig.host.goesOff("vm-2", "failed");
			await rig.places.follow();
			const refresh = rig.machines.power.bind(rig.machines);
			rig.machines.power = async (...args) => {
				rig.machines.power = refresh;
				rig.disks.disk1.state = "missing";
				return refresh(...args);
			};
			expect(await back()).toBe("stopped");
			await rig.places.follow();
			expect(await back()).toBe("running");
		});

		test("a machine that was restored meanwhile is left as the restore left it", async () => {
			await away(true);
			rig.host.goesOff("vm-2", "failed");
			await rig.places.follow();
			rig.places.leaveOff((await rig.host.get("vm-2"))?.id ?? "");
			expect(await back()).toBe("stopped");
		});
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
		"vm.backup": [{ machine: "vm-7" }],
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
		{ name: "vm-7", pools: [], disksOf: "vm-7" },
	]);
	expect(pathIn("disk1", "x")).toBe("/srv/disks/disk1/neod/machines/x");
});
