// A pure look at the first bytes of a qcow2 file, for a disk that is streamed from the repository into a pool volume. libvirt and
// QEMU follow every file a qcow2 header names (a backing file, an external data file) as root-owned processes and hand it to the
// guest, and the header is backup content: a forged part must be refused before its first byte is written. `qemu-img` cannot do
// this check for a stream (the disk never lands in a local file), so the fields that matter are read here. The layout is the one
// of docs/interop/qcow2 (all fields big endian).

const MAGIC = 0x514649fb;
const MIN_CLUSTER_BITS = 9;
const MAX_CLUSTER_BITS = 21;

/** Bits of `incompatible_features`: 0 dirty, 1 corrupt, 2 external data file, 3 compression type, 4 extended L2 entries. */
const INCOMPATIBLE_EXTERNAL_DATA = 1n << 2n;
const INCOMPATIBLE_KNOWN_MASK = (1n << 5n) - 1n;

/** Header extension types. */
const EXT_END = 0x00000000;
const EXT_BACKING_FORMAT = 0xe2792aca;
const EXT_FULL_DISK_ENCRYPTION = 0x0537be77;
const EXT_EXTERNAL_DATA_FILE = 0x44415441;

const UNREADABLE = "it is not a readable qcow2 image";

/** Why the first bytes of a disk cannot be restored, or null when they are acceptable. The messages fit `assertRestorable`'s. */
export function qcow2HeaderProblem(
	head: Buffer,
	opts: { maxVirtualBytes: number },
): string | null {
	// the fixed part of a version 2 header
	if (head.length < 72) return UNREADABLE;
	if (head.readUInt32BE(0) !== MAGIC) return UNREADABLE;
	const version = head.readUInt32BE(4);
	if (version !== 2 && version !== 3) return UNREADABLE;
	if (head.readBigUInt64BE(8) !== 0n || head.readUInt32BE(16) !== 0)
		return "it needs a backing file";
	const clusterBits = head.readUInt32BE(20);
	if (clusterBits < MIN_CLUSTER_BITS || clusterBits > MAX_CLUSTER_BITS)
		return UNREADABLE;
	const size = head.readBigUInt64BE(24);
	if (size < 1n) return "it has no usable size";
	if (size > BigInt(opts.maxVirtualBytes))
		return "it claims a size that is larger than allowed";
	if (head.readUInt32BE(32) !== 0) return "it is encrypted";

	let extensionsAt = 72;
	if (version === 3) {
		if (head.length < 104) return UNREADABLE;
		const incompatible = head.readBigUInt64BE(72);
		if (incompatible & INCOMPATIBLE_EXTERNAL_DATA)
			return "it keeps its data in another file";
		if (incompatible & ~INCOMPATIBLE_KNOWN_MASK) return UNREADABLE;
		const headerLength = head.readUInt32BE(100);
		if (headerLength < 104 || headerLength % 8 !== 0) return UNREADABLE;
		extensionsAt = headerLength;
	}

	// header extensions: type, length, data padded to 8 bytes, until the end marker; all inside the first cluster
	const limit = Math.min(head.length, 2 ** clusterBits);
	let at = extensionsAt;
	for (;;) {
		if (at + 8 > limit) return UNREADABLE;
		const type = head.readUInt32BE(at);
		const length = head.readUInt32BE(at + 4);
		if (type === EXT_END) return null;
		const padded = Math.ceil(length / 8) * 8;
		if (at + 8 + padded > limit) return UNREADABLE;
		if (type === EXT_EXTERNAL_DATA_FILE)
			return "it keeps its data in another file";
		if (type === EXT_BACKING_FORMAT) return "it needs a backing file";
		if (type === EXT_FULL_DISK_ENCRYPTION) return "it is encrypted";
		at += 8 + padded;
	}
}
