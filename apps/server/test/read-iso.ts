/** Reads a small CD image back: what `images/iso9660.ts` wrote, taken apart by the rules of the format and not by its code. */
export function readIso(image: Buffer): {
	labels: string[];
	/** By the Joliet names, as Linux shows them. */
	files: Record<string, string>;
	shortNames: Record<string, string>;
} {
	const sector = (at: number) => image.subarray(at * 2048, (at + 1) * 2048);
	const labels: string[] = [];
	const lists: Record<string, string>[] = [];
	for (let at = 16; ; at++) {
		const d = sector(at);
		if (d.toString("latin1", 1, 6) !== "CD001")
			throw new Error(`no descriptor in sector ${at}`);
		if (d[0] === 255) break;
		const joliet = d[0] === 2;
		if (joliet && d.toString("latin1", 88, 91) !== "%/E")
			throw new Error("not Joliet");
		const text = (from: Buffer) =>
			(joliet
				? Buffer.from(from).swap16().toString("utf16le")
				: from.toString("latin1")
			).trimEnd();
		labels.push(text(d.subarray(40, 72)).replaceAll("\0", "").trimEnd());
		const root = d.subarray(156, 190);
		const folder = image.subarray(
			root.readUInt32LE(2) * 2048,
			root.readUInt32LE(2) * 2048 + root.readUInt32LE(10),
		);
		if (root.readUInt32LE(2) !== root.readUInt32BE(6))
			throw new Error("the two byte orders differ");
		// the path tables point at the same folder
		if (
			sector(d.readUInt32LE(140)).readUInt32LE(2) !== root.readUInt32LE(2) ||
			sector(d.readUInt32BE(148)).readUInt32BE(2) !== root.readUInt32LE(2)
		)
			throw new Error("the path table points elsewhere");
		const list: Record<string, string> = {};
		for (let e = 0; folder[e]; e += folder[e] as number) {
			const length = folder[e + 32] as number;
			const name = folder.subarray(e + 33, e + 33 + length);
			if (length === 1 && (name[0] as number) < 2) continue;
			const start = folder.readUInt32LE(e + 2) * 2048;
			list[text(name)] = image.toString(
				"utf8",
				start,
				start + folder.readUInt32LE(e + 10),
			);
		}
		lists.push(list);
	}
	return {
		labels,
		shortNames: lists[0] ?? {},
		files: lists[1] ?? {},
	};
}
