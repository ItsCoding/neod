import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VmPoolName } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import type { Context } from "../context.js";
import { audit } from "../db/schema.js";
import {
	createMachineCreateJob,
	type RunTool,
} from "../jobs/kinds/machine-create.js";
import type { JobImpl } from "../jobs/service.js";
import {
	content,
	type DiskRig,
	diskRig,
	fileOf,
	VM1,
} from "../machines/disk-move-rig.js";
import { appRouter } from "./index.js";

// The changes of a machine that write a disk, on a server with the data disks "Films" (disk1) and "Games" (disk2).

const GIB = 2 ** 30;
let rig: DiskRig;

beforeEach(async () => {
	rig = await diskRig();
	const staging = join(rig.base, "staging");
	mkdirSync(staging);
	const runTool: RunTool = async (_file, args) => {
		if (args[0] === "info")
			return JSON.stringify({
				"virtual-size": GIB,
				filename: "image",
				format: "qcow2",
				children: [{ name: "file", info: { format: "file" } }],
				"format-specific": { type: "qcow2", data: { compat: "1.1" } },
			});
		if (args[0] === "convert")
			writeFileSync(args.at(-1) as string, "converted");
		return "";
	};
	rig.jobs.register(
		createMachineCreateJob({
			runTool,
			stagingDir: staging,
			stepDelayMs: () => 0,
		}) as JobImpl<unknown>,
	);
});
afterEach(() => rig.dispose());

const caller = () =>
	appRouter.createCaller({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			guard: rig.machines.guard,
			machines: rig.machines,
			jobs: rig.jobs,
			diskMoves: rig.moves,
		},
		deps: {
			db: rig.db,
			clock: Date.now,
			config: { features: [] },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context);

const input = (over: Record<string, unknown> = {}) =>
	({
		opId: randomUUID(),
		name: "vm-2",
		preset: "linux",
		source: { kind: "blank" },
		vcpus: 2,
		memoryMiB: 2048,
		diskGiB: 1,
		diskBus: "virtio",
		network: { kind: "nat" },
		startAfter: false,
		...over,
	}) as never;

async function create(over: Record<string, unknown> = {}) {
	const { jobId } = await caller().machines.create(input(over));
	const view = await finished(rig.jobs, jobId);
	await rig.machines.refresh();
	return view;
}
const disksOf = async (name: string) =>
	((await rig.host.get(name))?.disks ?? []).map((d) => `${d.pool}/${d.volume}`);
const names = async (pool: VmPoolName) =>
	(await rig.host.volumes(pool)).map((v) => v.name).sort();

describe("a new machine", () => {
	test("goes to the system disk when nobody says where", async () => {
		expect((await create()).state).toBe("succeeded");
		expect(await disksOf("vm-2")).toEqual(["neo-vms/vm-2-disk0.qcow2"]);
		expect(rig.guard.asked).toEqual([{ bytes: GIB }]);
	});

	test("goes to the data disk that was chosen, and the room is asked of that disk", async () => {
		expect((await create({ place: "disk1" })).state).toBe("succeeded");
		expect(await disksOf("vm-2")).toEqual(["neo-disk1/vm-2-disk0.qcow2"]);
		expect(await names("neo-vms")).toEqual([`${VM1}-disk0.qcow2`]);
		expect(rig.guard.asked).toEqual([{ bytes: GIB, pool: "neo-disk1" }]);
	});

	test("is refused with the disk's name while that disk is away, and the name is free again", async () => {
		rig.disks.disk1.state = "missing";
		await expect(create({ place: "disk1" })).rejects.toThrow(
			"The disk Films is not connected",
		);
		expect(rig.machines.isReserved("vm-2")).toBe(false);
		expect(rig.jobs.activeParams("machine.create")).toEqual([]);
	});

	test("an image is unpacked on the system disk and put on the data disk", async () => {
		await rig.host.createVolume("neo-iso", "appliance.qcow2", GIB, "qcow2");
		const view = await create({
			place: "disk2",
			source: {
				kind: "import",
				image: { pool: "neo-iso", volume: "appliance.qcow2" },
			},
		});
		expect(view.state).toBe("succeeded");
		expect(await disksOf("vm-2")).toEqual(["neo-disk2/vm-2-disk0.qcow2"]);
		expect(rig.guard.asked.map((a) => a.pool)).toEqual([
			"neo-disk2",
			undefined,
		]);
	});

	test.each([
		["system", "disk1"],
		["disk1", "system"],
		["disk1", "disk2"],
		["disk1", "disk1"],
	] as const)("a copy of a machine on %s goes to %s", async (from, to) => {
		const pool = from === "system" ? "neo-vms" : (`neo-${from}` as const);
		if (from !== "system") await rig.places.ready(from);
		await rig.addMachine("vm-5", pool, content(4));
		await rig.machines.refresh();
		const view = await create({
			place: to,
			source: { kind: "clone", from: "vm-5" },
		});
		expect(view.state, view.message ?? "").toBe("succeeded");
		const there = to === "system" ? "neo-vms" : (`neo-${to}` as const);
		expect(await disksOf("vm-2")).toEqual([`${there}/vm-2-disk0.qcow2`]);
		expect(await disksOf("vm-5")).toEqual([`${pool}/vm-5-disk0.qcow2`]);
		expect(
			(await fileOf(rig.host, pool, "vm-5-disk0.qcow2")).equals(content(4)),
		).toBe(true);
	});

	test("a copy of a machine whose disk is away is refused with the disk's name", async () => {
		await rig.places.ready("disk1");
		await rig.addMachine("vm-5", "neo-disk1");
		await rig.machines.refresh();
		rig.disks.disk1.state = "missing";
		await expect(
			create({ source: { kind: "clone", from: "vm-5" } }),
		).rejects.toThrow("The disk Films is not connected");
	});
});

describe("the disks of a machine", () => {
	test("one more goes to the chosen place", async () => {
		await caller().machines.disks.add({
			name: VM1,
			sizeGiB: 1,
			bus: "virtio",
			place: "disk1",
			opId: randomUUID(),
		});
		const [first, second] = await disksOf(VM1);
		expect(first).toBe(`neo-vms/${VM1}-disk0.qcow2`);
		expect(second).toMatch(/^neo-disk1\//);
		expect(rig.guard.asked).toEqual([{ bytes: GIB, pool: "neo-disk1" }]);
		// it holds the disk it lies on while the machine runs
		expect(await rig.places.usedBy("disk1")).toEqual([]);
		await rig.host.power(VM1, "start");
		expect(await rig.places.usedBy("disk1")).toEqual([VM1]);
	});

	test("a bigger one asks the disk it lies on for the room", async () => {
		await create({ place: "disk2" });
		rig.guard.asked.length = 0;
		await caller().machines.disks.expand({
			name: "vm-2",
			target: "vda",
			newSizeGiB: 3,
			opId: randomUUID(),
		});
		expect(rig.guard.asked).toEqual([{ bytes: 2 * GIB, pool: "neo-disk2" }]);
		expect((await rig.host.get("vm-2"))?.disks[0]?.capacityBytes).toBe(3 * GIB);
	});

	test("a snapshot asks each disk it writes on for its part", async () => {
		await caller().machines.disks.add({
			name: VM1,
			sizeGiB: 1,
			bus: "virtio",
			place: "disk1",
			opId: randomUUID(),
		});
		await rig.machines.refresh();
		rig.guard.asked.length = 0;
		await caller().machines.snapshots.create({
			name: VM1,
			snapshot: "before",
			description: "",
			memory: false,
			opId: randomUUID(),
		});
		expect(rig.guard.asked.map((a) => a.pool)).toEqual([
			undefined,
			"neo-disk1",
		]);
	});

	test("deleting the machine deletes its disk on the data disk", async () => {
		await create({ place: "disk1" });
		expect(await names("neo-disk1")).toEqual(["vm-2-disk0.qcow2"]);
		await caller().machines.delete({
			name: "vm-2",
			deleteDisks: true,
			opId: randomUUID(),
		});
		expect(await names("neo-disk1")).toEqual([]);
	});

	test("with a disk on a data disk that is not there the machine is not deleted, and the disk is named", async () => {
		await create({ place: "disk1" });
		rig.disks.disk1.state = "missing";
		const remove = (deleteDisks: boolean) =>
			caller().machines.delete({
				name: "vm-2",
				deleteDisks,
				opId: randomUUID(),
			});
		await expect(remove(true)).rejects.toThrow(
			"The disk Films is not connected",
		);
		expect(await rig.host.get("vm-2")).not.toBeNull();
		// without its files it can go
		await remove(false);
		expect(await rig.host.get("vm-2")).toBeNull();
	});

	test("a pool that was stopped is started for the delete", async () => {
		await create({ place: "disk1" });
		await rig.host.setDiskPool("neo-disk1", false);
		await caller().machines.delete({
			name: "vm-2",
			deleteDisks: true,
			opId: randomUUID(),
		});
		expect(await names("neo-disk1")).toEqual([]);
	});
});

describe("moving a disk", () => {
	const actions = () =>
		rig.db
			.select()
			.from(audit)
			.all()
			.map((r) => `${r.action} (${r.target})`);

	test("is written down with the machine, the disk and both places", async () => {
		const { jobId } = await caller().machines.disks.move({
			name: VM1,
			target: "vda",
			to: "disk1",
			opId: randomUUID(),
		});
		expect((await finished(rig.jobs, jobId)).state).toBe("succeeded");
		expect(actions()).toEqual([
			`machine.disk.move vda from system to disk1 (${VM1})`,
		]);
	});

	test("a disk outside neod's folders is brought in without its path in the row", async () => {
		const path = "/mnt/ssd/vm-1.qcow2";
		rig.host.setDiskPath(VM1, "vda", path, content(3));
		const { jobId } = await caller().machines.disks.move({
			name: VM1,
			target: "vda",
			to: "disk1",
			opId: randomUUID(),
		});
		const view = await finished(rig.jobs, jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(actions()).toEqual([
			`machine.disk.move vda from outside to disk1 (${VM1})`,
		]);
	});

	test("a path cannot be sent", async () => {
		await expect(
			caller().machines.disks.move({
				name: VM1,
				target: "vda",
				to: "disk1",
				path: "/etc/shadow",
				opId: randomUUID(),
			} as never),
		).rejects.toThrow(/Unrecognized key/);
		await expect(
			caller().machines.disks.move({
				name: VM1,
				target: "vda",
				to: "/mnt/ssd",
				opId: randomUUID(),
			} as never),
		).rejects.toThrow();
		expect(actions()).toEqual([]);
	});
});

test("the places are listed with their room, the system disk first", async () => {
	rig.disks.disk2.state = "missing";
	expect(await caller().machines.places()).toMatchObject([
		{ place: "system", name: "System disk", ready: true },
		{ place: "disk1", name: "Films", ready: true, freeBytes: 600 },
		{ place: "disk2", name: "Games", ready: false },
	]);
});
