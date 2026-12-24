import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type JobKind, type JobView, NeoError } from "@neo/shared";
import type { JobService } from "../jobs/service.js";
import { assertNoLink } from "./binds.js";
import type { MediaDeps } from "./context.js";
import {
	inOwnFolder,
	isTvVersionFile,
	stemOf,
	tvTargetName,
} from "./folders.js";
import { planRow } from "./plan-row.js";
import type { MediaProbe } from "./probe.js";
import { runRm } from "./run.js";
import { MEDIA_ACTIVE, type MediaRow, type MediaStatus } from "./store.js";
import { bitrateCaps, codecName } from "./tv-profile.js";

// The `media.*` router's service (docs/superpowers/specs/2026-11-27-tv-versions-design.md): what the TV versions tab shows and
// does. It reads the stored scan, queues conversions, starts the three jobs, and deletes a TV version.

export const MAX_IDS = 200;
/** A NAS reads about this fast: an audio fix copies the file. */
const COPY_BYTES_PER_SEC = 80 * 1024 * 1024;

export interface MediaServiceDeps extends MediaDeps {
	jobs: Pick<JobService, "start" | "list" | "cancel">;
}

export interface MediaRowView {
	id: string;
	title: string;
	/** The folder the movie is in, below its media folder ("" for the media folder itself). */
	folder: string;
	relPath: string;
	size: number;
	durationSec: number;
	video: string;
	hdr: string;
	audio: string[];
	verdict: { kind: "audio" | "video" | "refused" | "plays"; reasons: string[] };
	status: MediaStatus;
	detail: string | null;
	/** 0-1 while converting. */
	progress: number | null;
	/** The movie is not in a folder of its own (Jellyfin would list its TV version as a second movie). */
	loose: boolean;
	/** The bitrate cap cuts into this movie's quality (a video fix of a very high bitrate source). */
	capped: boolean;
}

export interface MediaListResult {
	rows: MediaRowView[];
	counts: {
		plays: number;
		audio: number;
		video: number;
		refused: number;
		done: number;
	};
	lastScan: number | null;
	scanJob: string | null;
	convertJob: string | null;
}

export type MovePreview =
	| {
			id: string;
			title: string;
			ok: true;
			targetDir: string;
			moves: { from: string; to: string }[];
	  }
	| { id: string; title: string; ok: false; reason: string };

const channelsText = (n: number): string =>
	n === 8
		? "7.1"
		: n === 6
			? "5.1"
			: n === 2
				? "stereo"
				: n === 1
					? "mono"
					: `${n} ch`;

function videoText(p: MediaProbe): string {
	const v = p.video;
	return v
		? `${v.width}x${v.height} ${codecName(v.codec)} ${v.bitDepth}-bit`
		: "no video";
}

function hdrText(p: MediaProbe): string {
	const v = p.video;
	if (!v) return "";
	const base = v.hdr === "hdr10" ? "HDR10" : v.hdr === "hlg" ? "HLG" : "SDR";
	return v.dv
		? `Dolby Vision ${v.dv.profile}${v.dv.compat !== null ? `.${v.dv.compat}` : ""} (${base})`
		: base;
}

const isActive = (j: JobView) => j.state === "queued" || j.state === "running";

export class MediaService {
	constructor(private readonly d: MediaServiceDeps) {}

	private async service(stack: string) {
		const svc = await this.d.serviceOf(stack);
		if (!svc)
			throw new NeoError("NOT_FOUND", `${stack} is not a Jellyfin stack`);
		return svc;
	}

	private activeJobs(kind: JobKind, stack?: string): JobView[] {
		return this.d.jobs
			.list({ active: true, kind })
			.filter(
				(j) => isActive(j) && (stack === undefined || j.target === stack),
			);
	}

	/** The rows of this stack among `ids`; an id that is not one of its rows is an error. */
	private rowsOf(stack: string, ids: string[]): MediaRow[] {
		const rows = this.d.store.getMany(stack, ids);
		if (rows.length !== new Set(ids).size)
			throw new NeoError(
				"NOT_FOUND",
				"Some of those movies are not in this stack's list",
			);
		return [...new Map(rows.map((r) => [r.id, r])).values()];
	}

	async supported(
		stack: string,
	): Promise<{ supported: boolean; reason?: string }> {
		const svc = await this.d.serviceOf(stack);
		if (!svc)
			return { supported: false, reason: "This stack has no Jellyfin service" };
		if (svc.mediaBinds.length === 0)
			return {
				supported: false,
				reason: "The Jellyfin service has no media folder",
			};
		if (svc.devices.length === 0)
			return {
				supported: false,
				reason: "The Jellyfin service passes no GPU device (/dev/dri) in",
			};
		return { supported: true };
	}

	async list(stack: string): Promise<MediaListResult> {
		await this.service(stack);
		const all = this.d.store.list(stack);
		// the names next to each movie, from the rows themselves: every video file of a folder has a row
		const namesIn = new Map<string, string[]>();
		const dirOf = (r: MediaRow) => `${r.bindHost}\0${dirname(r.relPath)}`;
		for (const r of all) {
			const key = dirOf(r);
			namesIn.set(key, [...(namesIn.get(key) ?? []), basename(r.relPath)]);
		}
		const counts = { plays: 0, audio: 0, video: 0, refused: 0, done: 0 };
		const rows: MediaRowView[] = [];
		for (const r of all) {
			if (r.status === "plays") {
				counts.plays += 1;
				continue;
			}
			if (r.status === "refused") counts.refused += 1;
			else if (r.status === "done") counts.done += 1;
			else if (r.verdict.kind === "audio") counts.audio += 1;
			else if (r.verdict.kind === "video") counts.video += 1;
			const rel = dirname(r.relPath);
			const folderPath = rel === "." ? "" : rel;
			const folderName = basename(
				folderPath === "" ? r.bindHost : join(r.bindHost, folderPath),
			);
			const name = basename(r.relPath);
			const v = r.probe.video;
			rows.push({
				id: r.id,
				title: stemOf(name),
				folder: folderPath,
				relPath: r.relPath,
				size: r.size,
				durationSec: r.probe.durationSec,
				video: videoText(r.probe),
				hdr: hdrText(r.probe),
				audio: r.probe.audio.map(
					(a) => `${codecName(a.codec)} ${channelsText(a.channels)}`,
				),
				verdict: {
					kind: r.verdict.kind,
					reasons: r.verdict.kind === "plays" ? [] : r.verdict.reasons,
				},
				status: r.status,
				detail: r.statusDetail,
				progress: r.progress,
				loose: !inOwnFolder(name, folderName, namesIn.get(dirOf(r)) ?? [name]),
				capped:
					r.verdict.kind === "video" && v !== null
						? bitrateCaps(v, r.probe.fileBitrate).capped
						: false,
			});
		}
		const scans = this.d.jobs
			.list({ kind: "media.scan" })
			.filter((j) => j.target === stack);
		const last = scans
			.filter((j) => j.state === "succeeded")
			.map((j) => j.updatedAt);
		return {
			rows,
			counts,
			lastScan: last.length ? Math.max(...last) : null,
			scanJob: this.activeJobs("media.scan", stack)[0]?.id ?? null,
			convertJob: this.activeJobs("media.tv-version", stack)[0]?.id ?? null,
		};
	}

	async scan(stack: string): Promise<{ jobId: string }> {
		const svc = await this.service(stack);
		if (svc.mediaBinds.length === 0)
			throw new NeoError("INVALID", "The Jellyfin service has no media folder");
		if (this.activeJobs("media.scan", stack).length > 0)
			throw new NeoError("CONFLICT", "A scan of this stack is already running");
		const job = await this.d.jobs.start("media.scan", { stack });
		return { jobId: job.id };
	}

	/** Queues movies for a TV version and starts the conversion job when none runs. */
	async convert(
		stack: string,
		ids: string[],
	): Promise<{ queued: number; jobId: string }> {
		await this.service(stack);
		const rows = this.rowsOf(stack, ids);
		for (const r of rows) {
			const what = `${stemOf(basename(r.relPath))}`;
			if (r.verdict.kind !== "audio" && r.verdict.kind !== "video")
				throw new NeoError(
					"INVALID",
					r.verdict.kind === "refused"
						? `${what} cannot get a TV version: ${r.verdict.reasons[0] ?? "refused"}`
						: `${what} plays directly, it needs no TV version`,
				);
			if (r.status !== "needs" && r.status !== "failed")
				throw new NeoError(
					"INVALID",
					r.status === "done"
						? `${what} has a TV version already`
						: `${what} is already queued`,
				);
		}
		if (this.d.winding?.has(stack))
			throw new NeoError(
				"CONFLICT",
				"The conversion is still stopping. Try again in a moment.",
			);
		const running = this.activeJobs("media.tv-version");
		const other = running.find((j) => j.target !== stack);
		if (other)
			throw new NeoError(
				"CONFLICT",
				`Another stack (${other.target}) is converting; one conversion runs at a time`,
			);
		this.d.store.queue(rows.map((r) => r.id));
		let jobId = running[0]?.id;
		if (!jobId) {
			try {
				jobId = (await this.d.jobs.start("media.tv-version", { stack })).id;
			} catch (e) {
				this.d.store.resetQueued(stack);
				throw e;
			}
		}
		return { queued: rows.length, jobId };
	}

	/** Stops the stack's running conversion (the job puts the movie and the rest of the queue back). The job ids it stopped. */
	async stop(stack: string): Promise<{ stopped: string[] }> {
		await this.service(stack);
		const jobs = this.activeJobs("media.tv-version", stack);
		for (const j of jobs) await this.d.jobs.cancel(j.id);
		return { stopped: jobs.map((j) => j.id) };
	}

	async estimate(
		stack: string,
		ids: string[],
	): Promise<{ id: string; seconds: number; bytes: number }[]> {
		await this.service(stack);
		return this.rowsOf(stack, ids).map((r) => {
			const v = r.probe.video;
			if (r.verdict.kind !== "video" || !v)
				return {
					id: r.id,
					bytes: r.size,
					seconds: Math.round(r.size / COPY_BYTES_PER_SEC),
				};
			const caps = bitrateCaps(v, r.probe.fileBitrate);
			const fourK = v.width > 1920 || v.height > 1080;
			return {
				id: r.id,
				bytes: Math.round((caps.targetBps * r.probe.durationSec) / 8),
				seconds: Math.round(r.probe.durationSec * (fourK ? 1.2 : 0.4)),
			};
		});
	}

	async movePreview(stack: string, ids: string[]): Promise<MovePreview[]> {
		const svc = await this.service(stack);
		const hosts = new Set(svc.mediaBinds.map((b) => b.host));
		const out: MovePreview[] = [];
		for (const r of this.rowsOf(stack, ids)) {
			const title = stemOf(basename(r.relPath));
			if (MEDIA_ACTIVE.includes(r.status)) {
				out.push({
					id: r.id,
					title,
					ok: false,
					reason: "it is queued or converting",
				});
				continue;
			}
			if (!hosts.has(r.bindHost)) {
				out.push({
					id: r.id,
					title,
					ok: false,
					reason: "it is not in a media folder of the stack",
				});
				continue;
			}
			const planned = await planRow(r);
			out.push(
				planned.ok
					? {
							id: r.id,
							title,
							ok: true,
							targetDir: planned.plan.targetDir,
							moves: planned.plan.moves,
						}
					: { id: r.id, title, ok: false, reason: planned.reason },
			);
		}
		return out;
	}

	async move(stack: string, ids: string[]): Promise<{ jobId: string }> {
		await this.service(stack);
		this.rowsOf(stack, ids);
		if (this.activeJobs("media.tidy", stack).length > 0)
			throw new NeoError("CONFLICT", "A move of this stack is already running");
		const job = await this.d.jobs.start("media.tidy", { stack, items: ids });
		return { jobId: job.id };
	}

	/** Removes the TV version of a movie (never a movie): only a regular file with the TV-version name next to it. */
	async deleteVersion(stack: string, id: string): Promise<void> {
		await this.d.leftoversGone?.();
		const svc = await this.service(stack);
		const [row] = this.rowsOf(stack, [id]);
		if (!row) throw new NeoError("NOT_FOUND", "No such movie");
		if (MEDIA_ACTIVE.includes(row.status))
			throw new NeoError("CONFLICT", "That movie is queued or converting");
		// a scan marks every movie that has a TV version "done": a row in another state has none that neo knows of, and a file
		// with the reserved name there is the owner's own
		if (row.status !== "done")
			throw new NeoError("INVALID", "That movie has no TV version");
		if (!svc.mediaBinds.some((b) => b.host === row.bindHost))
			throw new NeoError(
				"INVALID",
				"That movie is not in a media folder of the stack",
			);
		const folderHost = dirname(join(row.bindHost, row.relPath));
		const srcName = basename(row.relPath);
		try {
			await assertNoLink(row.bindHost, row.relPath);
		} catch (e) {
			throw new NeoError(
				"INVALID",
				`That movie cannot be used: ${e instanceof Error ? e.message : e}`,
			);
		}
		const names = await readdir(folderHost).catch(() => null);
		if (!names)
			throw new NeoError("NOT_FOUND", "The movie's folder cannot be read");
		const folderName = basename(folderHost);
		const target = tvTargetName(srcName, folderName, names);
		if (target === srcName || !isTvVersionFile(target, folderName, names))
			throw new NeoError("INVALID", "That is not a TV version name");
		const st = await lstat(join(folderHost, target)).catch(() => null);
		if (!st) throw new NeoError("NOT_FOUND", "That movie has no TV version");
		if (!st.isFile() || st.isSymbolicLink())
			throw new NeoError("INVALID", "The TV version is not a regular file");
		await runRm(
			{ docker: this.d.docker, image: svc.image, user: svc.user, jobId: null },
			folderHost,
			target,
		).catch((e) => {
			throw new NeoError(
				"UNAVAILABLE",
				`The TV version could not be removed: ${e instanceof Error ? e.message : e}`,
			);
		});
		if (
			await lstat(join(folderHost, target)).then(
				() => true,
				() => false,
			)
		)
			throw new NeoError(
				"UNAVAILABLE",
				"The TV version is still there after the removal",
			);
		this.d.store.update(row.id, {
			status: "needs",
			statusDetail: null,
			progress: null,
		});
	}
}
