import { describe, expect, test } from "vitest";
import { qcow2HeaderProblem } from "./qcow2-header.js";

const GIB = 2 ** 30;
const LIMIT = { maxVirtualBytes: 1024 * GIB };

interface Fields {
	magic?: number;
	version?: number;
	backingOffset?: bigint;
	backingSize?: number;
	clusterBits?: number;
	size?: bigint;
	crypt?: number;
	incompatible?: bigint;
	headerLength?: number;
	/** Extensions after the header: `[type, data]`; the end marker is added unless `noEnd`. */
	extensions?: [number, Buffer][];
	noEnd?: boolean;
	/** Cut the result to this many bytes. */
	cut?: number;
}

/** A header as `qemu-img create` lays it out, with the fields a test wants to change. */
function header(f: Fields = {}): Buffer {
	const version = f.version ?? 3;
	const headerLength = version === 3 ? (f.headerLength ?? 112) : 72;
	const out = Buffer.alloc(65_536);
	out.writeUInt32BE(f.magic ?? 0x514649fb, 0);
	out.writeUInt32BE(version, 4);
	out.writeBigUInt64BE(f.backingOffset ?? 0n, 8);
	out.writeUInt32BE(f.backingSize ?? 0, 16);
	out.writeUInt32BE(f.clusterBits ?? 16, 20);
	out.writeBigUInt64BE(f.size ?? 64n * 2n ** 20n, 24);
	out.writeUInt32BE(f.crypt ?? 0, 32);
	if (version === 3) {
		out.writeBigUInt64BE(f.incompatible ?? 0n, 72);
		out.writeUInt32BE(4, 96);
		out.writeUInt32BE(headerLength, 100);
	}
	let at = headerLength;
	const extensions = f.extensions ?? [
		// the feature name table and the bitmaps extension of a typical image
		[0x6803f857, Buffer.alloc(48, 0x61)],
		[0x23852875, Buffer.alloc(24)],
	];
	for (const [type, data] of extensions) {
		out.writeUInt32BE(type, at);
		out.writeUInt32BE(data.length, at + 4);
		data.copy(out, at + 8);
		at += 8 + Math.ceil(data.length / 8) * 8;
	}
	if (!f.noEnd) at += 8;
	return out.subarray(0, f.cut ?? Math.max(at, 104));
}

// the first 512 bytes of `qemu-img create -f qcow2 x 64M` (qemu 10, cluster size 65536), as `od -An -tx1` printed them
const QEMU_IMG_HEAD = Buffer.from(
	[
		"51 46 49 fb 00 00 00 03 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 10 00 00 00 00 04 00 00 00",
		"00 00 00 00 00 00 00 01 00 00 00 00 00 03 00 00 00 00 00 00 00 01 00 00 00 00 00 01 00 00 00 00",
		"00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00",
		"00 00 00 04 00 00 00 70 00 00 00 00 00 00 00 00 68 03 f8 57 00 00 01 80 00 00 64 69 72 74 79 20",
		"62 69 74 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00",
		"00 00 00 00 00 00 00 00 00 01 63 6f 72 72 75 70 74 20 62 69 74 00 00 00 00 00 00 00 00 00 00 00",
		"00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 02 65 78 74 65 72 6e",
		"61 6c 20 64 61 74 61 20 66 69 6c 65 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00",
		"00 00 00 00 00 00 00 00 00 03 63 6f 6d 70 72 65 73 73 69 6f 6e 20 74 79 70 65 00 00 00 00 00 00",
		"00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 04 65 78 74 65 6e 64",
		"65 64 20 4c 32 20 65 6e 74 72 69 65 73 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00",
		"00 00 00 00 00 00 00 00 01 00 6c 61 7a 79 20 72 65 66 63 6f 75 6e 74 73 00 00 00 00 00 00 00 00",
		"00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 02 00 62 69 74 6d 61 70",
		"73 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00",
		"00 00 00 00 00 00 00 00 02 01 72 61 77 20 65 78 74 65 72 6e 61 6c 20 64 61 74 61 00 00 00 00 00",
		"00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00",
	]
		.join(" ")
		.replace(/\s+/g, ""),
	"hex",
);

describe("qcow2HeaderProblem: what is accepted", () => {
	test("a plain version 3 image with the usual extensions", () => {
		expect(qcow2HeaderProblem(header(), LIMIT)).toBeNull();
	});

	test("a plain version 2 image", () => {
		expect(qcow2HeaderProblem(header({ version: 2 }), LIMIT)).toBeNull();
	});

	test("an image with no extension at all", () => {
		expect(qcow2HeaderProblem(header({ extensions: [] }), LIMIT)).toBeNull();
	});

	test("lazy refcounts and compression type 1 (zstd) bits are fine", () => {
		expect(
			qcow2HeaderProblem(header({ incompatible: (1n << 3n) | 1n }), LIMIT),
		).toBeNull();
	});

	test("the size may be exactly the limit", () => {
		expect(
			qcow2HeaderProblem(header({ size: BigInt(GIB) }), {
				maxVirtualBytes: GIB,
			}),
		).toBeNull();
	});

	test("the real first bytes of `qemu-img create -f qcow2 x 64M`", () => {
		expect(QEMU_IMG_HEAD.length).toBe(512);
		// a header shorter than the first cluster, cut where the capture ends: the extensions area is complete in 512 bytes
		const padded = Buffer.concat([
			QEMU_IMG_HEAD,
			Buffer.alloc(Math.max(0, 512 - QEMU_IMG_HEAD.length)),
		]);
		expect(qcow2HeaderProblem(padded, LIMIT)).toBeNull();
	});
});

describe("qcow2HeaderProblem: what is refused", () => {
	const refused: [string, Fields, string][] = [
		[
			"a backing file offset",
			{ backingOffset: 512n, backingSize: 4 },
			"it needs a backing file",
		],
		[
			"a backing file name size alone",
			{ backingSize: 4 },
			"it needs a backing file",
		],
		[
			"the external data file bit",
			{ incompatible: 1n << 2n },
			"it keeps its data in another file",
		],
		[
			"an external data file name extension",
			{ extensions: [[0x44415441, Buffer.from("/etc/passwd")]] },
			"it keeps its data in another file",
		],
		[
			"a backing file format extension",
			{ extensions: [[0xe2792aca, Buffer.from("qcow2")]] },
			"it needs a backing file",
		],
		["a crypt method", { crypt: 1 }, "it is encrypted"],
		[
			"a full disk encryption extension",
			{ extensions: [[0x0537be77, Buffer.alloc(16)]] },
			"it is encrypted",
		],
		["a size of 0", { size: 0n }, "it has no usable size"],
		[
			"a size over the limit",
			{ size: BigInt(2048 * GIB) },
			"it claims a size that is larger than allowed",
		],
		[
			"a size beyond 2^63",
			{ size: 2n ** 63n + 5n },
			"it claims a size that is larger than allowed",
		],
		[
			"a cluster size of 2^30",
			{ clusterBits: 30 },
			"it is not a readable qcow2 image",
		],
		[
			"a cluster size of 2^8",
			{ clusterBits: 8 },
			"it is not a readable qcow2 image",
		],
		[
			"the wrong magic",
			{ magic: 0x514649fa },
			"it is not a readable qcow2 image",
		],
		["version 1", { version: 1 }, "it is not a readable qcow2 image"],
		["version 4", { version: 4 }, "it is not a readable qcow2 image"],
		[
			"an unknown incompatible feature bit",
			{ incompatible: 1n << 5n },
			"it is not a readable qcow2 image",
		],
		[
			"a header length that is not a multiple of 8",
			{ headerLength: 108 },
			"it is not a readable qcow2 image",
		],
		[
			"a header length below 104",
			{ headerLength: 96 },
			"it is not a readable qcow2 image",
		],
		[
			"an extension that runs past the first cluster",
			{ extensions: [[0x6803f857, Buffer.alloc(70_000)]] },
			"it is not a readable qcow2 image",
		],
		[
			"extensions without an end",
			{ extensions: [[0x6803f857, Buffer.alloc(64)]], noEnd: true, cut: 130 },
			"it is not a readable qcow2 image",
		],
	];
	test.each(refused)("%s", (_label, fields, message) => {
		expect(qcow2HeaderProblem(header(fields), LIMIT)).toBe(message);
	});

	test("truncated input: 20 bytes, 71 bytes, a version 3 header cut inside its fixed part", () => {
		const full = header();
		for (const length of [0, 4, 20, 71, 100])
			expect(
				qcow2HeaderProblem(full.subarray(0, length), LIMIT),
				`${length}`,
			).toBe("it is not a readable qcow2 image");
	});

	test("an extension that runs past the end of what was given", () => {
		const full = header({ extensions: [[0x6803f857, Buffer.alloc(256)]] });
		expect(qcow2HeaderProblem(full.subarray(0, 200), LIMIT)).toBe(
			"it is not a readable qcow2 image",
		);
	});

	test("an extension length that would overflow a 32 bit sum", () => {
		const head = header({ extensions: [] });
		head.writeUInt32BE(0x6803f857, 112);
		head.writeUInt32BE(0xffffffff, 116);
		expect(qcow2HeaderProblem(head, LIMIT)).toBe(
			"it is not a readable qcow2 image",
		);
	});
});
