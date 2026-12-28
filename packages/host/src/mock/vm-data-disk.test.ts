import { Readable } from "node:stream";
import { expect, test } from "vitest";
import { minimalSpec } from "../contract/vm.contract.js";
import { createMockVm } from "./vm.js";

// The mock host with a data disk: it refuses what a real one refuses, so a test of the server notices a wrong pool.

const DISK1 = "/srv/disks/disk1/neod/machines";

async function onDisk1() {
	const vm = createMockVm();
	await vm.setDiskPool("neo-disk1", true);
	await vm.createVolume("neo-disk1", "vm-1-disk0.qcow2", 2 ** 26, "qcow2");
	const spec = minimalSpec("vm-1", await vm.capabilities());
	await vm.define({
		...spec,
		disks: spec.disks.map((d) => ({ ...d, pool: "neo-disk1" as const })),
	});
	return vm;
}

test("a pool is there once it was started, and its files are apart from the ones of the system disk", async () => {
	const vm = createMockVm();
	await expect(
		vm.createVolume("neo-disk1", "vm-1-disk0.qcow2", 2 ** 26, "qcow2"),
	).rejects.toMatchObject({ code: "UNAVAILABLE" });
	await vm.setDiskPool("neo-disk1", true);
	await vm.createVolume("neo-disk1", "vm-1-disk0.qcow2", 2 ** 26, "qcow2");
	await vm.createVolume("neo-vms", "vm-1-disk0.qcow2", 2 ** 26, "qcow2");
	expect((await vm.volumes("neo-disk1")).map((v) => v.path)).toEqual([
		`${DISK1}/vm-1-disk0.qcow2`,
	]);
	await vm.deleteVolume("neo-vms", "vm-1-disk0.qcow2");
	expect(await vm.volumes("neo-disk1")).toHaveLength(1);
	vm.reset();
	expect((await vm.pools()).map((p) => p.name)).not.toContain("neo-disk1");
});

test("a machine does not start while the pool of its disk is off", async () => {
	const vm = await onDisk1();
	await vm.setDiskPool("neo-disk1", false);
	await expect(vm.power("vm-1", "start")).rejects.toBeTruthy();
	expect((await vm.get("vm-1"))?.state).toBe("stopped");
	await vm.setDiskPool("neo-disk1", true);
	await vm.power("vm-1", "start");
});

test("the facts of a disk, also of one neod does not keep", async () => {
	const vm = await onDisk1();
	expect(await vm.diskFacts("vm-1", "vda")).toMatchObject({
		running: false,
		path: `${DISK1}/vm-1-disk0.qcow2`,
		format: "qcow2",
		snapshots: 0,
		savedState: false,
		others: [],
	});
	vm.setDiskPath("vm-1", "vda", "/mnt/ssd/vm-1.qcow2");
	expect((await vm.diskFacts("vm-1", "vda")).path).toBe("/mnt/ssd/vm-1.qcow2");
	expect(await vm.dumpXml("vm-1")).toContain("/mnt/ssd/vm-1.qcow2");
});

test("a stream goes into the pool that is named", async () => {
	const vm = await onDisk1();
	const data = Buffer.alloc(2 ** 16, 7);
	await vm.createVolume("neo-disk1", "in.raw", data.length, "raw");
	await vm.writeVolume(
		"neo-disk1",
		"in.raw",
		data.length,
		Readable.from([data]),
	);
	const read = await vm.readVolume("neo-disk1", "in.raw");
	const got: Buffer[] = [];
	for await (const c of read.stream) got.push(c as Buffer);
	expect(Buffer.concat(got).equals(data)).toBe(true);
	await expect(vm.readVolume("neo-vms", "in.raw")).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});
