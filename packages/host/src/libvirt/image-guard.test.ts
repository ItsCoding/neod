import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { createMockVm } from "../mock/vm.js";
import type { VmDriver } from "../ports.js";
import {
	assertDefinitionDisksSelfContained,
	assertVolumeSelfContained,
	hardDiskVolumes,
	readQcow2Head,
} from "./image-guard.js";
import { qcow2Header } from "./qcow2-fixture.js";

const POOL = "/var/lib/libvirt/images/neo-vms";

async function put(
	vm: VmDriver,
	name: string,
	head: Buffer,
	pool: "neo-vms" | "neo-iso" = "neo-vms",
): Promise<void> {
	await vm.createVolume(pool, name, 1 << 20, "qcow2");
	await vm.writeVolume(pool, name, head.length, Readable.from([head]));
}

describe("readQcow2Head", () => {
	test("anything that is not a qcow2 image names nothing", () => {
		expect(readQcow2Head(Buffer.alloc(100)).qcow2).toBe(false);
		expect(
			readQcow2Head(Buffer.from("# Disk DescriptorFile\n")).backing,
		).toBeNull();
	});

	test("a header with no backing file and no data file", () => {
		expect(readQcow2Head(qcow2Header({}))).toMatchObject({
			qcow2: true,
			backing: null,
		});
		expect(readQcow2Head(qcow2Header({ version: 2 })).backing).toBeNull();
	});

	test("the backing file and its format are read, in version 2 and 3", () => {
		for (const version of [2, 3] as const)
			expect(
				readQcow2Head(
					qcow2Header({
						version,
						backing: "/etc/hostname",
						backingFormat: "raw",
					}),
				),
			).toMatchObject({ backing: "/etc/hostname", backingFormat: "raw" });
	});

	test("an external data file is refused, by its bit and by its extension", () => {
		expect(() =>
			readQcow2Head(qcow2Header({ dataFile: "/etc/shadow" })),
		).toThrow(/another file/);
	});

	test("a cut or odd header is refused", () => {
		expect(() => readQcow2Head(qcow2Header({}).subarray(0, 40))).toThrow(
			/cut short/,
		);
		const odd = qcow2Header({});
		odd.writeUInt32BE(9, 4);
		expect(() => readQcow2Head(odd)).toThrow(/version/);
		const far = qcow2Header({ backing: "x" });
		far.writeBigUInt64BE(10n ** 12n, 8);
		expect(() => readQcow2Head(far)).toThrow(/not in the header/);
	});
});

describe("assertVolumeSelfContained", () => {
	test("a plain image, a raw one and an empty one pass", async () => {
		const vm = createMockVm();
		await put(vm, "plain.qcow2", qcow2Header({}));
		await vm.createVolume("neo-vms", "raw.img", 1 << 20, "raw");
		await vm.createVolume("neo-vms", "fresh.qcow2", 1 << 20, "qcow2");
		for (const name of ["plain.qcow2", "raw.img", "fresh.qcow2"])
			await assertVolumeSelfContained(vm, "neo-vms", name);
	});

	test.each([
		["a file elsewhere on the box", "/etc/hostname"],
		[
			"a file of another folder written with ..",
			`${POOL}/../../../../etc/hostname`,
		],
		["a file of the ISO pool", "/var/lib/libvirt/images/neo-iso/x.iso"],
		["a relative path out of the pool", "../neo-iso/x.iso"],
		["a json pseudo-file", 'json:{"driver":"file","filename":"/etc/hostname"}'],
		["a URL", "nbd://192.168.1.2/x"],
	])("a header naming %s is refused", async (_what, backing) => {
		const vm = createMockVm();
		await put(vm, "evil.qcow2", qcow2Header({ backing, backingFormat: "raw" }));
		await expect(
			assertVolumeSelfContained(vm, "neo-vms", "evil.qcow2"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a backing file whose format is not said or is not qcow2/raw is refused", async () => {
		const vm = createMockVm();
		await put(vm, "base.qcow2", qcow2Header({}));
		await put(vm, "none.qcow2", qcow2Header({ backing: `${POOL}/base.qcow2` }));
		await put(
			vm,
			"vmdk.qcow2",
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "vmdk" }),
		);
		for (const name of ["none.qcow2", "vmdk.qcow2"])
			await expect(
				assertVolumeSelfContained(vm, "neo-vms", name),
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a snapshot overlay on a base in the pool passes, by full path and by plain name", async () => {
		const vm = createMockVm();
		await put(vm, "base.qcow2", qcow2Header({}));
		await put(
			vm,
			"overlay.qcow2",
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "qcow2" }),
		);
		await put(
			vm,
			"overlay2.qcow2",
			qcow2Header({ backing: "overlay.qcow2", backingFormat: "qcow2" }),
		);
		await assertVolumeSelfContained(vm, "neo-vms", "overlay.qcow2");
		await assertVolumeSelfContained(vm, "neo-vms", "overlay2.qcow2");
	});

	test("the chain is followed: a base in the pool whose own header names another file is refused", async () => {
		const vm = createMockVm();
		await put(
			vm,
			"base.qcow2",
			qcow2Header({ backing: "/etc/hostname", backingFormat: "raw" }),
		);
		await put(
			vm,
			"overlay.qcow2",
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "qcow2" }),
		);
		await expect(
			assertVolumeSelfContained(vm, "neo-vms", "overlay.qcow2"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a volume that is not there has nothing to follow", async () => {
		await assertVolumeSelfContained(createMockVm(), "neo-vms", "nothing.qcow2");
	});

	test("a backing file that is not a volume, and a loop, are refused", async () => {
		const vm = createMockVm();
		await put(
			vm,
			"gone.qcow2",
			qcow2Header({ backing: `${POOL}/missing.qcow2`, backingFormat: "qcow2" }),
		);
		await put(
			vm,
			"loop.qcow2",
			qcow2Header({ backing: `${POOL}/loop.qcow2`, backingFormat: "qcow2" }),
		);
		for (const name of ["gone.qcow2", "loop.qcow2"])
			await expect(
				assertVolumeSelfContained(vm, "neo-vms", name),
			).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("the disks of a definition", () => {
	const xml = (
		file: string,
		type = "qcow2",
	) => `<domain type='kvm'><name>a</name><devices>
<disk type='file' device='disk'><driver name='qemu' type='${type}'/><source file='${file}'/><target dev='vda' bus='virtio'/></disk>
<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='/var/lib/libvirt/images/neo-iso/x.iso'/><target dev='sda' bus='sata'/></disk>
</devices></domain>`;

	test("only the hard disks in the machines' pool are looked at", () => {
		expect(hardDiskVolumes(xml(`${POOL}/a.qcow2`))).toEqual(["a.qcow2"]);
		expect(hardDiskVolumes(xml("/etc/shadow"))).toEqual([]);
	});

	test("a definition whose disk header names another file is refused", async () => {
		const vm = createMockVm();
		await put(
			vm,
			"a.qcow2",
			qcow2Header({ backing: "/etc/hostname", backingFormat: "raw" }),
		);
		await expect(
			assertDefinitionDisksSelfContained(vm, xml(`${POOL}/a.qcow2`)),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});
