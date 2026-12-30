import { pipeline, Writable } from "node:stream";
import { pipeline as pipelineDone } from "node:stream/promises";
import type { VmDriver } from "@neo/host";
import { type ImageRef, NeoError } from "@neo/shared";
import {
	type AwayWait,
	type LeftoverNotes,
	whileAway,
} from "../jobs/kinds/on-box.js";
import { writeSparse } from "./move-sparse.js";
import {
	DEFAULT_LIMITS,
	hashing,
	type StreamLimits,
	type StreamWords,
	watched,
} from "./volume-stream.js";

// A library image copied from one box to another (from the disk image library or a NAS share of the source into the disk image library of the
// target). The source is only read. The volume on the target has its final name and full size from the first byte, so its size says
// nothing about whether it is whole: it is read back and compared by SHA-256, and a copy that broke off is removed.

export interface ImageSide {
	vm: VmDriver;
	/** What the owner calls the box. */
	label: string;
}

const WORDS: StreamWords = {
	thing: "image",
	so: "so the image was not copied",
};

/** Ends a stream that stalls, counts and hashes what passes, and reads it to the end. */
async function summed(
	side: ImageSide,
	image: ImageRef,
	signal: AbortSignal,
	limits: StreamLimits,
	onBytes: (n: number) => void,
): Promise<{ bytes: number; sha256: string }> {
	const read = await side.vm.readVolume(image.pool, image.volume, { signal });
	// a stream that is stopped ends with the reason: the pipeline below says it
	read.stream.on("error", () => {});
	const hasher = hashing(onBytes, read.bytes, WORDS);
	const stop = watched(
		read.stream,
		limits,
		read.bytes,
		hasher.lastAt,
		`${side.label} (${image.volume})`,
		WORDS,
	);
	try {
		await pipelineDone(
			read.stream,
			hasher.stream,
			new Writable({ write: (_chunk, _enc, done) => done() }),
		);
	} finally {
		stop();
		read.stream.destroy();
	}
	if (hasher.count() !== read.bytes)
		throw new NeoError(
			"INTERNAL",
			`${image.volume} was read as ${hasher.count()} of ${read.bytes} bytes`,
		);
	return { bytes: read.bytes, sha256: hasher.digest() };
}

/** The size and SHA-256 of an image where it lies. */
export const imageSha256 = (
	side: ImageSide,
	image: ImageRef,
	signal: AbortSignal,
	opts: {
		limits?: Partial<StreamLimits>;
		onBytes?: (n: number) => void;
	} = {},
): Promise<{ bytes: number; sha256: string }> =>
	summed(
		side,
		image,
		signal,
		{ ...DEFAULT_LIMITS, ...opts.limits },
		opts.onBytes ?? (() => {}),
	);

export interface CopyImageInput {
	from: ImageSide;
	to: ImageSide;
	/** Where the image lies on the source; on the target it goes into the disk image library under the same name. */
	image: ImageRef;
	/** The notes of the job about what it leaves on the target. */
	left: LeftoverNotes;
	signal: AbortSignal;
	/** Bytes done of all there is to do: the image is sent once and read back once. */
	onProgress(done: number, total: number): void;
	limits?: Partial<StreamLimits>;
	awayWait?: AwayWait;
}

/** Copies one image to another box and checks it there. A copy that fails for any reason is removed again. */
export async function copyImage(
	o: CopyImageInput,
): Promise<{ bytes: number; sha256: string }> {
	const { from, to, image, left, signal } = o;
	const name = image.volume;
	const limits = { ...DEFAULT_LIMITS, ...o.limits };
	const note = { kind: "volume" as const, pool: "neo-iso", name };
	const taken = (await to.vm.volumes("neo-iso", { refresh: true })).some(
		(v) => v.name === name,
	);
	if (taken)
		throw new NeoError(
			"CONFLICT",
			`${to.label} has an image named ${name} already, so it is not written over`,
		);
	const read = await from.vm.readVolume(image.pool, name, { signal });
	read.stream.on("error", () => {});
	const hasher = hashing(
		(n) => {
			done += n;
			o.onProgress(done, read.bytes * 2);
		},
		read.bytes,
		WORDS,
	);
	let done = 0;
	let unwatch: () => void = () => {};
	let made = false;
	try {
		signal.throwIfAborted();
		left.note(note);
		try {
			await to.vm.createVolume(
				"neo-iso",
				name,
				Math.max(read.bytes, 1),
				"raw",
				{
					sparse: true,
				},
			);
		} catch (error) {
			// the name was taken: that image is someone else's
			if (error instanceof NeoError && error.code === "CONFLICT")
				left.clear(note);
			throw error;
		}
		made = true;
		// empty as the box made it: a job that is killed before it wrote anything leaves a volume that is known to be nobody's
		await left.mark(note, to.vm);
		unwatch = watched(
			read.stream,
			limits,
			read.bytes,
			hasher.lastAt,
			`${from.label} (${name})`,
			WORDS,
		);
		pipeline(read.stream, hasher.stream, () => {});
		await writeSparse(to.vm, "neo-iso", name, hasher.stream, { signal });
		unwatch();
		if (hasher.count() !== read.bytes)
			throw new NeoError(
				"INTERNAL",
				`${name} was copied as ${hasher.count()} of ${read.bytes} bytes`,
			);
		await left.mark(note, to.vm);
		signal.throwIfAborted();
		const sent = hasher.digest();
		const back = await summed(
			to,
			{ pool: "neo-iso", volume: name },
			signal,
			limits,
			(n) => {
				done += n;
				o.onProgress(done, read.bytes * 2);
			},
		);
		if (back.bytes !== read.bytes || back.sha256 !== sent)
			throw new NeoError(
				"INTERNAL",
				`The copy of ${name} on ${to.label} is not the same as the original (checksum), so it was removed`,
			);
		// whole and checked: it is an image of the library now, and nothing of this job
		left.clear(note);
		return { bytes: read.bytes, sha256: sent };
	} catch (error) {
		if (made) {
			const removed = await whileAway(
				() => to.vm.deleteVolume("neo-iso", name),
				o.awayWait,
			).then(
				() => true,
				() => false,
			);
			if (removed) left.clear(note);
		}
		throw error;
	} finally {
		// every stream ends on every path: a source that nobody reads would hold its child process or a slot of the agent
		unwatch();
		read.stream.destroy();
		hasher.stream.destroy();
	}
}
