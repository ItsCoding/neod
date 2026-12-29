import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { headOf } from "@neo/host";
import {
	DISK_FILE_THERE,
	DiskTarget,
	DomainName,
	formatSize,
	MachinePlace,
	MachineUuid,
	NeoError,
	type VmPoolName,
	vmPoolDir,
} from "@neo/shared";
import { z } from "zod";
import {
	type DiskMoves,
	type Ended,
	headProblem,
	type Movable,
	NameTaken,
} from "../../machines/disk-move.js";
import type { DiskMoveNote } from "../../machines/disk-move-notes.js";
import { shutDownClean } from "../../machines/move-ops.js";
import { writeSparse } from "../../machines/move-sparse.js";
import { hashing } from "../../machines/volume-stream.js";
import { volumePicture } from "../leftovers.js";
import { defineJob, type JobContext } from "../service.js";

// `machine.disk-move`: one disk of a machine to another place of this server. The machine is off; the file is copied without its empty
// parts and read back whole; only then does the machine's definition name the new one. The old file is left as it is in every case.
// Before each step that a cut would leave half done a note is written (machines/disk-move-notes.ts); `DiskMoves.settle` ends a move
// that failed or was cut, here and after a restart alike.

export const DiskMoveParams = z.object({
	name: DomainName,
	uuid: MachineUuid,
	target: DiskTarget,
	to: MachinePlace,
	/** What the owner calls that place, for the words of the steps. */
	toName: z.string().max(100),
	/** Where it lies now; null for a folder neod does not keep. */
	from: MachinePlace.nullable(),
	/** The owner said that a running machine may be shut down for this. */
	shutDown: z.boolean(),
	/** It ran when the move was asked for: only then are there steps to shut it down and to start it. */
	running: z.boolean(),
	/** What the disk takes, for the progress. */
	bytes: z.number().nonnegative(),
});
export type DiskMoveParams = z.infer<typeof DiskMoveParams>;

const WORDS = { thing: "disk", so: "so the move was stopped" } as const;
const PROGRESS_MS = 500;
/** How often the unfinished copy of the helper is taken away while a cancelled move waits for it to notice. */
const STOP_POLL_MS = 1000;

const labels = (p: DiskMoveParams) => [
	...(p.running ? ["Shut down"] : []),
	`Copy the disk to ${p.toName}`,
	"Check the copy",
	"Switch over",
	...(p.running ? ["Start"] : []),
];

export function createDiskMoveJob(getMoves: () => DiskMoves) {
	return defineJob({
		kind: "machine.disk-move",
		params: DiskMoveParams,
		inProcess: true,
		steps: labels,
		target: (p) => `${p.name} ${p.target}`,
		run: (ctx) => moveDisk(ctx, getMoves()),
	});
}

async function moveDisk(
	ctx: JobContext<DiskMoveParams>,
	moves: DiskMoves,
): Promise<Record<string, unknown>> {
	const p = ctx.params;
	const { vm, notes, deps } = moves;
	const { places } = deps.machines;
	let current = 0;
	const step = (index: number) => {
		if (index > current) ctx.step(current, "done");
		current = index;
		ctx.step(index, "running");
	};
	const first = p.running ? 1 : 0;

	const at = await moves.look(p, { mayRun: p.shutDown });
	const pool = await places.ready(p.to);
	if (at.from) await places.readyFor([at.from]);
	let note: DiskMoveNote = {
		jobId: ctx.id,
		name: p.name,
		uuid: p.uuid,
		target: p.target,
		from: {
			path: at.facts.path,
			pool: at.from?.pool ?? null,
			volume: at.from?.volume ?? null,
			format: at.facts.format,
		},
		to: null,
		start: false,
		switched: false,
		picture: null,
		done: false,
		since: deps.clock(),
	};
	const keep = (change: Partial<DiskMoveNote>) => {
		note = { ...note, ...change };
		notes.put(note);
	};
	let ended: Ended | null = null;
	try {
		// ---- off ----
		ctx.step(0, "running");
		if (at.detail.state === "running") {
			ctx.progress(null, `Shutting down ${p.name}`);
			// before it is asked to go: a cut from here on starts it again
			keep({ start: true, since: deps.clock() });
			await shutDownClean(
				{},
				{ vm, box: "local", label: "this server" },
				p.name,
				{
					waitMs: deps.shutdownWaitMs,
					pollMs: deps.shutdownPollMs,
					signal: ctx.signal,
				},
			);
		}
		ctx.signal.throwIfAborted();
		const off = await moves.look(p, { mayRun: false });
		assertSame(at, off);
		await moves.judge(off, p.target);

		// ---- copy ----
		step(first);
		const volume = await moves.freeName(
			off.detail,
			p.target,
			pool,
			off.facts.format,
		);
		keep({ to: { pool, volume, made: false } });
		const seen = async () =>
			off.from
				? volumePicture(vm, off.from.pool, off.from.volume)
				: // the helper's stamp of the file: also a machine that ran on it and is off again changes it
					(
						await deps.helper.call("machine.disk.look", {
							name: p.name,
							uuid: p.uuid,
							target: p.target,
						})
					).stamp;
		let before = off.from ? await seen() : "";
		if (before === null)
			throw new NeoError("CONFLICT", "The disk's file could not be looked at");
		const to = { pool, volume };
		const made = () => keep({ to: { ...to, made: true } });
		const copied = await (off.from
			? copyVolume(ctx, moves, off.from, to, made)
			: fetchFile(ctx, moves, off, to, made)
		).catch((error) => {
			if (error instanceof NameTaken) keep({ to: null });
			throw error;
		});
		// the state of the file when its last byte was read
		if (copied.stamp) before = copied.stamp;

		// ---- check ----
		step(first + 1);
		// what is compared and what the machine starts on is on the disk, not only on its way there
		await vm.flushPool(pool, { waitMs: flushMs(copied.bytes) });
		const back = await readBack(ctx, moves, { pool, volume }, copied.bytes);
		if (back.bytes !== copied.bytes || back.sha256 !== copied.sha256)
			throw new NeoError(
				"INTERNAL",
				"The copy is not the same as the disk (checksum), so the machine stays on its old disk",
			);
		// the whole file is neod's to read now: judged again on what will be used
		const why = headProblem(
			p.name,
			p.target,
			off.facts.format,
			await headOf(vm, pool, volume),
		);
		if (why) throw new NeoError("CONFLICT", why);
		// taken here, where it is known to be the same as the old file: whoever finds another one later knows that it was used
		const picture = await volumePicture(vm, pool, volume);
		const last = await moves.look(p, { mayRun: false });
		assertSame(off, last);
		if ((await seen()) !== before)
			throw new NeoError(
				"CONFLICT",
				"The disk was written to while it was copied, so the copy is not of its last state. Try again",
			);
		ctx.signal.throwIfAborted();

		// ---- switch ----
		step(first + 2);
		ctx.uncancellable?.("The machine is being switched to its new disk now");
		ctx.progress(null, "Switching over");
		const path = `${vmPoolDir(pool)}/${volume}`;
		if (off.from) await deps.keepOldDisk(off.from);
		// on the disk before the machine is given the file: from here on nobody removes it
		keep({ switched: true, picture });
		await moves.pointAt(note, path);
		if ((await vm.diskFacts(p.name, p.target)).path !== path)
			throw new NeoError(
				"INTERNAL",
				"The machine did not take its new disk, so it stays on the old one",
			);

		// ---- start ----
		if (note.start) {
			if (p.running) step(first + 3);
			ctx.progress(null, `Starting ${p.name}`);
		}
		ended = await moves.settle(note, { own: true });
		if (ended.end === "undone")
			throw new NeoError("CONFLICT", ended.said ?? "The move was undone");
		ctx.step(current, "done");
	} catch (error) {
		ctx.step(current, "failed");
		ctx.progress(null, "Undoing what was done");
		const failed = ended === null;
		ended ??= await undo(ctx, moves, note);
		if (ended?.unlisted)
			ctx.log(`The copy is kept at ${ended.unlisted}. No machine uses it`);
		if (ended?.end !== "moved") {
			if (!failed || !ended?.said) throw error;
			throw new NeoError(
				"CONFLICT",
				`${error instanceof Error ? error.message : "The move failed"}. ${ended.said}`,
			);
		}
		ctx.step(current, "done");
		// the machine is on its new disk: what failed came after that
		ctx.log(error instanceof Error ? error.message : "a last step failed");
	}
	const outside = note.from.pool ? null : note.from.path;
	const old = outside
		? "The old file still lies where it was, outside neod's folders. neod does not remove it"
		: ended.unlisted
			? `The old file is kept at ${ended.unlisted}`
			: "The old file is on the list of old disks, until you remove it";
	if (ended.said) ctx.log(ended.said);
	ctx.log(old);
	ctx.progress(100, `Done. ${ended.said ? `${ended.said}. ` : ""}${old}`);
	return {
		name: p.name,
		target: p.target,
		to: p.to,
		...(ended.said ? { said: ended.said } : {}),
		// for the owner's own page; what the Assistant and tokens read of a job has no path outside neod's folders
		...(outside ? { oldFile: outside } : {}),
	};
}

/** Ends a move that failed; null when nothing was done yet, or not everything can be put right now: the server tries that again. */
async function undo(
	ctx: JobContext<DiskMoveParams>,
	moves: DiskMoves,
	note: DiskMoveNote,
): Promise<Ended | null> {
	// nothing was written down: nothing was done
	if (!moves.notes.list().some((n) => n.jobId === note.jobId)) return null;
	try {
		return await moves.settle(note, { own: true });
	} catch (error) {
		ctx.log(
			`could not undo everything yet, neod tries again: ${error instanceof Error ? error.message : "?"}`,
		);
		return null;
	}
}

/** The disk is still the one that was looked at. */
function assertSame(a: Movable, b: Movable): void {
	if (a.facts.path !== b.facts.path || a.facts.format !== b.facts.format)
		throw new NeoError(
			"CONFLICT",
			`${a.detail.name} was changed while its disk was moved. Try again`,
		);
}

interface Copied {
	bytes: number;
	sha256: string;
	/** The helper's stamp of a file outside neod's folders, as it was when its last byte was read. */
	stamp?: string;
}

const flushMs = (bytes: number): number =>
	Math.min(
		6 * 3_600_000,
		2 * 60_000 + Math.ceil(bytes / (10 * 2 ** 20)) * 1000,
	);

/** Tells how far the bytes are, not more than twice a second. */
function teller(ctx: JobContext<DiskMoveParams>, what: string) {
	let told = 0;
	return (done: number, total: number) => {
		const t = Date.now();
		if (t - told < PROGRESS_MS && done < total) return;
		told = t;
		ctx.progress(
			total > 0 ? Math.min(100, (100 * done) / total) : null,
			`${what}: ${formatSize(Math.min(done, total))} of ${formatSize(total)}`,
		);
	};
}

/** From one pool to another, through libvirt. */
async function copyVolume(
	ctx: JobContext<DiskMoveParams>,
	{ vm }: DiskMoves,
	from: { pool: VmPoolName; volume: string },
	to: { pool: VmPoolName; volume: string },
	made: () => void,
): Promise<Copied> {
	const read = await vm.readVolume(from.pool, from.volume, {
		signal: ctx.signal,
	});
	read.stream.on("error", () => {});
	let hasher: ReturnType<typeof hashing> | undefined;
	try {
		// an empty file: what is not written stays a hole, so an empty part of the disk takes no room
		await vm
			.createVolume(to.pool, to.volume, Math.max(read.bytes, 1), "raw", {
				sparse: true,
			})
			.catch((error) => {
				const taken = error instanceof NeoError && error.code === "CONFLICT";
				throw taken ? new NameTaken() : error;
			});
		made();
		const tell = teller(ctx, "Copying");
		let done = 0;
		hasher = hashing(
			(n) => {
				done += n;
				tell(done, read.bytes);
			},
			read.bytes,
			WORDS,
		);
		const passing = pipeline(read.stream, hasher.stream).catch(() => {});
		await writeSparse(vm, to.pool, to.volume, hasher.stream, {
			signal: ctx.signal,
		});
		await passing;
		if (hasher.count() !== read.bytes)
			throw new NeoError(
				"INTERNAL",
				`${formatSize(hasher.count())} of ${formatSize(read.bytes)} were read, so the move was stopped`,
			);
		return { bytes: read.bytes, sha256: hasher.digest() };
	} finally {
		read.stream.destroy();
		hasher?.stream.destroy();
	}
}

/** Out of a folder neod does not keep: the helper finds the file by the machine's definition, and copies it. */
async function fetchFile(
	ctx: JobContext<DiskMoveParams>,
	{ vm, deps }: DiskMoves,
	at: Movable,
	to: { pool: VmPoolName; volume: string },
	made: () => void,
): Promise<Copied> {
	const p = ctx.params;
	const tell = teller(ctx, "Copying");
	ctx.signal.throwIfAborted();
	// the name was free a moment ago, so from here on a file of it is this move's
	made();
	// The helper cannot be called back. Its child stops when the file it writes is taken away, so a cancel does that until it has.
	let over = false;
	const stopping = (async () => {
		while (!over) {
			await new Promise<void>((next) => {
				const timer = setTimeout(next, STOP_POLL_MS);
				timer.unref();
			});
			if (!over && ctx.signal.aborted)
				await vm
					.volumes(to.pool, { refresh: true })
					.then(() => vm.deleteVolume(to.pool, to.volume))
					.catch(() => {});
		}
	})();
	try {
		const done = await deps.helper.call(
			"machine.disk.fetch",
			{
				name: p.name,
				uuid: p.uuid,
				target: p.target,
				place: p.to,
				volume: to.volume,
			},
			{ onProgress: ({ writtenBytes }) => tell(writtenBytes, p.bytes) },
		);
		ctx.signal.throwIfAborted();
		if (done.path !== at.facts.path)
			throw new NeoError(
				"CONFLICT",
				`${p.name} was changed while its disk was copied. Try again`,
			);
		// the pool learns of the file the helper made
		await vm.volumes(to.pool, { refresh: true });
		return { bytes: done.bytes, sha256: done.sha256, stamp: done.stamp };
	} catch (error) {
		ctx.signal.throwIfAborted();
		const taken =
			error instanceof NeoError && error.message === DISK_FILE_THERE;
		throw taken ? new NameTaken() : error;
	} finally {
		over = true;
		void stopping;
	}
}

/** The whole new file as it is read from its place. */
async function readBack(
	ctx: JobContext<DiskMoveParams>,
	{ vm }: DiskMoves,
	at: { pool: VmPoolName; volume: string },
	bytes: number,
): Promise<Copied> {
	const read = await vm.readVolume(at.pool, at.volume, { signal: ctx.signal });
	read.stream.on("error", () => {});
	const tell = teller(ctx, "Checking");
	let done = 0;
	const hasher = hashing(
		(n) => {
			done += n;
			tell(done, bytes);
		},
		Math.max(bytes, read.bytes),
		WORDS,
	);
	try {
		await pipeline(
			read.stream,
			hasher.stream,
			new Writable({ write: (_chunk, _encoding, next) => next() }),
		);
		return { bytes: hasher.count(), sha256: hasher.digest() };
	} finally {
		read.stream.destroy();
	}
}
