import { Readable } from "node:stream";
import type { VmDriver } from "@neo/host";
import type { PoolName } from "@neo/shared";

// Writes a disk to a volume that is empty (a new raw volume, which is all zeros and takes no room) and leaves out what is zeros: a run
// of empty blocks that is long enough is a hole, and nothing is sent for it. The rest goes in pieces, each at its own offset. The volume
// then takes what the disk really holds, on the target, and the connection carries only that. What is written is checked by the caller
// (a read-back of the whole file, holes included, against the hash of what was read).

const MIB = 2 ** 20;
/** The size in which the disk is looked at. */
export const SPARSE_BLOCK = MIB;
/** A run of empty blocks shorter than this is written like data (a piece per hole of a few blocks would cost more than it saves). */
export const SPARSE_MIN_HOLE = 8 * MIB;
/** The most that is held in memory for one piece. */
export const SPARSE_MAX_RUN = 128 * MIB;

const ZEROS = Buffer.alloc(SPARSE_BLOCK);
const isEmpty = (block: Buffer): boolean =>
	Buffer.compare(block, ZEROS.subarray(0, block.length)) === 0;

export interface SparseResult {
	/** What the source gave. */
	bytes: number;
	/** What was written: the rest was left out. */
	written: number;
	/** The pieces it went in. */
	pieces: number;
}

export async function writeSparse(
	vm: Pick<VmDriver, "writeVolume">,
	pool: PoolName,
	name: string,
	source: AsyncIterable<Buffer>,
	opts: { signal?: AbortSignal } = {},
): Promise<SparseResult> {
	let offset = 0;
	let run: Buffer[] = [];
	let runLen = 0;
	let runStart = 0;
	let held: Buffer[] = [];
	let heldLen = 0;
	let written = 0;
	let pieces = 0;

	const flush = async (): Promise<void> => {
		held = [];
		heldLen = 0;
		if (runLen === 0) return;
		const parts = run;
		const length = runLen;
		const at = runStart;
		run = [];
		runLen = 0;
		opts.signal?.throwIfAborted();
		await vm.writeVolume(pool, name, length, Readable.from(parts), {
			signal: opts.signal,
			offset: at,
		});
		written += length;
		pieces += 1;
	};

	const block = async (b: Buffer): Promise<void> => {
		if (isEmpty(b)) {
			if (runLen > 0) {
				held.push(b);
				heldLen += b.length;
				// a hole that is long enough ends the piece before it; the empty blocks are not written
				if (heldLen >= SPARSE_MIN_HOLE) await flush();
			}
		} else {
			if (runLen === 0) runStart = offset;
			else if (heldLen > 0) {
				// a short gap inside the data: written with it
				run.push(...held);
				runLen += heldLen;
				held = [];
				heldLen = 0;
			}
			run.push(b);
			runLen += b.length;
			if (runLen >= SPARSE_MAX_RUN) await flush();
		}
		offset += b.length;
	};

	let carry: Buffer = Buffer.alloc(0);
	let bytes = 0;
	for await (const chunk of source) {
		bytes += chunk.length;
		carry = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
		while (carry.length >= SPARSE_BLOCK) {
			// copied: the piece outlives the chunk it was cut from
			await block(Buffer.from(carry.subarray(0, SPARSE_BLOCK)));
			carry = carry.subarray(SPARSE_BLOCK);
		}
	}
	if (carry.length > 0) await block(Buffer.from(carry));
	await flush();
	return { bytes, written, pieces };
}
