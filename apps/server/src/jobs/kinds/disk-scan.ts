import type { HelperClient } from "@neo/host";
import {
	DISK_SCAN_LOCAL_MAX_MS,
	DISK_SCAN_NAS_MAX_MS,
	DiskScanResult,
	isControlChar,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import type { DiskStore } from "../../disk/store.js";
import { defineJob } from "../service.js";

// The Disk app's scan (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): one job at a time, one `disk.scan` call of the
// root helper per root, each result stored (gzip tree) and pruned to the newest 30. The walk itself is the helper's; Stop reaches it
// through the job's signal (the helper wraps up and answers with the tree it has, which is kept as `incomplete`). While it walks the
// helper reports the bytes and entries counted and the top-level folder (about twice a second): a local root turns that into a
// fraction of the file system's used bytes (below 99 % until the walk is done), a NAS share has no figure and shows the counts.

export const DiskScanParams = z.strictObject({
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
	store: DiskStore;
	/** The mount points of the NAS shares neo manages: the helper walks a share only when its mount point is listed. */
	nasMounts: () => Promise<string[]>;
	/** Called after each stored scan (Home's growth warning recomputes). Its failure never fails the scan. */
	afterScan?: (root: string) => Promise<void>;
	/** The bytes a local file system uses (what the walk is measured against); null when unknown. Failures are treated as unknown. */
	usedBytes?: (root: string) => Promise<number | null>;
}

const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** The walk is shown as at most this fraction of its root until it is done (it counts disk use, the file system's figure also holds its own overhead). */
const MAX_FRACTION = 0.99;

const usedOf = async (
	deps: DiskScanJobDeps,
	root: string,
): Promise<number | null> => {
	try {
		const used = await deps.usedBytes?.(root);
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

export function createDiskScanJob(getDeps: () => DiskScanJobDeps) {
	return defineJob({
		kind: "disk.scan",
		params: DiskScanParams,
		inProcess: true,
		steps: (p) => p.roots.map((r) => `Scan ${r.root}`),
		target: (p) =>
			p.roots.length === 1
				? (p.roots[0]?.root ?? null)
				: `${p.roots.length} file systems`,
		run: async (ctx) => {
			const deps = getDeps();
			const roots = ctx.params.roots;
			const allowedNas = await deps.nasMounts();
			let scanned = 0;
			let incomplete = 0;
			const failures: string[] = [];
			for (const [i, { root, kind }] of roots.entries()) {
				if (ctx.signal.aborted) break;
				ctx.step(i, "running");
				const where = `Scanning ${root} (${i + 1} of ${roots.length})`;
				ctx.progress(roots.length > 1 ? (i / roots.length) * 100 : null, where);
				const id = deps.store.begin(root, kind, ctx.params.origin);
				try {
					// Only a local file system has a figure to measure the walk against; a NAS share (or no figure) shows what was counted.
					const used = kind === "local" ? await usedOf(deps, root) : null;
					const answer = await deps.helper.call(
						"disk.scan",
						{
							root,
							maxMs:
								kind === "nas" ? DISK_SCAN_NAS_MAX_MS : DISK_SCAN_LOCAL_MAX_MS,
							allowedNas,
						},
						{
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
									`${where}: ${sizeText(p.bytes)} counted, ${p.entries.toLocaleString("en-US")} entries, now in ${plain(p.folder)}`,
								);
							},
						},
					);
					const result = DiskScanResult.parse(answer);
					await deps.store.finish(id, result);
					scanned += 1;
					if (!result.complete) incomplete += 1;
					ctx.step(i, "done");
					ctx.log(
						`${root}: ${result.total.disk} bytes on disk, ${result.files} files, ${result.dirs} folders${result.unreadable > 0 ? `, ${result.unreadable} folders could not be read` : ""}${result.complete ? "" : " (not complete)"}`,
					);
					deps.store.prune(root);
					await deps.afterScan?.(root).catch((error: unknown) => {
						ctx.log(
							`The Home warnings could not be refreshed: ${message(error)}`,
						);
					});
				} catch (error) {
					if (ctx.signal.aborted) {
						// Stopped while the call was being set up: not a failed scan. Nothing was seen, so the row goes.
						deps.store.discard(id);
						ctx.step(i, "pending");
						ctx.log(`${root}: stopped`);
						break;
					}
					deps.store.fail(id, message(error));
					failures.push(message(error));
					ctx.step(i, "failed");
					ctx.log(`${root}: ${message(error)}`);
					// A failed row has no tree; prune keeps only a few of them, so weeks of failures stay small.
					deps.store.prune(root);
				}
			}
			if (failures.length > 0 && !ctx.signal.aborted)
				throw new Error(
					`${failures.length} of ${roots.length} scans failed: ${failures[0]}`,
				);
			return { scanned, incomplete };
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers it again with its dependencies (`app.ts`). */
export const diskScanJob = createDiskScanJob(() => {
	throw new Error(
		"the disk scan runs inside neo-server, with the Disk app wired in",
	);
});
