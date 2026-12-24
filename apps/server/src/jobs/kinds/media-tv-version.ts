import { lstat, readdir, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { MEDIA_LABEL_FILTER } from "@neo/host";
import { StackName } from "@neo/shared";
import { z } from "zod";
import { assertNoLink } from "../../media/binds.js";
import type { MediaDeps } from "../../media/context.js";
import { droppedSubtitles, tvVersionArgs } from "../../media/ffmpeg-args.js";
import {
	isProgressLine,
	ProgressParser,
	timeLeftText,
} from "../../media/ffmpeg-progress.js";
import { stemOf, tvTargetName } from "../../media/folders.js";
import type { MediaProbe } from "../../media/probe.js";
import {
	type MediaRunBase,
	probeFile,
	runFfmpeg,
	runMv,
	runRm,
} from "../../media/run.js";
import { MEDIA_ACTIVE, type MediaRow } from "../../media/store.js";
import { type Verdict, verdictOf } from "../../media/tv-profile.js";
import { checkOutput } from "../../media/verify.js";
import { defineJob } from "../service.js";

// `media.tv-version`: one job runs the queue of a stack (docs/superpowers/specs/2026-11-27-tv-versions-design.md, "The conversion
// job"; the plan's lead decision replaces "one job per movie"). It takes the oldest queued row, converts it in a one-off container
// of the stack's own Jellyfin image (as the service's user, one read-write folder at /work, no network) into
// `.<name>.part`, checks the result and renames it, and goes on until nothing is queued. Stop ends the current movie (its .part is
// removed, the row goes back to "needs") and clears the rest of the queue.

export const MediaTvVersionParams = z.strictObject({ stack: StackName });
export type MediaTvVersionParams = z.infer<typeof MediaTvVersionParams>;

const LOG_LINES = 200;
/** Free space a conversion needs, as a multiple of the movie's size. */
const SPACE_FACTOR = { audio: 1.2, video: 2 } as const;

const message = (e: unknown): string =>
	e instanceof Error ? e.message : String(e);

const GB = 1024 ** 3;
const gb = (bytes: number) =>
	`${(bytes / GB).toFixed(bytes < 10 * GB ? 1 : 0)} GB`;

/** The shortest time between two progress reports of a job (a report is a job-row write and a notification). */
const PROGRESS_EVERY_MS = 2000;

/** A conversion that ended without a TV version: the row says why, the queue goes on. */
class RowFailure extends Error {}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

async function freeBytes(deps: MediaDeps, dir: string): Promise<number> {
	if (deps.freeBytes) return deps.freeBytes(dir);
	const s = await statfs(dir);
	return Number(s.bavail) * Number(s.bsize);
}

/** The folder of a row's movie and the name of the `.part` file a conversion of it writes there. */
async function partOf(
	row: MediaRow,
): Promise<{ folderHost: string; partName: string }> {
	const folderHost = dirname(join(row.bindHost, row.relPath));
	const target = tvTargetName(
		basename(row.relPath),
		basename(folderHost),
		await readdir(folderHost).catch(() => []),
	);
	return { folderHost, partName: `.${target}.part` };
}

/** The answer of `within` when the time ran out. */
const TIMED_OUT = Symbol("timed out");

/** `p`'s answer, or TIMED_OUT after `ms` (a call on a hung NFS mount never returns, so nothing may wait on it without this). */
async function within<T>(
	p: Promise<T>,
	ms: number,
): Promise<T | typeof TIMED_OUT> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			p,
			new Promise<typeof TIMED_OUT>((resolve) => {
				timer = setTimeout(() => resolve(TIMED_OUT), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Removes the `.part` file an earlier conversion of neo left behind (a neo that stopped or restarted mid-conversion; spec: "Stop,
 * failure or a neo restart deletes the .part"). Only a regular file with that name, in a folder of the stack that holds no link,
 * and only when the row's `part_job` is a conversion job of neo's (the same ownership check as a retry): a file from something
 * else is never touched. The delete runs in a container like every other write.
 *
 * The row is read again right before the delete and before `part_job` is cleared: a row that became active, or whose `part_job`
 * changed, belongs to a conversion that started meanwhile and is left alone. `part_job` is cleared only after a confirmed delete,
 * or after the `.part` is confirmed gone: the folder lists without it while the movie itself is visible (an empty mount point of
 * a share that is not there shows neither). Anything that cannot be confirmed keeps the ownership record for a later sweep.
 */
async function removeLeftoverPart(
	deps: MediaDeps,
	row: MediaRow,
): Promise<void> {
	if (!row.partJob || !deps.isOwnConversionJob(row.partJob)) return;
	/** The row as it was seen, still unclaimed by a conversion. */
	const unchanged = (): boolean => {
		const now = deps.store.get(row.id);
		return (
			now !== null &&
			now.partJob === row.partJob &&
			!MEDIA_ACTIVE.includes(now.status)
		);
	};
	if (!unchanged()) return;
	const svc = await deps.serviceOf(row.stack);
	if (!svc || !svc.mediaBinds.some((b) => b.host === row.bindHost)) return;
	const dirRel = dirname(row.relPath);
	try {
		if (dirRel !== ".") await assertNoLink(row.bindHost, dirRel);
		await lstat(row.bindHost);
	} catch {
		return;
	}
	const { folderHost, partName } = await partOf(row);
	const partPath = join(folderHost, partName);
	let st: Awaited<ReturnType<typeof lstat>> | null = null;
	try {
		st = await lstat(partPath);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") return;
	}
	if (!st) {
		// gone, if the folder is really there and shows the movie: a share that is not mounted shows neither
		if (!(await exists(join(row.bindHost, row.relPath)))) return;
		if (unchanged()) deps.store.update(row.id, { partJob: null });
		return;
	}
	if (!st.isFile()) return;
	if (!unchanged()) return;
	await runRm(
		{ docker: deps.docker, image: svc.image, user: svc.user, jobId: null },
		folderHost,
		partName,
	);
	if (!(await exists(partPath)) && unchanged())
		deps.store.update(row.id, { partJob: null });
}

/**
 * Start-up, the part that neo waits for: rows left queued or converting by a stopped neo go back to "needs", and containers left
 * over are removed (first, so no ffmpeg still writes). Never touches the NAS.
 */
export async function sweepMedia(
	deps: MediaDeps,
	onError?: (error: unknown) => void,
): Promise<void> {
	deps.store.resetActive();
	await deps.docker.removeLabelled(MEDIA_LABEL_FILTER).catch(onError);
}

/** How long a share may take to answer, and a row's delete to finish, before the sweep leaves it for a later one. */
const SWEEP_BOUND_MS = 10_000;

/**
 * The `.part` files of neo's own conversions are deleted (owner decision: a restart deletes them). Runs in the background after
 * start-up (nothing awaits it), only for shares that are mounted and answer within a bound. A share that is down, a row that does
 * not finish in time, or a delete that fails keeps its `part_job` and is tried again at the next start or the next scan.
 */
export async function sweepParts(
	deps: MediaDeps,
	boundMs = SWEEP_BOUND_MS,
): Promise<void> {
	const ready = new Map<string, Promise<boolean>>();
	const isReady = (host: string): Promise<boolean> => {
		let p = ready.get(host);
		if (!p) {
			p = deps.shareReady
				? within(
						deps.shareReady(host).catch(() => false),
						boundMs,
					).then((r) => r === true)
				: Promise.resolve(true);
			ready.set(host, p);
		}
		return p;
	};
	for (const row of deps.store.withPart()) {
		if (!(await isReady(row.bindHost))) continue;
		await within(
			removeLeftoverPart(deps, row).catch(() => undefined),
			boundMs,
		);
	}
}

export function createMediaTvVersionJob(getDeps: () => MediaDeps) {
	return defineJob({
		kind: "media.tv-version",
		params: MediaTvVersionParams,
		inProcess: true,
		steps: () => ["Convert the queue"],
		target: (p) => p.stack,
		stopTimeoutSec: 30,
		run: async (ctx) => {
			const deps = getDeps();
			const stack = ctx.params.stack;
			// a Stop is final for the job's state at once, but its cleanup runs on: a Convert for the stack waits until it is over
			const winding = () => deps.winding?.add(stack);
			ctx.signal.addEventListener("abort", winding, { once: true });
			if (ctx.signal.aborted) winding();
			try {
				await deps.leftoversGone?.();
				const svc = await deps.serviceOf(stack);
				if (!svc) throw new Error(`${stack} has no Jellyfin service`);
				const base: MediaRunBase = {
					docker: deps.docker,
					image: svc.image,
					user: svc.user,
					jobId: ctx.id,
					signal: ctx.signal,
				};
				// cleanup must outlive the Stop that asks for it
				const { signal: _stop, ...cleanBase } = base;
				const hosts = new Set(svc.mediaBinds.map((b) => b.host));

				const tally = { done: 0, failed: 0, skipped: 0 };
				let ownPart = false;
				ctx.step(0, "running");

				const convert = async (row: MediaRow): Promise<"done" | "skipped"> => {
					if (!hosts.has(row.bindHost))
						throw new RowFailure(
							"the movie is not in a media folder of the stack",
						);
					const srcPath = join(row.bindHost, row.relPath);
					if (!(await exists(srcPath)))
						throw new RowFailure("the movie is gone");
					try {
						await assertNoLink(row.bindHost, row.relPath);
					} catch (e) {
						throw new RowFailure(`the movie cannot be used: ${message(e)}`);
					}
					const folderHost = dirname(srcPath);
					const srcName = basename(row.relPath);
					const title = stemOf(srcName);
					let probe: MediaProbe = row.probe;
					let verdict: Verdict = row.verdict;

					// the file may have changed since the scan
					let st: Awaited<ReturnType<typeof lstat>>;
					try {
						st = await lstat(srcPath);
					} catch {
						throw new RowFailure("the movie is gone");
					}
					if (st.size !== row.size || Math.floor(st.mtimeMs) !== row.mtimeMs) {
						try {
							probe = await probeFile(base, row.bindHost, row.relPath);
						} catch (e) {
							throw new RowFailure(
								`the movie changed and cannot be read: ${message(e)}`,
							);
						}
						verdict = verdictOf(probe, undefined, srcName);
						deps.store.update(row.id, {
							size: st.size,
							mtimeMs: Math.floor(st.mtimeMs),
							probe,
							verdict,
						});
					}
					if (verdict.kind === "plays" || verdict.kind === "refused") {
						deps.store.update(row.id, {
							status: verdict.kind === "plays" ? "plays" : "refused",
							progress: null,
							queuedAt: null,
							statusDetail: null,
						});
						ctx.log(`${title}: skipped, it is now judged "${verdict.kind}"`);
						return "skipped";
					}

					const names = await readdir(folderHost);
					const target = tvTargetName(srcName, basename(folderHost), names);
					const partName = `.${target}.part`;
					const targetPath = join(folderHost, target);
					const partPath = join(folderHost, partName);
					if (names.includes(target)) {
						deps.store.update(row.id, {
							status: "done",
							progress: null,
							queuedAt: null,
							statusDetail: null,
						});
						ctx.log(`${title}: ${target} already exists`);
						return "skipped";
					}

					const need = Math.ceil(st.size * SPACE_FACTOR[verdict.kind]);
					const free = await freeBytes(deps, folderHost);
					if (free < need)
						throw new RowFailure(
							`not enough free space: ${gb(need)} needed, ${gb(free)} free`,
						);
					if (verdict.kind === "video" && svc.devices.length === 0)
						throw new RowFailure("the Jellyfin service passes no GPU device");

					if (await exists(partPath)) {
						if (row.partJob && deps.isOwnConversionJob(row.partJob)) {
							await runRm(cleanBase, folderHost, partName).catch((e) => {
								throw new RowFailure(
									`the .part file of an earlier attempt cannot be removed: ${message(e)}`,
								);
							});
						} else {
							throw new RowFailure(
								"a .part file from something else is in the way",
							);
						}
					}

					// from here on a .part file in the folder is this job's own
					ownPart = true;
					deps.store.update(row.id, {
						status: "converting",
						progress: 0,
						statusDetail: null,
						partJob: ctx.id,
					});

					const args = tvVersionArgs({
						probe,
						verdict,
						inPath: `/work/${srcName}`,
						outPath: `/work/${partName}`,
						encoder: {
							kind: "vaapi",
							// VA-API opens a render node, not card0
							device:
								svc.devices.find((d) => /\/renderD\d+$/.test(d)) ??
								svc.devices[0] ??
								"/dev/dri/renderD128",
						},
					});
					for (const d of droppedSubtitles(probe))
						ctx.log(
							`${title}: subtitle track ${d.n + 1} (${d.codec}) is left out of the TV version, Matroska cannot hold it; the movie keeps it`,
						);
					const parser = new ProgressParser();
					const tail: string[] = [];
					let lastPercent = -1;
					let lastReport = 0;
					const onLine = (line: string) => {
						if (!isProgressLine(line)) {
							tail.push(line);
							if (tail.length > LOG_LINES) tail.shift();
							return;
						}
						const snap = parser.feed(line);
						if (!snap) return;
						const fraction = Math.min(1, snap.outTimeSec / probe.durationSec);
						const percent = Math.floor(fraction * 100);
						const left = timeLeftText(snap, probe.durationSec);
						// ffmpeg reports about twice a second and every report is a job-row write and a notification, for
						// hours: one per PROGRESS_EVERY_MS, and at once when the percentage moves
						const now = Date.now();
						if (
							percent !== lastPercent ||
							now - lastReport >= PROGRESS_EVERY_MS
						) {
							lastReport = now;
							ctx.progress(
								percent,
								`${title}: ${percent} %${snap.fps ? `, ${Math.round(snap.fps)} fps` : ""}${left ? `, ${left}` : ""}`,
							);
						}
						if (percent !== lastPercent) {
							lastPercent = percent;
							deps.store.update(row.id, { progress: fraction });
						}
					};

					let code: number;
					try {
						code = await runFfmpeg(base, folderHost, args, {
							gpu:
								verdict.kind === "video"
									? { devices: svc.devices, groupAdd: svc.groupAdd }
									: null,
							onLine,
						});
					} finally {
						for (const l of tail) ctx.log(l);
					}
					if (code !== 0)
						throw new RowFailure(
							`ffmpeg failed (exit ${code})${tail.length ? `: ${tail[tail.length - 1]}` : ""}`.slice(
								0,
								400,
							),
						);

					let out: MediaProbe;
					try {
						out = await probeFile(base, folderHost, partName);
					} catch (e) {
						throw new RowFailure(`the result cannot be read: ${message(e)}`);
					}
					const verified = checkOutput(probe, out, verdict);
					if (!verified.ok)
						throw new RowFailure(
							`the result failed the check: ${verified.reason}`,
						);

					try {
						await runMv(base, folderHost, partName, target);
					} catch (e) {
						throw new RowFailure(
							`the result could not be renamed: ${message(e)}`,
						);
					}
					if ((await exists(partPath)) || !(await exists(targetPath)))
						throw new RowFailure(
							"a file with the TV-version name appeared, the result was not renamed",
						);
					deps.store.update(row.id, {
						status: "done",
						progress: 1,
						statusDetail: null,
						partJob: null,
						queuedAt: null,
					});
					ctx.log(`${title}: ${target} is ready`);
					return "done";
				};

				/** Removes the .part of a row; keeps `partJob` when that did not work, so a later attempt may remove it. */
				const cleanPart = async (row: MediaRow): Promise<boolean> => {
					const { folderHost, partName } = await partOf(row);
					try {
						if (await exists(join(folderHost, partName)))
							await runRm(cleanBase, folderHost, partName);
						return true;
					} catch (e) {
						ctx.log(`${partName}: not removed (${message(e)})`);
						return false;
					}
				};

				for (;;) {
					if (ctx.signal.aborted) break;
					const row = deps.store.nextQueued(stack);
					if (!row) break;
					ownPart = false;
					try {
						const r = await convert(row);
						tally[r === "done" ? "done" : "skipped"] += 1;
					} catch (e) {
						const stopped = ctx.signal.aborted;
						if (stopped)
							await deps.docker
								// only this job's containers: a concurrent scan probe, move or delete keeps running
								.removeLabelled(MEDIA_LABEL_FILTER, ctx.id)
								.catch(() => 0);
						// only a .part this attempt started is removed: one from something else stays
						const removed = ownPart ? await cleanPart(row) : false;
						const started = ownPart;
						if (stopped) {
							deps.store.update(row.id, {
								status: "needs",
								progress: null,
								queuedAt: null,
								statusDetail: null,
								...(removed && started ? { partJob: null } : {}),
							});
							break;
						}
						const reason = e instanceof RowFailure ? e.message : message(e);
						deps.store.update(row.id, {
							status: "failed",
							progress: null,
							queuedAt: null,
							statusDetail: reason.slice(0, 500),
							...(removed && started ? { partJob: null } : {}),
						});
						ctx.log(`${stemOf(basename(row.relPath))}: failed (${reason})`);
						tally.failed += 1;
					}
				}
				// Stop clears the rest of the queue (and a row an interrupted attempt left converting)
				if (ctx.signal.aborted) deps.store.resetActive(stack);
				ctx.step(0, "done");
				return tally;
			} catch (e) {
				// A job that dies (no Jellyfin service at start, a database error, ...) must not leave rows queued for nobody:
				// they go back to "needs" with the reason, and nothing restarts the queue (wiring.ts).
				deps.store.resetActive(
					stack,
					`The conversion could not run: ${message(e)}`,
				);
				throw e;
			} finally {
				ctx.signal.removeEventListener("abort", winding);
				deps.winding?.delete(stack);
			}
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers it again with its dependencies (`media/wiring.ts`). */
export const mediaTvVersionJob = createMediaTvVersionJob(() => {
	throw new Error(
		"the TV-version conversion runs inside neo-server, with TV versions wired in",
	);
});
