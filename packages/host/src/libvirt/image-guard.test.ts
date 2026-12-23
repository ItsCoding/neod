import { Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createMockVm } from "../mock/vm.js";
import type { VmDriver } from "../ports.js";
import {
	assertDefinitionDisksSelfContained,
	assertVolumeSelfContained,
	chainOf,
	hardDiskVolumes,
	headOf,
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

	// m-a: libvirt reads the extension list on its own, so a list this walk cannot end is not "nothing more"
	test("a list of header extensions without an end marker, however long, is refused", () => {
		const many = qcow2Header({ length: 65536 });
		let at = 112;
		// 1200 empty extensions of an unknown type, then the data file one
		for (let i = 0; i < 1200; i++) {
			many.writeUInt32BE(0x12345678, at);
			many.writeUInt32BE(0, at + 4);
			at += 8;
		}
		const name = Buffer.from("/etc/shadow");
		many.writeUInt32BE(0x44415441, at);
		many.writeUInt32BE(name.length, at + 4);
		name.copy(many, at + 8);
		expect(() => readQcow2Head(many)).toThrow(/another file/);
		// the same many empty ones, ended properly, are fine; with no end inside the bytes read they are refused
		const ended = qcow2Header({ length: 65536 });
		at = 112;
		for (let i = 0; i < 1200; i++) {
			ended.writeUInt32BE(0x12345678, at);
			at += 8;
		}
		expect(readQcow2Head(ended)).toMatchObject({ qcow2: true, backing: null });
		const unended = Buffer.from(ended.subarray(0, 65536));
		for (let i = 0; at + 8 <= unended.length; i++, at += 8)
			unended.writeUInt32BE(0x12345678, at);
		expect(() => readQcow2Head(unended)).toThrow(/do not end/);
	});

	test("a header cut off in the middle of its extensions is refused", () => {
		const head = qcow2Header({ backingFormat: "raw" });
		expect(() => readQcow2Head(head.subarray(0, 116))).toThrow(
			/cut short|do not end/,
		);
		expect(() => readQcow2Head(head.subarray(0, 112))).toThrow(/do not end/);
	});
});

describe("assertVolumeSelfContained", () => {
	test("a plain image, a fresh one and a raw one pass", async () => {
		const vm = createMockVm();
		await put(vm, "plain.qcow2", qcow2Header({}));
		await vm.createVolume("neo-vms", "raw.img", 1 << 20, "raw");
		await vm.createVolume("neo-vms", "fresh.qcow2", 1 << 20, "qcow2");
		for (const name of ["plain.qcow2", "fresh.qcow2"])
			expect(
				await assertVolumeSelfContained(vm, "neo-vms", name, "qcow2"),
			).toEqual([name]);
		expect(
			await assertVolumeSelfContained(vm, "neo-vms", "raw.img", "raw"),
		).toEqual([]);
	});

	// I-1: the image library holds raw images; a qcow2 there could chain to a machine's disk in the machines' pool
	test("nothing outside the machines' pool is opened as qcow2, however clean; raw there is not looked at", async () => {
		const vm = createMockVm();
		await put(vm, "x.iso", qcow2Header({}), "neo-iso");
		await put(
			vm,
			"chain.iso",
			qcow2Header({ backing: `${POOL}/g.raw`, backingFormat: "qcow2" }),
			"neo-iso",
		);
		for (const name of ["x.iso", "chain.iso"]) {
			await expect(
				assertVolumeSelfContained(vm, "neo-iso", name, "qcow2"),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(
				await assertVolumeSelfContained(vm, "neo-iso", name, "raw"),
			).toEqual([]);
		}
	});

	// C-1: libvirt and QEMU are told "qcow2" for such a volume; what they find there must be one. Any other image format a guest or
	// box 1 wrote (QED, VMDK, the old qcow and COW: all name other files) is refused, and so are zeros.
	const OTHER_HEADS: Record<string, Buffer> = {
		qed: Buffer.concat([Buffer.from("QED\0", "latin1"), Buffer.alloc(124)]),
		vmdk: Buffer.concat([Buffer.from("KDMV", "latin1"), Buffer.alloc(124)]),
		"vmdk descriptor": Buffer.from(
			'# Disk DescriptorFile\nversion=1\ncreateType="monolithicFlat"\nRW 2048 FLAT "/etc/hostname" 0\n',
		),
		cow: Buffer.concat([
			Buffer.from("OOOM\0\0\0\x02/etc/hostname", "latin1"),
			Buffer.alloc(1100),
		]),
		"qcow version 1": (() => {
			const head = qcow2Header({});
			head.writeUInt32BE(1, 4);
			return head;
		})(),
		zeros: Buffer.alloc(4096),
	};
	test.each(Object.keys(OTHER_HEADS))(
		"a volume said to be qcow2 that holds a %s head is refused; said to be raw it is not looked at",
		async (what) => {
			const vm = createMockVm();
			await put(vm, "other.img", OTHER_HEADS[what] as Buffer);
			await expect(
				assertVolumeSelfContained(vm, "neo-vms", "other.img", "qcow2"),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(
				await assertVolumeSelfContained(vm, "neo-vms", "other.img", "raw"),
			).toEqual([]);
		},
	);

	test("a base that its overlay says is qcow2 must be one", async () => {
		const vm = createMockVm();
		await put(vm, "base.img", OTHER_HEADS.qed as Buffer);
		await put(
			vm,
			"overlay.qcow2",
			qcow2Header({ backing: `${POOL}/base.img`, backingFormat: "qcow2" }),
		);
		await expect(
			assertVolumeSelfContained(vm, "neo-vms", "overlay.qcow2", "qcow2"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	// a guest writes its raw disk: a volume that a machine has as a raw disk can never be read as a qcow2 header
	test("a qcow2 link that is a raw disk of a machine is refused, as the volume itself and as a base; a raw base may be one", async () => {
		const vm = createMockVm();
		await put(vm, "base.qcow2", qcow2Header({}));
		await put(
			vm,
			"overlay.qcow2",
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "qcow2" }),
		);
		await put(
			vm,
			"onraw.qcow2",
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "raw" }),
		);
		for (const [name, raw] of [
			["base.qcow2", "base.qcow2"],
			["overlay.qcow2", "base.qcow2"],
			["overlay.qcow2", "overlay.qcow2"],
		] as const)
			await expect(
				assertVolumeSelfContained(vm, "neo-vms", name, "qcow2", {
					rawDisks: new Set([raw]),
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(
			await assertVolumeSelfContained(vm, "neo-vms", "onraw.qcow2", "qcow2", {
				rawDisks: new Set(["base.qcow2"]),
			}),
		).toEqual(["onraw.qcow2"]);
	});

	test("every link is entered before its bytes are read, in the order of the chain", async () => {
		const read: string[] = [];
		const entered: string[] = [];
		const base = createMockVm();
		await put(base, "base.qcow2", qcow2Header({}));
		await put(
			base,
			"overlay.qcow2",
			qcow2Header({ backing: "base.qcow2", backingFormat: "qcow2" }),
		);
		const vm: Pick<VmDriver, "readVolume"> = {
			readVolume: async (pool, name, opts) => {
				read.push(name);
				expect(entered).toContain(name);
				return await base.readVolume(pool, name, opts);
			},
		};
		expect(
			await assertVolumeSelfContained(vm, "neo-vms", "overlay.qcow2", "qcow2", {
				enter: async (link) => {
					entered.push(link.name);
				},
			}),
		).toEqual(["overlay.qcow2", "base.qcow2"]);
		expect(entered).toEqual(["overlay.qcow2", "base.qcow2"]);
		expect(read).toEqual(["overlay.qcow2", "base.qcow2"]);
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
			assertVolumeSelfContained(vm, "neo-vms", "evil.qcow2", "qcow2"),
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
				assertVolumeSelfContained(vm, "neo-vms", name, "qcow2"),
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
		await assertVolumeSelfContained(vm, "neo-vms", "overlay.qcow2", "qcow2");
		await assertVolumeSelfContained(vm, "neo-vms", "overlay2.qcow2", "qcow2");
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
			assertVolumeSelfContained(vm, "neo-vms", "overlay.qcow2", "qcow2"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a volume that is not there has nothing to follow", async () => {
		await assertVolumeSelfContained(
			createMockVm(),
			"neo-vms",
			"nothing.qcow2",
			"qcow2",
		);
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
				assertVolumeSelfContained(vm, "neo-vms", name, "qcow2"),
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
		expect(hardDiskVolumes(xml(`${POOL}/a.qcow2`))).toEqual([
			{ volume: "a.qcow2", format: "qcow2" },
		]);
		expect(hardDiskVolumes(xml(`${POOL}/a.img`, "raw"))).toEqual([
			{ volume: "a.img", format: "raw" },
		]);
		expect(hardDiskVolumes(xml("/etc/shadow"))).toEqual([]);
	});

	// m-d: how a disk is opened is what the definition says; a guest can write whatever it likes into a disk that is raw
	test("a raw disk is opened as raw: what its content looks like is not looked at, a qcow2 one is", async () => {
		const vm = createMockVm();
		const looksLikeQcow2 = qcow2Header({
			backing: "/etc/hostname",
			backingFormat: "raw",
		});
		await put(vm, "guest.img", looksLikeQcow2);
		await assertDefinitionDisksSelfContained(
			vm,
			hardDiskVolumes(xml(`${POOL}/guest.img`, "raw")),
		);
		await assertVolumeSelfContained(vm, "neo-vms", "guest.img", "raw");
		await expect(
			assertDefinitionDisksSelfContained(
				vm,
				hardDiskVolumes(xml(`${POOL}/guest.img`)),
			),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a base that the overlay says is raw is not looked into either", async () => {
		const vm = createMockVm();
		await put(
			vm,
			"base.img",
			qcow2Header({ backing: "/etc/hostname", backingFormat: "raw" }),
		);
		await put(
			vm,
			"overlay.qcow2",
			qcow2Header({ backing: `${POOL}/base.img`, backingFormat: "raw" }),
		);
		await assertVolumeSelfContained(vm, "neo-vms", "overlay.qcow2", "qcow2");
		// but it has to be a volume of the pool
		await put(
			vm,
			"lost.qcow2",
			qcow2Header({ backing: `${POOL}/gone.img`, backingFormat: "raw" }),
		);
		await expect(
			assertVolumeSelfContained(vm, "neo-vms", "lost.qcow2", "qcow2"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a definition whose disk header names another file is refused", async () => {
		const vm = createMockVm();
		await put(
			vm,
			"a.qcow2",
			qcow2Header({ backing: "/etc/hostname", backingFormat: "raw" }),
		);
		await expect(
			assertDefinitionDisksSelfContained(
				vm,
				hardDiskVolumes(xml(`${POOL}/a.qcow2`)),
			),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a disk of another format is refused (the audit allows none), and the qcow2 links of the definition are returned", async () => {
		const vm = createMockVm();
		await put(vm, "base.qcow2", qcow2Header({}));
		await put(
			vm,
			"a.qcow2",
			qcow2Header({ backing: "base.qcow2", backingFormat: "qcow2" }),
		);
		await expect(
			assertDefinitionDisksSelfContained(vm, [
				{ volume: "a.qcow2", format: null },
			]),
		).rejects.toMatchObject({ code: "INVALID" });
		expect([
			...(await assertDefinitionDisksSelfContained(vm, [
				{ volume: "a.qcow2", format: "qcow2" },
				{ volume: "data.img", format: "raw" },
			])),
		]).toEqual(["a.qcow2", "base.qcow2"]);
	});
});

describe("chainOf", () => {
	test("a raw disk is itself only, whatever it holds; a qcow2 disk is its chain, each link marked as it is opened", async () => {
		const vm = createMockVm();
		await put(vm, "base.img", Buffer.alloc(64));
		await put(
			vm,
			"overlay.qcow2",
			qcow2Header({ backing: "base.img", backingFormat: "raw" }),
		);
		await put(
			vm,
			"guest.img",
			qcow2Header({ backing: "overlay.qcow2", backingFormat: "qcow2" }),
		);
		expect(await chainOf(vm, "guest.img", "raw")).toEqual([
			{ pool: "neo-vms", name: "guest.img", qcow2: false },
		]);
		expect(await chainOf(vm, "overlay.qcow2", "qcow2")).toEqual([
			{ pool: "neo-vms", name: "overlay.qcow2", qcow2: true },
			{ pool: "neo-vms", name: "base.img", qcow2: false },
		]);
	});
});

describe("headOf", () => {
	const reading = (bytes: number, chunks: Buffer[], end: Error | null) =>
		({
			readVolume: async () => ({
				bytes,
				stream: Readable.from(
					(async function* () {
						for (const c of chunks) yield c;
						if (end) throw end;
					})(),
				),
			}),
		}) as unknown as Pick<VmDriver, "readVolume">;
	const count = () =>
		new NeoError(
			"INTERNAL",
			"libvirt gave another number of bytes than the volume has",
		);

	test("a small file a running guest made longer while it was read still gives its head (m-K)", async () => {
		const head = qcow2Header({});
		const grown = Buffer.concat([head, Buffer.alloc(100)]);
		expect(
			await headOf(reading(head.length, [grown], count()), "neo-vms", "a"),
		).toEqual(grown);
	});

	test("a file that came short, or another error, is still an error", async () => {
		const head = qcow2Header({});
		await expect(
			headOf(
				reading(head.length, [head.subarray(0, 10)], count()),
				"neo-vms",
				"a",
			),
		).rejects.toMatchObject({ code: "INTERNAL" });
		await expect(
			headOf(
				reading(head.length, [head], new NeoError("UNAVAILABLE", "busy")),
				"neo-vms",
				"a",
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
