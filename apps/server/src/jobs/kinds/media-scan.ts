import { lstat, opendir } from "node:fs/promises";
import { basename, join } from "node:path";
import { StackName } from "@neo/shared";
import { z } from "zod";
import type { MediaDeps } from "../../media/context.js";
import {
	isTvVersionFile,
	isVideoName,
	tvTargetName,
} from "../../media/folders.js";
import { probeFile } from "../../media/run.js";
import { type MediaStatus, pathKey } from "../../media/store.js";
import { verdictOf } from "../../media/tv-profile.js";
import { defineJob } from "../service.js";

// `media.scan`: walks the media folders of a Jellyfin stack on the host (neo only reads the NAS), probes the video files that are
// new or changed in one-off containers (read-only bind, no device, no network) and stores one row per movie that is not a TV
// version (docs/superpowers/specs/2026-11-27-tv-versions-design.md, "What the owner sees").

export const MediaScanParams = z.strictObject({ stack: StackName });
export type MediaScanParams = z.infer<typeof MediaScanParams>;

/** Files below this size are not movies. */
export const MIN_MEDIA_BYTES = 1024 * 1024;
const PROBES_IN_PARALLEL = 4;

interface Found {
	bindHost: string;
	relPath: string;
	size: number;
	mtimeMs: number;
	/** The folder the file is in, relative to the bind ("" for the bind itself), and the names in it. */
	dir: string;
	siblings: string[];
	folderName: string;
}

/** Walks one bind. `complete` is false when a folder could not be read: nothing is pruned for such a bind. */
async function walk(
	bindHost: string,
	log: (line: string) => void,
	signal: AbortSignal,
): Promise<{
	found: Found[];
	complete: boolean;
	skipped: number;
	rootFailed: boolean;
}> {
	const found: Found[] = [];
	let complete = true;
	let rootFailed = false;
	let skipped = 0;
	const visit = async (dir: string): Promise<void> => {
		if (signal.aborted) return;
		const abs = dir === "" ? bindHost : join(bindHost, dir);
		const files: { name: string; size: number; mtimeMs: number }[] = [];
		const names: string[] = [];
		const subdirs: string[] = [];
		try {
			for await (const entry of await opendir(abs)) {
				if (entry.name.startsWith(".")) continue;
				if (entry.isSymbolicLink()) {
					skipped += 1;
					continue;
				}
				if (entry.isDirectory()) {
					subdirs.push(entry.name);
					continue;
				}
				if (!entry.isFile()) continue;
				names.push(entry.name);
				if (!isVideoName(entry.name)) continue;
				const st = await lstat(join(abs, entry.name));
				if (st.size < MIN_MEDIA_BYTES) {
					skipped += 1;
					continue;
				}
				files.push({
					name: entry.name,
					size: st.size,
					mtimeMs: Math.floor(st.mtimeMs),
				});
			}
		} catch (error) {
			complete = false;
			if (dir === "") rootFailed = true;
			log(`${abs}: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		const folderName = basename(abs);
		for (const f of files) {
			if (isTvVersionFile(f.name, folderName, names)) continue;
			found.push({
				bindHost,
				relPath: dir === "" ? f.name : `${dir}/${f.name}`,
				size: f.size,
				mtimeMs: f.mtimeMs,
				dir,
				siblings: names,
				folderName,
			});
		}
		for (const sub of subdirs.sort())
			await visit(dir === "" ? sub : `${dir}/${sub}`);
	};
	await visit("");
	return { found, complete, skipped, rootFailed };
}

/** Runs `fn` over `items`, at most `limit` at a time. */
async function pool<T>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const item = items[next++] as T;
			await fn(item);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, worker),
	);
}

export function createMediaScanJob(getDeps: () => MediaDeps) {
	return defineJob({
		kind: "media.scan",
		params: MediaScanParams,
		inProcess: true,
		steps: () => ["List files", "Probe", "Save"],
		target: (p) => p.stack,
		run: async (ctx) => {
			const deps = getDeps();
			const stack = ctx.params.stack;
			await deps.leftoversGone?.();
			const svc = await deps.serviceOf(stack);
			if (!svc) throw new Error(`${stack} has no Jellyfin service`);
			if (svc.mediaBinds.length === 0)
				throw new Error("the Jellyfin service has no media folder");
			const base = {
				docker: deps.docker,
				image: svc.image,
				user: svc.user,
				jobId: ctx.id,
				signal: ctx.signal,
			};

			ctx.step(0, "running");
			ctx.progress(null, "Listing the media folders");
			const binds = [...new Set(svc.mediaBinds.map((b) => b.host))];
			const found: Found[] = [];
			const walked: string[] = [];
			let skipped = 0;
			const failures: string[] = [];
			for (const host of binds) {
				const w = await walk(host, ctx.log, ctx.signal).catch((error) => {
					failures.push(host);
					ctx.log(
						`${host}: ${error instanceof Error ? error.message : String(error)}`,
					);
					return null;
				});
				if (!w) continue;
				if (w.rootFailed) {
					failures.push(host);
					continue;
				}
				found.push(...w.found);
				skipped += w.skipped;
				if (w.complete) walked.push(host);
			}
			if (failures.length === binds.length)
				throw new Error("none of the media folders could be read");
			ctx.step(0, "done");

			// What needs a probe: new files and files whose size or time changed.
			const rows = new Map(
				deps.store.list(stack).map((r) => [pathKey(r.bindHost, r.relPath), r]),
			);
			const todo = found.filter((f) => {
				const r = rows.get(pathKey(f.bindHost, f.relPath));
				return !r || r.size !== f.size || r.mtimeMs !== f.mtimeMs;
			});
			ctx.step(1, "running");
			let probed = 0;
			let unreadable = 0;
			const statusOf = (
				f: Found,
				kind: ReturnType<typeof verdictOf>["kind"],
			): MediaStatus => {
				if (kind === "plays") return "plays";
				if (kind === "refused") return "refused";
				const target = tvTargetName(
					basename(f.relPath),
					f.folderName,
					f.siblings,
				);
				return f.siblings.includes(target) ? "done" : "needs";
			};
			await pool(todo, PROBES_IN_PARALLEL, async (f) => {
				if (ctx.signal.aborted) return;
				try {
					const probe = await probeFile(base, f.bindHost, f.relPath);
					const verdict = verdictOf(probe, undefined, basename(f.relPath));
					deps.store.upsert({
						stack,
						bindHost: f.bindHost,
						relPath: f.relPath,
						size: f.size,
						mtimeMs: f.mtimeMs,
						probe,
						verdict,
						status: statusOf(f, verdict.kind),
					});
				} catch (error) {
					if (ctx.signal.aborted) return;
					unreadable += 1;
					ctx.log(
						`${f.relPath}: not probed (${error instanceof Error ? error.message : String(error)})`,
					);
				}
				probed += 1;
				ctx.progress(
					(probed / todo.length) * 100,
					`Probed ${probed} of ${todo.length} files`,
				);
			});
			ctx.step(1, "done");

			ctx.step(2, "running");
			if (ctx.signal.aborted)
				return { files: found.length, probed, unreadable };
			// Files that did not change keep their probe; their status follows the TV version next to them.
			for (const f of found) {
				const r = rows.get(pathKey(f.bindHost, f.relPath));
				if (!r || r.size !== f.size || r.mtimeMs !== f.mtimeMs) continue;
				if (r.verdict.kind !== "audio" && r.verdict.kind !== "video") continue;
				if (
					r.status !== "needs" &&
					r.status !== "done" &&
					r.status !== "failed"
				)
					continue;
				const target = tvTargetName(
					basename(f.relPath),
					f.folderName,
					f.siblings,
				);
				const has = f.siblings.includes(target);
				const next: MediaStatus = has
					? "done"
					: r.status === "done"
						? "needs"
						: r.status;
				if (next !== r.status) deps.store.update(r.id, { status: next });
			}
			const removed = deps.store.prune(stack, {
				currentBinds: binds,
				walkedBinds: walked,
				seen: new Set(found.map((f) => pathKey(f.bindHost, f.relPath))),
			});
			ctx.step(2, "done");
			ctx.log(
				`${found.length} movies found, ${probed} probed, ${unreadable} not readable, ${skipped} entries skipped, ${removed} removed`,
			);
			return { files: found.length, probed, unreadable, skipped, removed };
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers it again with its dependencies (`media/wiring.ts`). */
export const mediaScanJob = createMediaScanJob(() => {
	throw new Error(
		"the media scan runs inside neo-server, with TV versions wired in",
	);
});
