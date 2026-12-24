import { readQcow2Head } from "@neo/host";

// A pure look at the first bytes of a qcow2 file, for a disk that goes into the repository or comes out of it as a stream. libvirt
// and QEMU follow every file a qcow2 header names (a backing file, an external data file) as root-owned processes and hand it to
// the guest, and the header of a restored disk is backup content: a forged part must be refused before its first byte is written.
// `qemu-img` cannot do this check for a stream (the disk never lands in a local file). The header is read by the parser the host
// package has for pool volumes (`readQcow2Head`); what a restored disk must be on top of that is stricter and is checked here.

const MAGIC = 0x514649fb;
const MIN_CLUSTER_BITS = 9;
const MAX_CLUSTER_BITS = 21;

/** Bits of `incompatible_features`: 0 dirty, 1 corrupt, 2 external data file, 3 compression type, 4 extended L2 entries. */
const INCOMPATIBLE_KNOWN_MASK = (1n << 5n) - 1n;
const EXT_FULL_DISK_ENCRYPTION = 0x0537be77;

const UNREADABLE = "it is not a readable qcow2 image";
const DATA_FILE = "it keeps its data in another file";

/** Why the first bytes of a disk cannot be restored, or null when they are acceptable. The messages fit `assertRestorable`'s. */
export function qcow2HeaderProblem(
	head: Buffer,
	opts: { maxVirtualBytes: number },
): string | null {
	// the fixed part of a version 2 header
	if (head.length < 72 || head.readUInt32BE(0) !== MAGIC) return UNREADABLE;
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

	// the header and its extensions lie in the first cluster
	let info: ReturnType<typeof readQcow2Head>;
	try {
		info = readQcow2Head(head.subarray(0, 2 ** clusterBits));
	} catch (error) {
		return error instanceof Error && error.message.endsWith(DATA_FILE)
			? DATA_FILE
			: UNREADABLE;
	}
	// a format for a backing file that the header does not name: refused like the file itself
	if (info.backingFormat !== null) return "it needs a backing file";
	if (info.extensions.includes(EXT_FULL_DISK_ENCRYPTION))
		return "it is encrypted";
	if (version === 3) {
		if (head.readBigUInt64BE(72) & ~INCOMPATIBLE_KNOWN_MASK) return UNREADABLE;
		if (head.readUInt32BE(100) % 8 !== 0) return UNREADABLE;
	}
	return null;
}
