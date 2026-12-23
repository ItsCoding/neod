/**
 * The first bytes of a qcow2 image as a test needs them (a header, with or without the names of other files). Only the fields the
 * header guard looks at are meaningful; the rest is a valid but empty image of `sizeBytes`.
 */
export function qcow2Header(opts: {
	version?: 2 | 3;
	/** The backing file name as written in the header. */
	backing?: string;
	/** The backing format header extension. */
	backingFormat?: string;
	/** Sets the "external data file" bit and writes a data file name extension. */
	dataFile?: string;
	sizeBytes?: number;
	/** Bytes of the file (zero filled after the header), at least 64 KiB. */
	length?: number;
}): Buffer {
	const version = opts.version ?? 3;
	const head = Buffer.alloc(Math.max(opts.length ?? 65536, 65536));
	head.writeUInt32BE(0x514649fb, 0);
	head.writeUInt32BE(version, 4);
	head.writeUInt32BE(16, 20); // 64 KiB clusters
	head.writeBigUInt64BE(BigInt(opts.sizeBytes ?? 1_048_576), 24);
	let at = version === 3 ? 112 : 72;
	if (version === 3) {
		head.writeBigUInt64BE(opts.dataFile ? 4n : 0n, 72);
		head.writeUInt32BE(4, 96); // refcount order
		head.writeUInt32BE(112, 100); // header length
	}
	const extension = (type: number, text: string) => {
		const data = Buffer.from(text, "latin1");
		head.writeUInt32BE(type, at);
		head.writeUInt32BE(data.length, at + 4);
		data.copy(head, at + 8);
		at += 8 + ((data.length + 7) & ~7);
	};
	if (opts.backingFormat) extension(0xe2792aca, opts.backingFormat);
	if (opts.dataFile) extension(0x44415441, opts.dataFile);
	// the end of the extensions is a zero type, already zero
	if (opts.backing) {
		const name = Buffer.from(opts.backing, "latin1");
		const offset = at + 8;
		head.writeBigUInt64BE(BigInt(offset), 8);
		head.writeUInt32BE(name.length, 16);
		name.copy(head, offset);
	}
	return head;
}
