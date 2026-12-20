// A writer for tiny MaxMind DB files, for the GeoIP tests: a binary search tree over IPv6 (IPv4 sits under ::/96, as in the
// real DB-IP files), 24-bit records and the data section types the DB-IP Country and ASN files use. It builds the test
// databases in the tests themselves, so no file from the internet is checked in. It is not used by the product.

export type MmdbValue =
	string | number | MmdbValue[] | { [key: string]: MmdbValue };

function control(type: number, size: number): Buffer {
	// types 1..7 go in the top three bits; above 7 the type is the next byte minus 7 (extended)
	const ext = type > 7;
	const t = ext ? 0 : type;
	if (size < 29)
		return Buffer.from(ext ? [(t << 5) | size, type - 7] : [(t << 5) | size]);
	if (size < 285)
		return Buffer.from(
			ext ? [(t << 5) | 29, type - 7, size - 29] : [(t << 5) | 29, size - 29],
		);
	const rest = size - 285;
	return Buffer.from(
		ext
			? [(t << 5) | 30, type - 7, rest >> 8, rest & 0xff]
			: [(t << 5) | 30, rest >> 8, rest & 0xff],
	);
}

function uint(type: 5 | 6 | 9, value: number): Buffer {
	const bytes: number[] = [];
	for (let v = value; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
	return Buffer.concat([control(type, bytes.length), Buffer.from(bytes)]);
}

export function encode(value: MmdbValue): Buffer {
	if (typeof value === "string") {
		const s = Buffer.from(value, "utf8");
		return Buffer.concat([control(2, s.length), s]);
	}
	if (typeof value === "number") return uint(value > 0xffff ? 6 : 5, value);
	if (Array.isArray(value))
		return Buffer.concat([control(11, value.length), ...value.map(encode)]);
	const entries = Object.entries(value);
	return Buffer.concat([
		control(7, entries.length),
		...entries.flatMap(([k, v]) => [encode(k), encode(v)]),
	]);
}

type Slot = { node: number } | { data: number } | null;

export interface MmdbRecord {
	/** `a.b.c.d/len` or an IPv6 prefix `x::/len`. */
	cidr: string;
	data: MmdbValue;
}

function ipBits(cidr: string): number[] {
	const [address = "", lenText = ""] = cidr.split("/");
	let bytes: number[];
	let len = Number(lenText);
	if (address.includes(":")) {
		const [head = "", tail] = address.split("::");
		const g = (s: string) => (s === "" ? [] : s.split(":"));
		const a = g(head);
		const b = tail === undefined ? [] : g(tail);
		const all = [...a, ...Array(8 - a.length - b.length).fill("0"), ...b];
		bytes = all.flatMap((x) => {
			const n = Number.parseInt(x, 16);
			return [n >> 8, n & 0xff];
		});
	} else {
		// IPv4 lives under ::/96
		bytes = [...Array(12).fill(0), ...address.split(".").map(Number)];
		len += 96;
	}
	const bits: number[] = [];
	for (let i = 0; i < len; i++)
		bits.push(((bytes[i >> 3] ?? 0) >> (7 - (i & 7))) & 1);
	return bits;
}

/** A MaxMind DB with `ip_version` 6 and these records. */
export function buildMmdb(databaseType: string, records: MmdbRecord[]): Buffer {
	const nodes: [Slot, Slot][] = [[null, null]];
	const dataParts: Buffer[] = [];
	let dataLength = 0;
	for (const r of records) {
		const encoded = encode(r.data);
		const offset = dataLength;
		dataParts.push(encoded);
		dataLength += encoded.length;
		const bits = ipBits(r.cidr);
		let at = 0;
		bits.forEach((bit, i) => {
			const node = nodes[at];
			if (!node) throw new Error("tree");
			if (i === bits.length - 1) {
				node[bit] = { data: offset };
				return;
			}
			let next = node[bit];
			if (!next || !("node" in next)) {
				nodes.push([null, null]);
				next = { node: nodes.length - 1 };
				node[bit] = next;
			}
			at = next.node;
		});
	}
	const nodeCount = nodes.length;
	const record = (slot: Slot): Buffer => {
		const v =
			slot === null
				? nodeCount
				: "node" in slot
					? slot.node
					: nodeCount + 16 + slot.data;
		return Buffer.from([(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
	};
	const tree = Buffer.concat(nodes.flatMap(([l, r]) => [record(l), record(r)]));
	const metadata = Buffer.concat([
		control(7, 8),
		encode("binary_format_major_version"),
		encode(2),
		encode("binary_format_minor_version"),
		encode(0),
		encode("build_epoch"),
		uint(9, 1_795_000_000),
		encode("database_type"),
		encode(databaseType),
		encode("description"),
		encode({ en: "neod test database" }),
		encode("ip_version"),
		encode(6),
		encode("node_count"),
		encode(nodeCount),
		encode("record_size"),
		encode(24),
	]);
	return Buffer.concat([
		tree,
		Buffer.alloc(16),
		...dataParts,
		Buffer.from("ABCDEF4D61784D696E642E636F6D", "hex"),
		metadata,
	]);
}
