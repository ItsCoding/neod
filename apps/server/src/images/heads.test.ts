import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { qcow2, vhd, vhdx, vmdk } from "../../test/made-images.js";
import {
	formatFromName,
	MAX_HEAD_BYTES,
	qemuFormat,
	readImageHead,
} from "./heads.js";

const MIB = 2 ** 20;
const GIB = 2 ** 30;
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-heads-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const read = (content: Buffer | string, name: string) => {
	const file = join(dir, "staged");
	writeFileSync(file, content);
	return readImageHead(file, name);
};
const refused = (why: RegExp) => ({
	code: "INVALID",
	message: expect.stringMatching(why),
});

describe("which format a file has", () => {
	test.each([
		["debian.qcow2", "qcow2"],
		["a.raw", "raw"],
		["a.vmdk", "vmdk"],
		["a.vhd", "vhd"],
		["a.VHDX", "vhdx"],
		["haos_ova-14.0.qcow2.xz", "qcow2"],
		// raw or QCOW2: only the content can say it
		["a.img", null],
		["disk.img.xz", null],
		["mystery.xz", null],
		["noext", null],
		["a.iso", null],
	])("the name %s says %s", (name, format) => {
		expect(formatFromName(name)).toBe(format);
	});

	test("qemu-img knows a VHD as vpc", () => {
		expect(qemuFormat("vhd")).toBe("vpc");
		expect(qemuFormat("qcow2")).toBe("qcow2");
	});

	test.each([
		["a.qcow2", qcow2(), "qcow2", 64 * MIB],
		["a.QCOW2", qcow2({ version: 2 }), "qcow2", 64 * MIB],
		["noble-server-cloudimg-amd64.img", qcow2(), "qcow2", 64 * MIB],
		["a.img", Buffer.alloc(3 * MIB), "raw", 3 * MIB],
		["a.raw", Buffer.alloc(3 * MIB), "raw", 3 * MIB],
		["noext", qcow2(), "qcow2", 64 * MIB],
		["noext", Buffer.alloc(MIB), "raw", MIB],
		["a.vmdk", vmdk(), "vmdk", 8 * MIB],
		["a.img", vmdk(), "vmdk", 8 * MIB],
		[
			"a.vmdk",
			vmdk({ createType: "streamOptimized", footer: {}, version: 3 }),
			"vmdk",
			8 * MIB,
		],
		[
			"virtualbox.vmdk",
			vmdk({
				createType: "streamOptimized",
				footer: {},
				version: 3,
				extents: ['RDONLY 16384 SPARSE "virtualbox.vmdk"'],
			}),
			"vmdk",
			8 * MIB,
		],
		["a.vhdx", vhdx(), "vhdx", 64 * MIB],
		// QEMU does not look at a header whose checksum is wrong either
		[
			"a.vhdx",
			vhdx({ log: true, badHeaders: [false, true] }),
			"vhdx",
			64 * MIB,
		],
		["a.vhd", vhd(), "vhd", 8 * MIB],
		["a.vhd", vhd({ type: 2 }), "vhd", 8 * MIB],
	])("%s", async (name, content, format, virtualBytes) => {
		await expect(read(content, name)).resolves.toEqual({
			format,
			virtualBytes,
		});
	});

	test("what lies inside an .xz is judged by the name before that", async () => {
		await expect(read(qcow2(), "haos.qcow2.xz")).resolves.toMatchObject({
			format: "qcow2",
		});
	});

	test.each([
		["a.raw", qcow2(), /says raw, the content is QCOW2/],
		["a.raw", vmdk(), /says raw, the content is VMDK/],
		["a.raw", vhdx(), /says raw, the content is VHDX/],
		["a.raw", vhd(), /says raw, the content is VHD/],
		["a.qcow2", Buffer.alloc(MIB), /says QCOW2, the content is something else/],
		["a.qcow2", vmdk(), /says QCOW2, the content is VMDK/],
		["a.vmdk", qcow2(), /says VMDK, the content is QCOW2/],
		["a.vhdx", Buffer.alloc(MIB), /says VHDX, the content is something else/],
		["a.vhd", Buffer.alloc(MIB), /says VHD, the content is something else/],
	])("%s with another content is refused", async (name, content, why) => {
		await expect(read(content, name)).rejects.toMatchObject(refused(why));
	});

	test("an empty file is no image", async () => {
		await expect(read("", "a.img")).rejects.toMatchObject(refused(/empty/));
	});
});

describe("an image that names another file, or cannot be trusted, is refused", () => {
	const PASSWD = "/etc/passwd";
	test.each([
		["a backing file", "a.qcow2", qcow2({ backing: PASSWD }), /backing file/],
		[
			"a backing file in version 2",
			"a.img",
			qcow2({ version: 2, backing: PASSWD }),
			/backing file/,
		],
		[
			"the format of a backing file",
			"a.qcow2",
			qcow2({ backingFormat: "raw" }),
			/backing file/,
		],
		[
			"an external data file, by its extension",
			"a.qcow2",
			qcow2({ dataFile: PASSWD }),
			/another file/,
		],
		[
			"an external data file, by the feature bit",
			"a.qcow2",
			qcow2({ dataFileBit: true }),
			/another file/,
		],
		["encryption", "a.qcow2", qcow2({ encryption: 1 }), /encrypted/],
		["an unknown version", "a.qcow2", qcow2({ version: 4 }), /version 4/],
		[
			"a feature nobody knows",
			"a.qcow2",
			qcow2({ feature: 1n << 40n }),
			/feature/,
		],
		["the corrupt mark", "a.qcow2", qcow2({ feature: 2n }), /damaged/],
		[
			"extensions without an end",
			"a.qcow2",
			qcow2({ endless: true }),
			/extension/,
		],
		["a cluster size of 0", "a.qcow2", qcow2({ clusterBits: 0 }), /cluster/],
		[
			"a cluster size of 2^40",
			"a.qcow2",
			qcow2({ clusterBits: 40 }),
			/cluster/,
		],
		[
			"a table outside the file",
			"a.qcow2",
			qcow2({ l1At: 1n << 60n }),
			/outside/,
		],
		["a table of 32 GiB", "a.qcow2", qcow2({ l1Entries: 0xffffffff }), /table/],

		[
			"a flat extent",
			"a.vmdk",
			vmdk({ extents: [`RW 16384 FLAT "${PASSWD}" 0`] }),
			/other files/,
		],
		[
			"two extents",
			"a.vmdk",
			vmdk({
				extents: ['RW 8192 SPARSE "a.vmdk"', `RW 8192 SPARSE "${PASSWD}"`],
			}),
			/other files/,
		],
		["no extent", "a.vmdk", vmdk({ extents: [] }), /other files/],
		[
			"an extent written in lower case with tabs",
			"a.vmdk",
			vmdk({
				extents: [
					'RW 8192 SPARSE "a.vmdk"',
					`\trw\t8192\tflat\t"${PASSWD}"\t0`,
				],
			}),
			/other files/,
		],
		[
			"the layout in several files",
			"a.vmdk",
			vmdk({ createType: "twoGbMaxExtentSparse" }),
			/layout/,
		],
		[
			"the layout twice",
			"a.vmdk",
			vmdk({ extra: ['createType="monolithicFlat"'] }),
			/layout/,
		],
		["a parent", "a.vmdk", vmdk({ parentCid: "12345678" }), /parent/],
		[
			"the name of a parent",
			"a.vmdk",
			vmdk({ extra: [`parentFileNameHint="${PASSWD}"`] }),
			/parent/,
		],
		[
			"the name of a parent where only QEMU looks for it",
			"a.vmdk",
			vmdk({
				descriptorAt: 200,
				patch: { at: 700, text: `parentFileNameHint="${PASSWD}"` },
			}),
			/parent/,
		],
		// QEMU opens the extents a descriptor names when the header says 0
		["a size of 0", "a.vmdk", vmdk({ capacityBytes: 0 }), /size/],
		[
			"a size of 0 in the footer",
			"a.vmdk",
			vmdk({ createType: "streamOptimized", footer: { capacityBytes: 0 } }),
			/size/,
		],
		[
			"a footer that is none",
			"a.vmdk",
			vmdk({ createType: "streamOptimized", footer: { magic: "XXXX" } }),
			/footer/,
		],
		[
			"a descriptor behind the end",
			"a.vmdk",
			vmdk({ descriptorAt: 1n << 62n }),
			/outside/,
		],
		[
			"a descriptor of many GiB",
			"a.vmdk",
			vmdk({ descriptorSectors: 1n << 40n }),
			/description/,
		],
		["no descriptor", "a.vmdk", vmdk({ descriptorAt: 0 }), /description/],
		["an unknown VMDK version", "a.vmdk", vmdk({ version: 9 }), /version 9/],
		[
			"a descriptor that is only text",
			"a.vmdk",
			Buffer.from(
				`# Disk DescriptorFile\ncreateType="monolithicFlat"\nRW 1 FLAT "${PASSWD}" 0\n`,
			),
			/something else/,
		],
		[
			"the old ESX format",
			"a.vmdk",
			Buffer.concat([Buffer.from("COWD"), Buffer.alloc(4096)]),
			/something else/,
		],

		[
			"an extent nobody may open",
			"a.vmdk",
			vmdk({ extents: ['NOACCESS 16384 SPARSE "a.vmdk"'] }),
			/other files/,
		],
		[
			"a footer that is not at a whole sector",
			"a.vmdk",
			Buffer.concat([
				vmdk({ createType: "streamOptimized", footer: {} }),
				Buffer.alloc(7),
			]),
			/cut off/,
		],
		[
			"two VHDX headers with a wrong checksum",
			"a.vhdx",
			vhdx({ badHeaders: [true, true] }),
			/header is broken/,
		],
		["a VHDX parent", "a.vhdx", vhdx({ hasParent: true }), /parent/],
		["a VHDX parent locator", "a.vhdx", vhdx({ parent: PASSWD }), /parent/],
		["an unknown region", "a.vhdx", vhdx({ unknownRegion: true }), /unknown/],
		["an unknown entry", "a.vhdx", vhdx({ unknownItem: true }), /unknown/],
		["two tables that differ", "a.vhdx", vhdx({ differ: true }), /differ/],
		["writes left in the log", "a.vhdx", vhdx({ log: true }), /not closed/],
		[
			"65535 regions",
			"a.vhdx",
			vhdx({ regionCount: 65_535 }),
			/too many entries/,
		],
		[
			"65535 entries",
			"a.vhdx",
			vhdx({ itemCount: 65_535 }),
			/too many entries/,
		],
		[
			"metadata behind the end",
			"a.vhdx",
			vhdx({ metadataAt: 1n << 62n }),
			/outside/,
		],
		[
			"an entry outside the metadata",
			"a.vhdx",
			vhdx({ itemOffset: 0xffffff00 }),
			/outside/,
		],
		["a differencing VHD", "a.vhd", vhd({ type: 4 }), /parent/],
		[
			"a VHD whose start says something else than its end",
			"a.vhd",
			vhd({ startType: 4 }),
			/parent/,
		],
	])("%s", async (_what, name, content, why) => {
		await expect(read(content, name)).rejects.toMatchObject(refused(why));
	});

	test.each([
		["a.qcow2", qcow2({ sizeBytes: 2 ** 50 })],
		["a.qcow2", qcow2({ sizeBytes: 0xffffffffffffffffn })],
		["a.vmdk", vmdk({ capacityBytes: 2 ** 50 })],
		["a.vhdx", vhdx({ sizeBytes: 0xffffffffffffffffn })],
		["a.vhd", vhd({ sizeBytes: 2 ** 50 })],
	])(
		"%s: a size beyond 4096 GiB, or beyond counting",
		async (name, content) => {
			await expect(read(content, name)).rejects.toMatchObject(
				refused(/larger than 4096 GiB/),
			);
		},
	);

	test.each([
		["a.qcow2", qcow2({ sizeBytes: 0 })],
		["a.vhdx", vhdx({ sizeBytes: 0 })],
		["a.vhd", vhd({ sizeBytes: 0 })],
	])("%s: a size of 0", async (name, content) => {
		await expect(read(content, name)).rejects.toMatchObject(refused(/size/));
	});

	test("the sentence is the one of every refused image, without the content of the file", async () => {
		await expect(
			read(qcow2({ backing: "/secret/token" }), "a.qcow2"),
		).rejects.toMatchObject({
			message: "That image cannot be used: it needs a backing file",
		});
	});
});

describe("no head makes neod read much", () => {
	test("a file of 3 TiB is read in a few places only", async () => {
		const file = join(dir, "big");
		writeFileSync(file, "");
		truncateSync(file, 3 * 1024 * GIB);
		const seen = { bytes: 0 };
		await expect(readImageHead(file, "a.img", seen)).resolves.toEqual({
			format: "raw",
			virtualBytes: 3 * 1024 * GIB,
		});
		expect(seen.bytes).toBeLessThan(MAX_HEAD_BYTES);
	});

	/** The same numbers every time: a failure can be looked at again. */
	function* numbers(seed: number): Generator<number> {
		let x = seed;
		for (;;) {
			x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0;
			yield x >>> 8;
		}
	}
	test.each([
		["a.qcow2", qcow2(), 0, 512],
		["a.vmdk", vmdk({ footer: {} }), 0, 1024],
		["a.vhdx", vhdx(), 192 * 1024, 112],
		["a.vhdx", vhdx(), 2 * MIB, 112],
		["a.vhd", vhd(), 0, 512],
	])(
		"%s with numbers of chance in its head at %#: answers or INVALID, always few bytes",
		async (name, good, from, length) => {
			const next = numbers(42);
			const one = () => next.next().value as number;
			for (let round = 0; round < 150; round++) {
				const bad = Buffer.from(good);
				// the magic stays, or nothing further would be read
				for (let i = 0; i < 1 + (one() % 8); i++) {
					const at = from + 8 + (one() % (length - 8));
					bad[at] = [0, 0xff, 0x80, one() & 0xff][one() % 4] as number;
				}
				const file = join(dir, "fuzz");
				writeFileSync(file, bad);
				const seen = { bytes: 0 };
				const answer = await readImageHead(file, name, seen).then(
					(head) => head.virtualBytes,
					(error: { code?: string }) => error.code,
				);
				if (typeof answer === "number") {
					expect(Number.isSafeInteger(answer)).toBe(true);
					expect(answer).toBeGreaterThan(0);
				} else expect(answer).toBe("INVALID");
				expect(seen.bytes).toBeLessThanOrEqual(MAX_HEAD_BYTES);
			}
		},
	);
});
