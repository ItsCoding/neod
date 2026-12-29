// Writes a small CD image (ISO 9660 with Joliet names) with a few files in its top folder: the CD a machine reads its first set-up from.
// No program and no package makes it, so nothing is started and no file with a password's hash lies around for one.
//
// Both descriptors carry the volume label, and every system reads one of them: Linux and Windows the Joliet names as they are, everything
// else the short ones (`USER_DATA.;1`). ECMA-119 and the Joliet specification say what is where.

const SECTOR = 2048;
const FIRST = 16;

export interface IsoFile {
	/** Up to 64 characters: letters, digits, `.`, `_` and `-`. */
	name: string;
	content: Buffer;
}

const both16 = (out: Buffer, at: number, value: number) => {
	out.writeUInt16LE(value, at);
	out.writeUInt16BE(value, at + 2);
};
const both32 = (out: Buffer, at: number, value: number) => {
	out.writeUInt32LE(value, at);
	out.writeUInt32BE(value, at + 4);
};
const ucs2 = (text: string): Buffer => Buffer.from(text, "utf16le").swap16();
const sectors = (bytes: number): number => Math.ceil(bytes / SECTOR);

/** A folder entry. The dates stay empty: the image of the same files is always the same. */
function entry(
	name: Buffer,
	at: number,
	bytes: number,
	folder: boolean,
): Buffer {
	const length = 33 + name.length + (name.length % 2 === 0 ? 1 : 0);
	const out = Buffer.alloc(length);
	out[0] = length;
	both32(out, 2, at);
	both32(out, 10, bytes);
	// 1 January 1970
	out[18] = 70;
	out[19] = 1;
	out[20] = 1;
	out[25] = folder ? 2 : 0;
	both16(out, 28, 1);
	out[32] = name.length;
	name.copy(out, 33);
	return out;
}

function folder(
	at: number,
	files: { name: Buffer; at: number; bytes: number }[],
) {
	const self = Buffer.from([0]);
	const parent = Buffer.from([1]);
	const out = Buffer.concat([
		entry(self, at, SECTOR, true),
		entry(parent, at, SECTOR, true),
		...[...files]
			.sort((a, b) => Buffer.compare(a.name, b.name))
			.map((f) => entry(f.name, f.at, f.bytes, false)),
	]);
	if (out.length > SECTOR) throw new Error("too many files for one folder");
	return out;
}

function descriptor(o: {
	joliet: boolean;
	label: string;
	total: number;
	pathsLittle: number;
	pathsBig: number;
	folderAt: number;
}): Buffer {
	const out = Buffer.alloc(SECTOR);
	const text = (at: number, length: number, value: string) => {
		const bytes = o.joliet ? ucs2(value) : Buffer.from(value, "latin1");
		// a field of an odd length ends with a zero in UCS-2
		for (let i = 0; i < length; i++)
			out[at + i] =
				bytes[i] ??
				(o.joliet ? (i % 2 === 0 || i === length - 1 ? 0 : 0x20) : 0x20);
	};
	out[0] = o.joliet ? 2 : 1;
	out.write("CD001", 1, "latin1");
	out[6] = 1;
	text(8, 32, "");
	text(40, 32, o.label);
	both32(out, 80, o.total);
	if (o.joliet) out.write("%/E", 88, "latin1");
	both16(out, 120, 1);
	both16(out, 124, 1);
	both16(out, 128, SECTOR);
	both32(out, 132, 10);
	out.writeUInt32LE(o.pathsLittle, 140);
	out.writeUInt32BE(o.pathsBig, 148);
	entry(Buffer.from([0]), o.folderAt, SECTOR, true).copy(out, 156);
	for (const [at, length] of [
		[190, 128],
		[318, 128],
		[446, 128],
		[574, 128],
		[702, 37],
		[739, 37],
		[776, 37],
	] as const)
		text(at, length, "");
	// four dates that say nothing
	for (const at of [813, 830, 847, 864])
		out.write("0".repeat(16), at, "latin1");
	out[881] = 1;
	return out;
}

/** The only folder, as the two path tables list it. */
function pathTable(folderAt: number, big: boolean): Buffer {
	const out = Buffer.alloc(10);
	out[0] = 1;
	if (big) {
		out.writeUInt32BE(folderAt, 2);
		out.writeUInt16BE(1, 6);
	} else {
		out.writeUInt32LE(folderAt, 2);
		out.writeUInt16LE(1, 6);
	}
	return out;
}

/** The short name every system can read: capitals, digits and `_`. */
const shortName = (name: string): string => {
	const [stem = "", ...rest] = name.toUpperCase().split(".");
	const clean = (text: string) => text.replace(/[^A-Z0-9]/g, "_");
	return `${clean(stem)}.${clean(rest.join("_"))};1`;
};

export function isoImage(label: string, files: IsoFile[]): Buffer {
	if (!/^[A-Za-z0-9_-]{1,16}$/.test(label)) throw new Error("bad volume label");
	for (const { name } of files)
		if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error("bad file name");
	// descriptors 16-18, path tables 19-22, the two folders, then the files
	const [little, big, jolietLittle, jolietBig, root, jolietRoot] = [
		19, 20, 21, 22, 23, 24,
	] as const;
	let next = jolietRoot + 1;
	const placed = files.map((file) => {
		const at = next;
		next += Math.max(1, sectors(file.content.length));
		return { ...file, at };
	});
	const out = Buffer.alloc(next * SECTOR);
	const put = (at: number, bytes: Buffer) => bytes.copy(out, at * SECTOR);
	put(
		FIRST,
		descriptor({
			joliet: false,
			label,
			total: next,
			pathsLittle: little,
			pathsBig: big,
			folderAt: root,
		}),
	);
	put(
		FIRST + 1,
		descriptor({
			joliet: true,
			label,
			total: next,
			pathsLittle: jolietLittle,
			pathsBig: jolietBig,
			folderAt: jolietRoot,
		}),
	);
	put(FIRST + 2, Buffer.from("\xffCD001\x01", "latin1"));
	put(little, pathTable(root, false));
	put(big, pathTable(root, true));
	put(jolietLittle, pathTable(jolietRoot, false));
	put(jolietBig, pathTable(jolietRoot, true));
	const listed = (nameOf: (name: string) => Buffer) =>
		placed.map((f) => ({
			name: nameOf(f.name),
			at: f.at,
			bytes: f.content.length,
		}));
	put(
		root,
		folder(
			root,
			listed((n) => Buffer.from(shortName(n), "latin1")),
		),
	);
	put(jolietRoot, folder(jolietRoot, listed(ucs2)));
	for (const file of placed) put(file.at, file.content);
	return out;
}
