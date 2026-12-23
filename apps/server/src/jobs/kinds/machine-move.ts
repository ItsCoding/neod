import { createHash } from "node:crypto";
import { pipeline, Transform, Writable } from "node:stream";
import { pipeline as pipelineDone } from "node:stream/promises";
import {
	type BoxId,
	formatSize,
	MachineMoveBackParams,
	MachineMoveParams,
	NeoError,
	type OriginalVolume,
} from "@neo/shared";
import { diskCopyBytes } from "../../machines/move.js";
import {
	definitionToSend,
	firmwareNotMoved,
} from "../../machines/move-firmware.js";
import {
	assertDefinitionAllowed,
	assertDisksSelfContained,
	commitFirmware,
	finishMove,
	flushBoth,
	goBack,
	LastCopyError,
	type MoveEnv,
	type MoveSide,
	machineThere,
	onSide,
	readFirmware,
	shutDownClean,
	stageFirmware,
	startOriginalNow,
	targetFirmware,
	undoMove,
	volumeExists,
} from "../../machines/move-ops.js";
import { writeSparse } from "../../machines/move-sparse.js";
import type { OriginalRow, OriginalStore } from "../../machines/originals.js";
import { fingerprintOf } from "../firmware-pending.js";
import { volumePicture } from "../leftovers.js";
import { defineJob, type JobContext } from "../service.js";
import {
	type AwayWait,
	boxesOf,
	helperOfJob,
	leftoverNotes,
	vmOfJob,
} from "./on-box.js";

// Moving a machine to the other box (second box, phase 2, milestone 3). The job runs in the panel's own process (it writes the row of the
// original into the database and uses the connections the panel has), and every decision after a failure is taken by what the two boxes say.
// See `machines/move-ops.ts` for the pieces and `machines/move-recovery.ts` for what happens after a panel that was killed in the middle.
//
// Who acts: the job holds the claim of the move (`OriginalStore.claim`) from its first step until it has returned, undo included, also after
// a cancel (a cancel only flips the job's row; the job goes on and undoes). The recovery and the deletion of an original act only on a move
// whose claim they can take, so there is never a second actor on the machine.
//
//   0  shut the machine down (the normal way; after 3 minutes without success the move ends and the machine keeps running)
//   1  back it up, when chosen (a failed backup ends the move and the machine is started again)
//   2  copy every disk to the target and read it back there, comparing a SHA-256 taken while it was sent
//   3  copy the UEFI variables and the TPM state to the target's libvirt folders (staged)
//   4  take the machine out of libvirt on the first box (its disks and firmware state stay: the original), define it on the target with
//      the same UUID and MAC addresses, commit the firmware state
//   5  start it there, when it ran before, and wait for an address (a missing address is a note, not a failure)

export interface MoveJobDeps {
	originals: OriginalStore;
	/** Backs the machine up (the machine is held by the move already) and says which job does it. */
	backup(name: string): Promise<{ jobId: string }>;
	/** Waits for a job to end. */
	waitJob(jobId: string): Promise<{ state: string; message: string }>;
	/**
	 * Reads the panel's list of machines again. Asked before a move or going back ends, however it ends: the list follows the boxes
	 * with a delay, and what is done next (another move, a restore) is decided by it.
	 */
	relist(): Promise<void>;
	/** Cancels a job (the backup of a move that is cancelled). */
	cancelJob?(jobId: string): Promise<void>;
	boxLabel(box: BoxId): string;
	/** Remembers the speed that was measured, for the estimate of the next move. */
	rememberSpeed(from: BoxId, to: BoxId, bytesPerSecond: number): void;
	awayWait?: AwayWait;
	shutdownWaitMs?: number;
	shutdownPollMs?: number;
	addressWaitMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	/** The free room of the machine storage of a box, right before a disk is created there (the check of the move may be old). */
	roomOn?(box: BoxId): Promise<number>;
	/** What a stream of a disk may take (see `StreamLimits`); the defaults are for real disks, tests make them small. */
	limits?: Partial<StreamLimits>;
	/** How long each box may take to confirm that the disks are written (the default scales with the bytes; tests make it small). */
	flushWaitMs?: number;
}

/**
 * A disk travels as a stream, and the box that sends it may be taken over or broken: the size is capped by the disk's known size, a
 * stream that does not send for `stallMs` is stopped, and the whole copy of a disk may not take longer than `graceMs` plus the time at
 * the slowest speed that is still a copy (`floorBytesPerSecond`).
 */
export interface StreamLimits {
	stallMs: number;
	graceMs: number;
	floorBytesPerSecond: number;
}

const DEFAULT_LIMITS: StreamLimits = {
	stallMs: 3 * 60_000,
	graceMs: 10 * 60_000,
	floorBytesPerSecond: 2 ** 18,
};

/** How often the copy tells how far it is. */
const PROGRESS_MS = 500;
const ADDRESS_WAIT_MS = 2 * 60_000;
const MIB = 2 ** 20;

/** The largest file a disk of this capacity may be: the capacity and the tables of a qcow2 file (about 2 %) with some room to spare. */
const largestFile = (capacityBytes: number): number =>
	capacityBytes + Math.ceil(capacityBytes / 16) + 64 * MIB;

/**
 * Stops a stream that stalls or takes too long (the stream is destroyed with the reason, which ends the copy). Returns how to stop
 * watching. `lastAt` is when the last bytes came.
 */
function watched(
	stream: { destroy(error?: Error): unknown },
	limits: StreamLimits,
	bytes: number,
	lastAt: () => number,
	what: string,
): () => void {
	const started = Date.now();
	const deadline = limits.graceMs + (bytes / limits.floorBytesPerSecond) * 1000;
	const timer = setInterval(
		() => {
			const t = Date.now();
			if (t - lastAt() > limits.stallMs)
				stream.destroy(
					new NeoError(
						"UNAVAILABLE",
						`${what} stopped sending for ${Math.round(limits.stallMs / 1000)} seconds, so the move was stopped and the machine stays where it is. Try again when the connection between the boxes is steady (a cable rather than Wi-Fi)`,
					),
				);
			else if (t - started > deadline)
				stream.destroy(
					new NeoError(
						"UNAVAILABLE",
						`${what} takes longer than a disk of that size may (under ${(limits.floorBytesPerSecond / 1e6).toFixed(2)} MB/s), so the move was stopped and the machine stays where it is. Try again over a faster connection between the boxes (a cable rather than Wi-Fi or a VPN)`,
					),
				);
		},
		Math.max(5, Math.min(1000, limits.stallMs / 4)),
	);
	timer.unref();
	return () => clearInterval(timer);
}

function sidesOf(
	ctx: Pick<JobContext<unknown>, "host">,
	deps: MoveJobDeps,
	from: BoxId,
	to: BoxId,
): { from: MoveSide; to: MoveSide } {
	const side = (box: BoxId): MoveSide => ({
		box,
		vm: vmOfJob(ctx.host, box),
		helper: helperOfJob(ctx.host, box),
		label: deps.boxLabel(box),
	});
	return { from: side(from), to: side(to) };
}

/**
 * A stream that passes its bytes on, hashes them and counts them. More than `limit` bytes end it: a box that said a disk is that long
 * does not get to send more (an endless stream would otherwise be stopped by nothing but a cancel).
 */
function hashing(onBytes: (n: number) => void, limit: number) {
	const hash = createHash("sha256");
	let bytes = 0;
	let lastAt = Date.now();
	const stream = new Transform({
		transform(chunk: Buffer, _enc, done) {
			bytes += chunk.length;
			lastAt = Date.now();
			if (bytes > limit) {
				done(
					new NeoError(
						"INVALID",
						"The box sent more bytes of a disk than it said the disk has, so the move was stopped",
					),
				);
				return;
			}
			hash.update(chunk);
			onBytes(chunk.length);
			done(null, chunk);
		},
	});
	return {
		stream,
		digest: () => hash.digest("hex"),
		count: () => bytes,
		lastAt: () => lastAt,
	};
}

const stepLabels = (p: { backup: boolean }) => [
	"Shut down",
	...(p.backup ? ["Back up"] : []),
	"Copy the disks",
	"UEFI and TPM state",
	"Switch over",
	"Start",
];

/** The one actor: the claim of the move is held for the whole run (undo included) and let go when the job has returned. */
function claimed<P extends { uuid: string; name: string }>(
	getDeps: () => MoveJobDeps,
	body: (
		ctx: JobContext<P>,
		deps: MoveJobDeps,
	) => Promise<Record<string, unknown>>,
) {
	return async (ctx: JobContext<P>): Promise<Record<string, unknown>> => {
		const deps = getDeps();
		const release = deps.originals.claim(ctx.params.uuid);
		if (!release)
			throw new NeoError(
				"CONFLICT",
				`Something else is working on the move of ${ctx.params.name} right now`,
			);
		try {
			return await body(ctx, deps);
		} finally {
			// a list that cannot be read does not change how the job ended
			await deps
				.relist()
				.catch((error: unknown) =>
					ctx.log(
						`the list of machines could not be read again: ${error instanceof Error ? error.message : "?"}`,
					),
				);
			release();
		}
	};
}

/** Waits for the backup; a cancel of the move cancels the backup too (it reads the disks of the machine the undo would start again). */
async function backedUp(
	ctx: JobContext<MachineMoveParams>,
	deps: MoveJobDeps,
	jobId: string,
): Promise<{ state: string; message: string }> {
	const cancel = () => void deps.cancelJob?.(jobId).catch(() => undefined);
	if (ctx.signal.aborted) cancel();
	else ctx.signal.addEventListener("abort", cancel, { once: true });
	try {
		return await deps.waitJob(jobId);
	} finally {
		ctx.signal.removeEventListener("abort", cancel);
	}
}

async function moveMachine(
	ctx: JobContext<MachineMoveParams>,
	deps: MoveJobDeps,
): Promise<Record<string, unknown>> {
	const p = ctx.params;
	const { from, to } = sidesOf(ctx, deps, p.from, p.to);
	const env: MoveEnv = {
		originals: deps.originals,
		from,
		to,
		awayWait: deps.awayWait,
		log: (line) => ctx.log(line),
		sleep: deps.sleep,
	};
	const labels = stepLabels(p);
	let current = "Shut down";
	const step = (label: string, state: "running" | "done" | "failed") => {
		if (state === "running") current = label;
		ctx.step(labels.indexOf(label), state);
	};
	const now = deps.now ?? Date.now;
	const limits: StreamLimits = { ...DEFAULT_LIMITS, ...deps.limits };
	/** What a box sends is not trusted when it is not this server: its definition and its disks are looked at before box 1 defines them. */
	const untrusted = p.from !== "local" && p.to === "local";

	const detail = await from.vm.get(p.name);
	if (!detail || detail.id !== p.uuid)
		throw new NeoError(
			"NOT_FOUND",
			`${p.name} is not on ${from.label} any more`,
		);
	// only a machine that runs or is off is moved (a paused one would be copied and fail at the last step)
	if (detail.state !== "running" && detail.state !== "stopped")
		throw new NeoError(
			"CONFLICT",
			`${p.name} is ${detail.state}. Resume it or shut it down yourself, and try again`,
		);
	const wasRunning = detail.state === "running";
	const volumes: OriginalVolume[] = detail.disks.map((d) => {
		if (d.pool !== "neo-vms" || !d.volume)
			throw new NeoError(
				"CONFLICT",
				`The disk ${d.target} is not in the machine storage`,
			);
		return { pool: d.pool, volume: d.volume, bytes: diskCopyBytes(d) };
	});
	/** What each disk may be at most, from what its machine says it is. */
	const largest = new Map(
		detail.disks.map((d) => [d.volume, largestFile(d.capacityBytes)]),
	);
	// A disk file of that name on the target is found before the machine is shut down, not after (the check of the move may be old).
	for (const v of volumes)
		if (await volumeExists(env, to, v.pool, v.volume))
			throw new NeoError(
				"CONFLICT",
				`${to.label} has a disk file named ${v.volume} already, so the move does not write over it. Remove or rename that on ${to.label}, and try again`,
			);
	// UEFI or TPM files of a machine that is defined on the target are refused here, before this machine is shut down. Files that nobody
	// owns (a deleted original left them) are replaced: what they hold is written down right before the stage.
	const forFirmware = {
		name: p.name,
		uuid: p.uuid,
		firmware: detail.firmware,
	};
	await targetFirmware(env, forFirmware);
	// The check of the move may be old: a machine whose UEFI variables or TPM state neod does not reach is not moved without them.
	const assertAllMoves = (xml: string) => {
		const why = firmwareNotMoved(xml, p.name);
		if (why) throw new NeoError("CONFLICT", `${why.text}. ${why.fix}`);
	};
	const asItIs = await onSide(env, from, () => from.vm.dumpXml(p.name));
	assertAllMoves(asItIs);
	// The definition of a machine that comes from another box is looked at before the machine is touched in any way.
	if (untrusted)
		await assertDefinitionAllowed(env, to, asItIs, from, {
			name: p.name,
			uuid: p.uuid,
			volumes,
		});
	// The row exists from here on: the name and the volumes are reserved, and a panel that dies in the middle finds how far it got.
	let row: OriginalRow = deps.originals.begin({
		uuid: p.uuid,
		name: p.name,
		fromBox: p.from,
		toBox: p.to,
		volumes,
		bytes: volumes.reduce((s, v) => s + v.bytes, 0),
		jobId: ctx.id,
		startAfter: wasRunning,
		autostart: detail.autostart,
	});
	const left = leftoverNotes(ctx, p.to);
	/** What a definition from another box has to be: this machine and the disks that are copied, nothing else. */
	const identity = { name: p.name, uuid: p.uuid, volumes };
	/** Set right before the original is retired: until then it is certain that the other box has no machine of this UUID. */
	let retireStarted = false;
	try {
		// ---- 0. shut down ----
		step("Shut down", "running");
		ctx.progress(1, `Shutting down ${p.name}`);
		ctx.signal.throwIfAborted();
		// Without the job's signal: a shutdown that was asked for cannot be called back. A cancel is acted on once the guest is off
		// (it is started again below), or, when it does not stop, it keeps running.
		if (wasRunning)
			await shutDownClean(env, from, p.name, {
				waitMs: deps.shutdownWaitMs,
				pollMs: deps.shutdownPollMs,
			});
		step("Shut down", "done");
		ctx.signal.throwIfAborted();
		const seen = async () =>
			(
				await Promise.all(
					volumes.map((v) =>
						onSide(env, from, () => volumePicture(from.vm, v.pool, v.volume)),
					),
				)
			).join("|");
		const before = await seen();
		if (before.includes("null"))
			throw new NeoError(
				"CONFLICT",
				"A disk of the machine could not be looked at",
			);

		// ---- 1. backup ----
		if (p.backup) {
			step("Back up", "running");
			ctx.progress(4, `Backing up ${p.name}`);
			const started = await deps.backup(p.name);
			const ended = await backedUp(ctx, deps, started.jobId);
			ctx.signal.throwIfAborted();
			if (ended.state !== "succeeded")
				throw new NeoError(
					"UNAVAILABLE",
					`The backup before the move failed (${ended.message || ended.state}), so the machine was not moved`,
				);
			// The backup has to be of this shutdown: the machine is still off and its disks are as they were.
			const again = await onSide(env, from, () => from.vm.get(p.name));
			if (again?.state !== "stopped" || (await seen()) !== before)
				throw new NeoError(
					"CONFLICT",
					`${p.name} was started while it was backed up, so the backup is not of this state; the move ends`,
				);
			step("Back up", "done");
		}
		ctx.signal.throwIfAborted();

		// ---- 2. copy the disks and read them back ----
		step("Copy the disks", "running");
		const totals = volumes.reduce((s, v) => s + v.bytes, 0);
		const remote = p.to !== "local";
		const passes = remote ? 2 : 1;
		let done = 0;
		let lastTold = 0;
		let sentBytes = 0;
		let sentMs = 0;
		const told = (label: string, force = false) => {
			const t = now();
			if (!force && t - lastTold < PROGRESS_MS) return;
			lastTold = t;
			const speed = sentMs > 0 ? sentBytes / (sentMs / 1000) : 0;
			ctx.progress(
				6 + (84 * done) / Math.max(1, totals * passes),
				`${label}: ${formatSize(Math.min(done, totals))} of ${formatSize(totals)}${speed > 0 ? `, ${formatSize(speed)}/s` : ""}`,
			);
		};
		const actual: OriginalVolume[] = [];
		for (const v of volumes) {
			ctx.signal.throwIfAborted();
			// A volume of this name on the target is not the move's to take over (a stale list, a race with the check of the names): it would
			// be recorded as the move's own and removed by an undo.
			if (await volumeExists(env, to, v.pool, v.volume))
				throw new NeoError(
					"CONFLICT",
					`${to.label} has a disk file named ${v.volume} already, so the move does not write over it`,
				);
			const read = await onSide(env, from, () =>
				from.vm.readVolume(v.pool as never, v.volume, { signal: ctx.signal }),
			);
			// A stream that is stopped (the job is cancelled) ends with the reason: nobody is left to listen, and that is no failure.
			read.stream.on("error", () => {});
			let sending: ReturnType<typeof hashing> | null = null;
			let backStream: { destroy(): unknown } | null = null;
			let unwatch: () => void = () => {};
			try {
				// What the other box says about this disk now is compared with what its machine said (the sizes the checks were made on)
				// and with the room of the target right before the volume is made.
				if (read.bytes > (largest.get(v.volume) ?? 0))
					throw new NeoError(
						"INVALID",
						`${from.label} says the disk ${v.volume} is ${formatSize(read.bytes)} while its machine says ${formatSize(largest.get(v.volume) ?? 0)} at most, so the move was stopped`,
					);
				const room = await deps.roomOn?.(p.to);
				if (room !== undefined && read.bytes > room)
					throw new NeoError(
						"CONFLICT",
						`${to.label} has ${formatSize(room)} free in the machine storage and the disk ${v.volume} needs ${formatSize(read.bytes)}. Free some room there, and try again`,
					);
				left.note({ kind: "volume", pool: v.pool, name: v.volume });
				row = {
					...row,
					targetCreated: [
						...row.targetCreated,
						{ pool: v.pool, volume: v.volume },
					],
				};
				deps.originals.update(p.uuid, { targetCreated: row.targetCreated });
				await onSide(env, to, () =>
					to.vm.createVolume(
						v.pool as never,
						v.volume,
						Math.max(read.bytes, 1),
						"raw",
						{ sparse: true },
					),
				);
				const hasher = hashing((n) => {
					done += n;
					sentBytes += n;
					told(`Copying ${v.volume}`);
				}, read.bytes);
				sending = hasher;
				unwatch = watched(
					read.stream,
					limits,
					read.bytes,
					hasher.lastAt,
					`${from.label} (the disk ${v.volume})`,
				);
				pipeline(read.stream, hasher.stream, () => {});
				const started = now();
				// the empty parts of the disk are left out: the new volume is empty and takes no room for them (and the wire carries none)
				const sparse = await writeSparse(
					to.vm,
					v.pool as never,
					v.volume,
					hasher.stream,
					{ signal: ctx.signal },
				);
				ctx.log(
					`${v.volume}: ${formatSize(sparse.written)} of ${formatSize(sparse.bytes)} written, the empty parts left out`,
				);
				sentMs += Math.max(1, now() - started);
				unwatch();
				if (hasher.count() !== read.bytes)
					throw new NeoError(
						"INTERNAL",
						`${v.volume} was copied as ${hasher.count()} of ${read.bytes} bytes`,
					);
				await left.mark(
					{ kind: "volume", pool: v.pool, name: v.volume },
					to.vm,
				);
				// read back on the target and compared with what was sent
				ctx.signal.throwIfAborted();
				const back = await onSide(env, to, () =>
					to.vm.readVolume(v.pool as never, v.volume, { signal: ctx.signal }),
				);
				backStream = back.stream;
				back.stream.on("error", () => {});
				const checking = hashing((n) => {
					if (remote) done += n;
					told(`Checking ${v.volume}`);
				}, read.bytes);
				unwatch = watched(
					back.stream,
					limits,
					read.bytes,
					checking.lastAt,
					`${to.label} (reading ${v.volume} back)`,
				);
				await pipelineDone(
					back.stream,
					checking.stream,
					new Writable({ write: (_chunk, _enc, done) => done() }),
				);
				unwatch();
				if (
					back.bytes !== read.bytes ||
					checking.count() !== read.bytes ||
					checking.digest() !== hasher.digest()
				)
					throw new NeoError(
						"INTERNAL",
						`The copy of ${v.volume} on ${to.label} is not the same as the original (checksum), so the move was stopped`,
					);
				actual.push({ ...v, bytes: read.bytes });
				told(`Copied ${v.volume}`, true);
			} finally {
				// Every stream ends on every path: a source that nobody reads any more would hold its child process (box 1) or a
				// connection slot of the agent (box 2) for ever.
				unwatch();
				read.stream.destroy();
				sending?.stream.destroy();
				backStream?.destroy();
			}
		}
		row = { ...row, volumes: actual };
		deps.originals.update(p.uuid, { volumes: actual });
		if (sentMs > 0)
			deps.rememberSpeed(p.from, p.to, sentBytes / (sentMs / 1000));
		step("Copy the disks", "done");
		ctx.signal.throwIfAborted();

		// ---- 3. UEFI variables and TPM state ----
		step("UEFI and TPM state", "running");
		ctx.progress(91, "Copying the UEFI variables and the TPM state");
		const firmware = await onSide(env, from, () =>
			readFirmware(from, p.name, p.uuid),
		);
		// On disk before the stage: whoever finishes or undoes this move, also after a restart, knows what was there before it.
		row = { ...row, firmwareBefore: await targetFirmware(env, forFirmware) };
		deps.originals.update(p.uuid, { firmwareBefore: row.firmwareBefore });
		// What is copied and what the copy's disks look like now: whoever takes the move back tells a copy that lost nothing from the
		// only one (`onlyOnTarget`, `copyWrote` in move-ops).
		const disks: Record<string, string> = {};
		for (const v of volumes) {
			const seen = await onSide(env, to, () =>
				volumePicture(to.vm, v.pool, v.volume),
			);
			if (seen !== null) disks[`${v.pool}/${v.volume}`] = seen;
		}
		deps.originals.setFacts(p.uuid, {
			original: fingerprintOf(firmware),
			disks,
		});
		await stageFirmware(env, to, p.name, p.uuid, firmware);
		step("UEFI and TPM state", "done");
		ctx.signal.throwIfAborted();

		// ---- 4. switch over ----
		step("Switch over", "running");
		ctx.progress(94, "Switching over");
		// nothing has started or written to the machine meanwhile
		const last = await onSide(env, from, () => from.vm.get(p.name));
		if (last?.state !== "stopped" || (await seen()) !== before)
			throw new NeoError(
				"CONFLICT",
				`${p.name} was started while its disks were copied, so the copy is not of its last state; the move ends`,
			);
		const xml = await onSide(env, from, () => from.vm.dumpXml(p.name));
		assertAllMoves(xml);
		if (untrusted) {
			// What box 1 defines comes from a box that is not trusted: the definition and every copied disk are checked here, on box 1,
			// before the original is given up.
			await assertDefinitionAllowed(env, to, xml, from, identity);
			await assertDisksSelfContained(to, xml);
		}
		row = { ...row, xml };
		// Both boxes say that what was written is on their disks before anything is given up: a copy torn by a power cut right after the
		// retire would otherwise be the only machine. A box that cannot say so ends the move here, before the retire.
		await flushBoth(env, sentBytes, deps.flushWaitMs);
		ctx.signal.throwIfAborted();
		// On disk before the retire: a row that a power cut takes back would leave a machine that is on no box and no definition of it.
		deps.originals.update(p.uuid, { xml, state: "moving" });
		// The point of no return of the target's disks: from here on they are the machine's, not leftovers that a sweep may remove.
		for (const v of volumes)
			left.clear({ kind: "volume", pool: v.pool, name: v.volume });
		ctx.signal.throwIfAborted();
		// From here the move finishes whatever is asked: a cancel would only be shown as "Cancelled" while the machine arrives.
		ctx.uncancellable?.(
			"The move has passed the point where it can be taken back; it is being finished now",
		);
		ctx.log("From here on the move is finished; a cancel is refused");
		let retiredXml: string | null = null;
		retireStarted = true;
		try {
			retiredXml = (await from.vm.retire(p.name)).xml;
		} catch (error) {
			// An answer that never came: the box says whether the machine is still defined on it.
			const still = await onSide(env, from, () => from.vm.get(p.name));
			if (still) throw error;
		}
		if (retiredXml !== null) {
			if (untrusted)
				await assertDefinitionAllowed(env, to, retiredXml, from, identity);
			row = { ...row, xml: retiredXml };
			deps.originals.update(p.uuid, { xml: retiredXml });
		}
		const forTarget = definitionToSend(row.xml);
		try {
			await to.vm.defineXml(forTarget, "create");
		} catch (error) {
			if (!(await machineThere(env, to, row))) throw error;
		}
		// A failure here (or a cut) is undone by `undoMove` (`revert`): the helper does not roll a failed commit back itself.
		await commitFirmware(env, to, p.name, p.uuid, row.firmwareBefore);
		await finishMove(env, row);
		row = { ...row, state: "kept" };
		step("Switch over", "done");
	} catch (error) {
		// A failure at any step: by what the boxes say, the machine ends up defined on exactly one of them.
		ctx.log(`The move failed: ${error instanceof Error ? error.message : "?"}`);
		step(current, "failed");
		const shutdownRefused =
			error instanceof NeoError &&
			error.code === "CONFLICT" &&
			/did not shut down/.test(error.message);
		if (shutdownRefused) {
			// it keeps running: the move ends before anything was touched
			deps.originals.remove(p.uuid);
			throw error;
		}
		// Until the original is retired no definition of this machine can exist on the other box: the owner's machine is started at once,
		// without waiting for that box, and what the move made there is cleaned up when it answers. After the retire it is not certain
		// (the machine may be defined over there): the undo asks first, and a machine that cannot be told about stays off, and says so.
		const early = !retireStarted;
		const off =
			early && row.startAfter ? await startOriginalNow(env, row) : null;
		let undoFailed: string | null = null;
		let refused = false;
		const undone = await undoMove(env, row, { start: !early }).catch(
			(undoError) => {
				undoFailed = undoError instanceof Error ? undoError.message : "?";
				refused = undoError instanceof LastCopyError;
				ctx.log(
					`The move could not be taken back yet: ${undoFailed}. It is finished when the boxes are back (the original is kept)`,
				);
				return null;
			},
		);
		const left =
			undoFailed === null
				? undone === "restored"
					? // (no copy is left on the other box then, so these are the two ways on)
						off &&
						`${off}. Restore its last backup, or start it if new, empty files are all right`
					: `${p.name} stays on ${to.label}: it was started or written to there. The original is kept`
				: refused
					? undoFailed
					: early
						? `${p.name} was never taken out of ${from.label}; what the move made on ${to.label} is cleaned up when it answers`
						: row.startAfter
							? `${p.name} stays off: neod could not tell whether it can run on ${from.label} (${undoFailed}), and does not start it on a guess. The original is kept`
							: `The move is not taken back yet (${undoFailed}); the original is kept`;
		// a job's message is cut at 500: what the owner has to do is at the end, so the error gives way
		if (left !== null && error instanceof NeoError)
			throw new NeoError(
				error.code,
				`${error.message.slice(0, Math.max(80, 498 - left.length))}. ${left}`.slice(
					0,
					500,
				),
			);
		throw error;
	}

	// ---- 5. start ----
	const warnings: string[] = [];
	let address: string | null = null;
	if (wasRunning) {
		step("Start", "running");
		ctx.progress(97, `Starting ${p.name} on ${to.label}`);
		try {
			const target = await machineThere(env, to, row);
			await onSide(env, to, () => to.vm.power(target?.name ?? p.name, "start"));
			const until = now() + (deps.addressWaitMs ?? ADDRESS_WAIT_MS);
			const wait =
				deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
			for (;;) {
				address = (await to.vm.addresses(p.name).catch(() => null))?.ip ?? null;
				if (address || now() >= until) break;
				await wait(2000);
			}
			if (!address)
				warnings.push(
					`${p.name} started on ${to.label}, but it has not told its address yet`,
				);
		} catch (error) {
			warnings.push(
				`${p.name} was moved but did not start on ${to.label}: ${error instanceof Error ? error.message : "?"}. The original is kept: you can go back`,
			);
		}
		step("Start", "done");
	} else step("Start", "done");
	ctx.progress(100, `${p.name} is on ${to.label}`);
	return {
		name: p.name,
		uuid: p.uuid,
		from: p.from,
		to: p.to,
		started: wasRunning && warnings.length === 0,
		...(address ? { address } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

export function createMachineMoveJob(getDeps: () => MoveJobDeps) {
	return defineJob({
		kind: "machine.move",
		params: MachineMoveParams,
		steps: (p) => stepLabels(p),
		target: (p) => p.name,
		inProcess: true,
		stopTimeoutSec: 600,
		boxes: (p) => [...boxesOf({ box: p.from }), ...boxesOf({ box: p.to })],
		run: claimed(getDeps, moveMachine),
	});
}

async function moveBack(
	ctx: JobContext<MachineMoveBackParams>,
	deps: MoveJobDeps,
): Promise<Record<string, unknown>> {
	const row = deps.originals.byName(ctx.params.name);
	if (!row || row.uuid !== ctx.params.uuid || row.state !== "kept")
		throw new NeoError(
			"CONFLICT",
			`${ctx.params.name} has no original that is ready to go back to`,
		);
	const { from, to } = sidesOf(ctx, deps, row.fromBox, row.toBox);
	const env: MoveEnv = {
		originals: deps.originals,
		from,
		to,
		awayWait: deps.awayWait,
		log: (line) => ctx.log(line),
		sleep: deps.sleep,
	};
	ctx.step(0, "running");
	ctx.progress(10, `Going back to ${from.label}`);
	const result = await goBack(env, row, {
		signal: ctx.signal,
		waitMs: deps.shutdownWaitMs,
		// From the deletion of the copy on, a cancel would only be shown as "Cancelled" while the original comes back
		beforeDelete: () =>
			ctx.uncancellable?.(
				"The copy is being deleted and the original brought back; it is being finished now",
			),
	});
	for (const i of [0, 1, 2]) ctx.step(i, "done");
	ctx.progress(100, `${row.name} is on ${from.label} again`);
	return {
		name: row.name,
		uuid: row.uuid,
		box: row.fromBox,
		started: result.started,
		...(result.kept ? { kept: result.kept } : {}),
		...(result.stay ? { stay: true } : {}),
	};
}

/** Going back: the copy on the target is deleted and the original is defined again; what was written since the move is lost. */
export function createMachineMoveBackJob(getDeps: () => MoveJobDeps) {
	return defineJob({
		kind: "machine.moveback",
		params: MachineMoveBackParams,
		steps: () => [
			"Shut down the copy",
			"Delete the copy",
			"Bring the original back",
		],
		target: (p) => p.name,
		inProcess: true,
		stopTimeoutSec: 600,
		run: claimed(getDeps, moveBack),
	});
}
