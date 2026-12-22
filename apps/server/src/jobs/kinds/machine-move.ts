import { createHash } from "node:crypto";
import { pipeline, Transform, Writable } from "node:stream";
import { pipeline as pipelineDone } from "node:stream/promises";
import { editDomain } from "@neo/host";
import {
	type BoxId,
	MachineMoveBackParams,
	MachineMoveParams,
	NeoError,
	type OriginalVolume,
} from "@neo/shared";
import { diskCopyBytes } from "../../machines/move.js";
import {
	commitFirmware,
	finishMove,
	goBack,
	type MoveEnv,
	type MoveSide,
	machineThere,
	onSide,
	readFirmware,
	removeTargetVolumes,
	settleFirmware,
	shutDownClean,
	stageFirmware,
	undoMove,
} from "../../machines/move-ops.js";
import { writeSparse } from "../../machines/move-sparse.js";
import type { OriginalRow, OriginalStore } from "../../machines/originals.js";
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
	boxLabel(box: BoxId): string;
	/** Remembers the speed that was measured, for the estimate of the next move. */
	rememberSpeed(from: BoxId, to: BoxId, bytesPerSecond: number): void;
	awayWait?: AwayWait;
	shutdownWaitMs?: number;
	shutdownPollMs?: number;
	addressWaitMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

/** How often the copy tells how far it is. */
const PROGRESS_MS = 500;
const ADDRESS_WAIT_MS = 2 * 60_000;

const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`;
const mbs = (bytesPerSecond: number) =>
	`${Math.round(bytesPerSecond / 2 ** 20)} MB/s`;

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

/** A stream that passes its bytes on, hashes them and counts them. */
function hashing(onBytes: (n: number) => void) {
	const hash = createHash("sha256");
	let bytes = 0;
	const stream = new Transform({
		transform(chunk: Buffer, _enc, done) {
			hash.update(chunk);
			bytes += chunk.length;
			onBytes(chunk.length);
			done(null, chunk);
		},
	});
	return { stream, digest: () => hash.digest("hex"), count: () => bytes };
}

export function createMachineMoveJob(getDeps: () => MoveJobDeps) {
	return defineJob({
		kind: "machine.move",
		params: MachineMoveParams,
		steps: (p) => [
			"Shut down",
			...(p.backup ? ["Back up"] : []),
			"Copy the disks",
			"UEFI and TPM state",
			"Switch over",
			"Start",
		],
		target: (p) => p.name,
		inProcess: true,
		stopTimeoutSec: 600,
		boxes: (p) => [...boxesOf({ box: p.from }), ...boxesOf({ box: p.to })],
		async run(ctx: JobContext<MachineMoveParams>) {
			const deps = getDeps();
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
			const stepOf = (label: string) => {
				const labels = [
					"Shut down",
					...(p.backup ? ["Back up"] : []),
					"Copy the disks",
					"UEFI and TPM state",
					"Switch over",
					"Start",
				];
				return labels.indexOf(label);
			};
			let current = "Shut down";
			const step = (label: string, state: "running" | "done" | "failed") => {
				if (state === "running") current = label;
				ctx.step(stepOf(label), state);
			};
			const now = deps.now ?? Date.now;

			const detail = await from.vm.get(p.name);
			if (!detail || detail.id !== p.uuid)
				throw new NeoError(
					"NOT_FOUND",
					`${p.name} is not on ${from.label} any more`,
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
			/** Set once the machine was shut down: from then on a failure starts it again. */
			let stoppedByUs = false;
			try {
				// ---- 0. shut down ----
				step("Shut down", "running");
				ctx.progress(1, `Shutting down ${p.name}`);
				if (wasRunning) {
					await shutDownClean(env, from, p.name, {
						waitMs: deps.shutdownWaitMs,
						pollMs: deps.shutdownPollMs,
						signal: ctx.signal,
					});
					stoppedByUs = true;
				}
				step("Shut down", "done");
				ctx.signal.throwIfAborted();
				const seen = async () =>
					(
						await Promise.all(
							volumes.map((v) =>
								onSide(env, from, () =>
									volumePicture(from.vm, v.pool, v.volume),
								),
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
					const ended = await deps.waitJob(started.jobId);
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
						`${label}: ${gb(Math.min(done, totals))} of ${gb(totals)}${speed > 0 ? `, ${mbs(speed)}` : ""}`,
					);
				};
				const actual: OriginalVolume[] = [];
				for (const v of volumes) {
					ctx.signal.throwIfAborted();
					const read = await onSide(env, from, () =>
						from.vm.readVolume(v.pool as never, v.volume, {
							signal: ctx.signal,
						}),
					);
					// a stream that is stopped (the job is cancelled) ends with the reason: nobody is left to listen, and that is no failure
					read.stream.on("error", () => {});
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
					const sending = hashing((n) => {
						done += n;
						sentBytes += n;
						told(`Copying ${v.volume}`);
					});
					pipeline(read.stream, sending.stream, () => {});
					const started = now();
					// the empty parts of the disk are left out: the new volume is empty and takes no room for them (and the wire carries none)
					const sparse = await writeSparse(
						to.vm,
						v.pool as never,
						v.volume,
						sending.stream,
						{ signal: ctx.signal },
					);
					ctx.log(
						`${v.volume}: ${gb(sparse.written)} of ${gb(sparse.bytes)} written, the empty parts left out`,
					);
					sentMs += Math.max(1, now() - started);
					if (sending.count() !== read.bytes)
						throw new NeoError(
							"INTERNAL",
							`${v.volume} was copied as ${sending.count()} of ${read.bytes} bytes`,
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
					back.stream.on("error", () => {});
					const checking = hashing((n) => {
						if (remote) done += n;
						told(`Checking ${v.volume}`);
					});
					await pipelineDone(
						back.stream,
						checking.stream,
						new Writable({ write: (_chunk, _enc, done) => done() }),
					);
					if (
						back.bytes !== read.bytes ||
						checking.count() !== read.bytes ||
						checking.digest() !== sending.digest()
					)
						throw new NeoError(
							"INTERNAL",
							`The copy of ${v.volume} on ${to.label} is not the same as the original (checksum), so the move was stopped`,
						);
					actual.push({ ...v, bytes: read.bytes });
					told(`Copied ${v.volume}`, true);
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
				const firmware = await readFirmware(from, p.name, p.uuid);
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
				row = { ...row, xml };
				deps.originals.update(p.uuid, { xml, state: "moving" });
				// The point of no return of the target's disks: from here on they are the machine's, not leftovers that a sweep may remove.
				for (const v of volumes)
					left.clear({ kind: "volume", pool: v.pool, name: v.volume });
				ctx.signal.throwIfAborted();
				try {
					const retiredNow = await from.vm.retire(p.name);
					row = { ...row, xml: retiredNow.xml };
					deps.originals.update(p.uuid, { xml: retiredNow.xml });
				} catch (error) {
					// An answer that never came: the box says whether the machine is still defined on it.
					const still = await onSide(env, from, () => from.vm.get(p.name));
					if (still) throw error;
				}
				const forTarget = editDomain(row.xml, (doc) => doc.ejectCdroms());
				try {
					await to.vm.defineXml(forTarget, "create");
				} catch (error) {
					if (!(await machineThere(env, to, row))) throw error;
				}
				await commitFirmware(env, to, p.name, p.uuid);
				await finishMove(env, row);
				row = { ...row, state: "kept" };
				step("Switch over", "done");
			} catch (error) {
				// A failure at any step: by what the boxes say, the machine ends up defined on exactly one of them.
				ctx.log(
					`The move failed: ${error instanceof Error ? error.message : "?"}`,
				);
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
				await undoMove(env, row, { start: true }).catch((undoError) => {
					ctx.log(
						`The move could not be taken back yet: ${undoError instanceof Error ? undoError.message : "?"}. It is finished when the boxes are back (the original is kept)`,
					);
				});
				throw error;
			}

			// ---- 5. start ----
			const warnings: string[] = [];
			let address: string | null = null;
			if (wasRunning) {
				step("Start", "running");
				ctx.progress(97, `Starting ${p.name} on ${to.label}`);
				try {
					await onSide(env, to, () => to.vm.power(p.name, "start"));
					const until = now() + (deps.addressWaitMs ?? ADDRESS_WAIT_MS);
					const wait =
						deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
					for (;;) {
						address =
							(await to.vm.addresses(p.name).catch(() => null))?.ip ?? null;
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
		},
	});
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
		async run(ctx: JobContext<MachineMoveBackParams>) {
			const deps = getDeps();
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
			});
			for (const i of [0, 1, 2]) ctx.step(i, "done");
			ctx.progress(100, `${row.name} is on ${from.label} again`);
			return {
				name: row.name,
				uuid: row.uuid,
				box: row.fromBox,
				started: result.started,
			};
		},
	});
}
