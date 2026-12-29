import type { HelperClient } from "@neo/host";
import {
	type BoxId,
	DISK_SCAN_LOCAL_MAX_MS,
	DISK_SCAN_NAS_MAX_MS,
	type DiskScanProgress,
	DiskScanResult,
	isControlChar,
	NeoError,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import { PLAIN_MOUNT } from "../../disk/attention.js";
import type { DiskStore } from "../../disk/store.js";
import { messageOf } from "../../message-of.js";
import { defineJob, type JobImpl } from "../service.js";
import { boxesOf, JobBox } from "./on-box.js";

// The Disk app's scan (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): one job at a time, one `disk.scan` call of the
// root helper per root, each result stored (gzip tree) and pruned to the newest 30. The walk itself is the helper's; Stop reaches it
// through the job's signal (the helper wraps up and answers with the tree it has, which is kept as `incomplete`). While it walks the
// helper reports the bytes and entries counted and the top-level folder (about twice a second): a local root turns that into a
// fraction of the file system's used bytes (below 99 % until the walk is done), a NAS share has no figure and shows the counts.
//
// With `box` the file systems are a second box's: its own helper walks them, asked through its agent over the connection this
// server holds (`scanOnBox`). What comes back is stored here like this server's own, under that box. The texts of a job are read
// by the Assistant, MCP and API tokens too, and what a box writes may be meant for them: they hold none of its folder names, a mount
// point only when it is a plain path, and not its reason for a failure, which the owner finds at the disk in the Disk app.

export const DiskScanParams = z.strictObject({
	/** The computer whose file systems these are. Absent: this server. */
	box: JobBox,
	/** What the owner called the box when the scan started, for the texts of the job. */
	boxName: z.string().min(1).max(100).optional(),
	roots: z
		.array(
			z.strictObject({
				root: NormalisedAbsolutePath,
				kind: z.enum(["local", "nas"]),
			}),
		)
		.min(1)
		.max(40),
	/** `nightly` when the 04:00 schedule started it: Home's growth compares nightly scans. */
	origin: z.enum(["nightly", "manual"]).default("manual"),
});
export type DiskScanParams = z.infer<typeof DiskScanParams>;

export interface DiskScanJobDeps {
	helper: HelperClient;
	/** The same walk on a second box, with the same meaning of `signal` and `onProgress`. Absent: there are no boxes. */
	scanOnBox?: (
		box: BoxId,
		root: string,
		opts: {
			signal: AbortSignal;
			onProgress: (progress: DiskScanProgress) => void;
		},
	) => Promise<DiskScanResult>;
	store: DiskStore;
	/** The mount points of the NAS shares neo manages: the helper walks a share only when its mount point is listed. */
	nasMounts: () => Promise<string[]>;
	/** Called after each stored scan (Home's growth warning recomputes). Its failure never fails the scan. */
	afterScan?: (root: string, box: BoxId) => Promise<void>;
	/** The bytes a local file system uses (what the walk is measured against); null when unknown. Failures are treated as unknown. */
	usedBytes?: (root: string, box: BoxId) => Promise<number | null>;
	/** Called when the job begins to work with a computer. */
	began?: (box: BoxId) => void;
	/** Called when the job is through with it, however it ended: after a stop that can be a while later. */
	ended?: (box: BoxId) => void;
}

/** The walk is shown as at most this fraction of its root until it is done (it counts disk use, the file system's figure also holds its own overhead). */
const MAX_FRACTION = 0.99;

const usedOf = async (
	deps: DiskScanJobDeps,
	root: string,
	box: BoxId,
): Promise<number | null> => {
	try {
		const used = await deps.usedBytes?.(root, box);
		return used !== undefined && used !== null && used > 0 ? used : null;
	} catch {
		return null;
	}
};

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];
/** Bytes as the Disk app writes them: 1024-based, three digits at most ("812 GB", "1.4 TB"). */
function sizeText(bytes: number): string {
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < UNITS.length - 1) {
		value /= 1024;
		unit += 1;
	}
	if (unit === 0) return `${Math.round(value)} B`;
	return `${value.toFixed(value < 10 ? 1 : 0).replace(/\.0$/, "")} ${UNITS[unit]}`;
}

/** A folder name as one line of text: control characters (line breaks too) become spaces. */
const plain = (text: string): string =>
	Array.from(text, (c) =>
		isControlChar(c.codePointAt(0) ?? 0) ? " " : c,
	).join("");

/** " on garage" for a scan of a second box, nothing for one of this server. */
const onBox = (p: Pick<DiskScanParams, "box" | "boxName">): string =>
	boxesOf(p).length > 0 ? ` on ${plain(p.boxName ?? "another computer")}` : "";

/** A file system as the texts of the job name it. */
const nameOf = (p: Pick<DiskScanParams, "box">, root: string): string =>
	boxesOf(p).length > 0 && !PLAIN_MOUNT.test(root)
		? "a file system"
		: plain(root);

async function scanRoots(
	ctx: Parameters<JobImpl<DiskScanParams>["run"]>[0],
	deps: DiskScanJobDeps,
): Promise<{ scanned: number; incomplete: number }> {
	const roots = ctx.params.roots;
	const box = ctx.params.box ?? "local";
	const there = onBox(ctx.params);
	const allowedNas = box === "local" ? await deps.nasMounts() : [];
	const walk = async (
		root: string,
		kind: "local" | "nas",
		opts: {
			signal: AbortSignal;
			onProgress: (progress: DiskScanProgress) => void;
		},
	): Promise<unknown> => {
		if (box === "local")
			return await deps.helper.call(
				"disk.scan",
				{
					root,
					maxMs: kind === "nas" ? DISK_SCAN_NAS_MAX_MS : DISK_SCAN_LOCAL_MAX_MS,
					allowedNas,
				},
				opts,
			);
		if (!deps.scanOnBox)
			throw new NeoError("UNAVAILABLE", "Other boxes are not available");
		return await deps.scanOnBox(box, root, opts);
	};
	let scanned = 0;
	let incomplete = 0;
	const failures: string[] = [];
	for (const [i, { root, kind }] of roots.entries()) {
		if (ctx.signal.aborted) break;
		ctx.step(i, "running");
		const shown = nameOf(ctx.params, root);
		const where = `Scanning ${shown}${there} (${i + 1} of ${roots.length})`;
		ctx.progress(roots.length > 1 ? (i / roots.length) * 100 : null, where);
		const id = deps.store.begin(box, root, kind, ctx.params.origin);
		try {
			// Only a local file system has a figure to measure the walk against; a NAS share (or no figure) shows what was counted.
			const used = kind === "local" ? await usedOf(deps, root, box) : null;
			const answer = await walk(root, kind, {
				signal: ctx.signal,
				onProgress: (p) => {
					// The fraction of this root, below 1 until the walk is done; with several roots each has its share of the job.
					const fraction =
						used === null ? null : Math.min(p.bytes / used, MAX_FRACTION);
					const percent =
						fraction === null
							? roots.length > 1
								? (i / roots.length) * 100
								: null
							: ((i + fraction) / roots.length) * 100;
					ctx.progress(
						percent,
						`${where}: ${sizeText(p.bytes)} counted, ${p.entries.toLocaleString("en-US")} entries${box === "local" ? `, now in ${plain(p.folder)}` : ""}`,
					);
				},
			});
			const result = DiskScanResult.parse(answer);
			await deps.store.finish(id, result);
			scanned += 1;
			if (!result.complete) incomplete += 1;
			ctx.step(i, "done");
			ctx.log(
				`${shown}: ${result.total.disk} bytes on disk, ${result.files} files, ${result.dirs} folders${result.unreadable > 0 ? `, ${result.unreadable} folders could not be read` : ""}${result.complete ? "" : " (not complete)"}`,
			);
			deps.store.prune(box, root);
			await deps.afterScan?.(root, box).catch((error: unknown) => {
				ctx.log(
					`The Home warnings could not be refreshed: ${messageOf(error)}`,
				);
			});
		} catch (error) {
			if (ctx.signal.aborted) {
				// Stopped while the call was being set up: not a failed scan. Nothing was seen, so the row goes.
				deps.store.discard(id);
				ctx.step(i, "pending");
				ctx.log(`${shown}: stopped`);
				break;
			}
			deps.store.fail(id, messageOf(error));
			failures.push(messageOf(error));
			ctx.step(i, "failed");
			ctx.log(
				`${shown}: ${box === "local" ? messageOf(error) : "failed. The Disk app shows the reason."}`,
			);
			// A failed row has no tree; prune keeps only a few of them, so weeks of failures stay small.
			deps.store.prune(box, root);
		}
	}
	if (failures.length > 0 && !ctx.signal.aborted)
		throw new Error(
			box === "local"
				? `${failures.length} of ${roots.length} scans failed: ${failures[0]}`
				: `${failures.length} of ${roots.length} scans failed. The Disk app shows the reason at each disk.`,
		);
	return { scanned, incomplete };
}

export function createDiskScanJob(getDeps: () => DiskScanJobDeps) {
	return defineJob({
		kind: "disk.scan",
		params: DiskScanParams,
		inProcess: true,
		// a check of the box's hardware keeps a scan of its disks back, and a scan keeps a check back
		boxes: (p) => boxesOf(p),
		steps: (p) => p.roots.map((r) => `Scan ${nameOf(p, r.root)}${onBox(p)}`),
		target: (p) =>
			`${p.roots.length === 1 ? nameOf(p, p.roots[0]?.root ?? "") : `${p.roots.length} file systems`}${onBox(p)}`,
		run: async (ctx) => {
			const deps = getDeps();
			const box = ctx.params.box ?? "local";
			deps.began?.(box);
			try {
				return await scanRoots(ctx, deps);
			} finally {
				deps.ended?.(box);
			}
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers it again with its dependencies (`app.ts`). */
export const diskScanJob = createDiskScanJob(() => {
	throw new Error(
		"the disk scan runs inside neo-server, with the Disk app wired in",
	);
});
