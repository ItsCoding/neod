import { Readable } from "node:stream";
import {
	assertHeadSelfContained,
	assertVolumeSelfContained,
	chainOf,
	HEAD_SIZE,
	hardDiskVolumes,
	headOf,
	type VmDriver,
} from "@neo/host";
import { NeoError, type PoolName } from "@neo/shared";
import { type VolumeLocks, volumeKey } from "./volume-locks.js";

// What box 1 sends as a volume is not trusted (box 1 may have been taken over). Libvirt (root) and QEMU follow what the header of a
// qcow2 image names: a backing file, a data file. So the rule for the files of this box is:
//
//   INVARIANT. At no moment does a volume of a pool of this box hold a qcow2 header that `readQcow2Head` and the chain walk
//   (`image-guard.ts`) refuse. Whatever opens a volume (start, define, copy, resize, snapshot, a pool refresh or any other look
//   libvirt takes, a start of libvirtd at boot), it then finds a header that names nothing outside the machines' pool.
//
// The only way for bytes of box 1 to get into a volume is `vm.volume.write`. This is how that keeps the rule:
//   1. the volume is locked (across all agent processes of the box) for the whole write;
//   2. a volume that a machine uses (a disk, or a base of its chain) is not written at all;
//   3. the first `HEAD_SIZE` bytes of the stream (all of it when it is shorter) are held back and looked at BEFORE any byte goes to
//      the volume, together with what the volume holds after them (a write that is shorter than the head leaves the rest of the file
//      as it is, so the header that results is the new bytes followed by the old ones); the bases of the chain are read from their
//      volumes;
//   4. when a qcow2 header is involved (in the new bytes or in the old file) the write is staged so that the file never shows the
//      magic number with something half written behind it: the magic goes to zero first, everything else is written, and the real
//      first four bytes come last. A write that is cut off (the connection, a kill of the agent, a power cut) leaves a file that does
//      not look like qcow2 at all (it reads as a raw image of garbage), never a header that was not looked at;
//   5. the result is read back and checked once more (a second line; it only fires on a bug).
//
// Whatever else makes a volume a disk (define, definexml, revert) takes the same lock and looks at the header again right before.

const MAGIC_BYTES = 4;
const isMagic = (head: Buffer): boolean =>
	head.length >= MAGIC_BYTES && head.readUInt32BE(0) === 0x514649fb;

export const USED_TEXT =
	"A machine uses this disk; a disk is not written while a machine has it";

/** The volumes of the machines' pool that a machine of this box holds: every disk of every definition and the bases below them. */
export async function volumesInUse(
	vm: Pick<VmDriver, "list" | "dumpXml" | "readVolume">,
): Promise<Set<string>> {
	const used = new Set<string>();
	for (const machine of await vm.list()) {
		let xml: string;
		try {
			xml = await vm.dumpXml(machine.name);
		} catch (error) {
			// gone since the list was made
			if (error instanceof NeoError && error.code === "NOT_FOUND") continue;
			throw error;
		}
		for (const { volume } of hardDiskVolumes(xml))
			for (const name of await chainOf(vm, volume)) used.add(name);
	}
	return used;
}

/** The next `n` bytes of `chunks` (fewer when they end), and what came after them in the last chunk. */
async function takeHead(
	chunks: AsyncIterator<Buffer>,
	n: number,
): Promise<{ head: Buffer; spill: Buffer | null }> {
	const parts: Buffer[] = [];
	let got = 0;
	let spill: Buffer | null = null;
	while (got < n) {
		const next = await chunks.next();
		if (next.done) break;
		const chunk = next.value;
		if (got + chunk.length > n) {
			parts.push(chunk.subarray(0, n - got));
			spill = chunk.subarray(n - got);
			got = n;
		} else {
			parts.push(chunk);
			got += chunk.length;
		}
	}
	return { head: Buffer.concat(parts), spill };
}

async function* rest(
	first: Buffer[],
	chunks: AsyncIterator<Buffer>,
): AsyncGenerator<Buffer> {
	for (const piece of first) if (piece.length > 0) yield piece;
	for (;;) {
		const next = await chunks.next();
		if (next.done) return;
		yield next.value;
	}
}

export interface SafeWrite {
	vm: VmDriver;
	locks: VolumeLocks;
	pool: PoolName;
	name: string;
	bytes: number;
	/** Exactly `bytes` bytes (a stream that ends sooner throws). */
	input: AsyncGenerator<Buffer>;
	signal: AbortSignal;
}

/** Writes a volume as the invariant above wants it. */
export async function safeWriteVolume(w: SafeWrite): Promise<void> {
	const { vm, pool, name, bytes, signal } = w;
	await w.locks.hold([volumeKey(pool, name)], async () => {
		// 2. a volume that a machine has is not written
		if (pool === "neo-vms" && (await volumesInUse(vm)).has(name))
			throw new NeoError("CONFLICT", USED_TEXT);
		signal.throwIfAborted();
		// 3. the head is looked at before a byte of it reaches the volume
		const chunks = w.input[Symbol.asyncIterator]();
		const { head, spill } = await takeHead(chunks, Math.min(bytes, HEAD_SIZE));
		signal.throwIfAborted();
		const old = await headOf(vm, pool, name);
		const effective =
			head.length < HEAD_SIZE
				? Buffer.concat([head, old.subarray(head.length, HEAD_SIZE)])
				: head;
		await assertHeadSelfContained(vm, pool, name, effective);
		// 4. staged when a qcow2 header is anywhere in the picture
		const staged = isMagic(effective) || isMagic(old);
		if (staged && bytes < MAGIC_BYTES)
			throw new NeoError(
				"INVALID",
				"That disk image is too short to be written",
			);
		const options = { signal };
		const tail = rest(
			[head.subarray(staged ? MAGIC_BYTES : 0), spill ?? Buffer.alloc(0)],
			chunks,
		);
		if (!staged) {
			await vm.writeVolume(pool, name, bytes, Readable.from(tail), options);
		} else {
			await vm.writeVolume(
				pool,
				name,
				MAGIC_BYTES,
				Readable.from([Buffer.alloc(MAGIC_BYTES)]),
				{ ...options, offset: 0 },
			);
			if (bytes > MAGIC_BYTES)
				await vm.writeVolume(
					pool,
					name,
					bytes - MAGIC_BYTES,
					Readable.from(tail),
					{ ...options, offset: MAGIC_BYTES },
				);
			await vm.writeVolume(
				pool,
				name,
				MAGIC_BYTES,
				Readable.from([head.subarray(0, MAGIC_BYTES)]),
				{ ...options, offset: 0 },
			);
		}
		// 5. the second line
		try {
			await assertVolumeSelfContained(vm, pool, name);
		} catch (error) {
			await vm.deleteVolume(pool, name).catch(() => {});
			throw error;
		}
	});
}
