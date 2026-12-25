import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { StackName } from "@neo/shared";
import { z } from "zod";
import type { MediaDeps } from "../../media/context.js";
import { stemOf } from "../../media/folders.js";
import { planRow } from "../../media/plan-row.js";
import {
	type MediaRunBase,
	runMkdir,
	runMv,
	runRmdir,
} from "../../media/run.js";
import { MEDIA_ACTIVE } from "../../media/store.js";
import { defineJob } from "../service.js";

// `media.tidy`: "Move into own folder" for a selection of loose movies (docs/superpowers/specs/2026-11-27-tv-versions-design.md,
// "Move into own folder"). Each movie is planned from a listing of its folder on the host, then moved in a one-off container with
// the movie's folder at /work (mkdir, then one `mv -n -T` per file). Every rename is checked on the host; a failure moves the
// files already moved back. Each movie is independent: the result lists which moved and which were refused.

export const MediaTidyParams = z.strictObject({
	stack: StackName,
	/** `media_item` ids. */
	items: z.array(z.string().min(1).max(64)).min(1).max(200),
});
export type MediaTidyParams = z.infer<typeof MediaTidyParams>;

const message = (e: unknown): string =>
	e instanceof Error ? e.message : String(e);

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

export interface TidyResult {
	moved: { id: string; title: string; to: string }[];
	refused: { id: string; title: string; reason: string }[];
}

export function createMediaTidyJob(getDeps: () => MediaDeps) {
	return defineJob({
		kind: "media.tidy",
		params: MediaTidyParams,
		inProcess: true,
		steps: (p) => [
			`Move ${p.items.length} movie${p.items.length === 1 ? "" : "s"}`,
		],
		target: (p) => p.stack,
		stopTimeoutSec: 30,
		run: async (ctx) => {
			const deps = getDeps();
			const stack = ctx.params.stack;
			await deps.leftoversGone?.();
			const svc = await deps.serviceOf(stack);
			if (!svc) throw new Error(`${stack} has no Jellyfin service`);
			const hosts = new Set(svc.mediaBinds.map((b) => b.host));
			const base: MediaRunBase = {
				docker: deps.docker,
				image: svc.image,
				user: svc.user,
				jobId: ctx.id,
				signal: ctx.signal,
			};
			// an undo must run even after Stop
			const { signal: _stop, ...undoBase } = base;
			const result: TidyResult = { moved: [], refused: [] };
			ctx.step(0, "running");

			const rows = deps.store.getMany(stack, ctx.params.items);
			for (const id of ctx.params.items)
				if (!rows.some((r) => r.id === id))
					result.refused.push({
						id,
						title: id,
						reason: "that movie is not in this stack's list",
					});

			for (const [i, row] of rows.entries()) {
				if (ctx.signal.aborted) break;
				const title = stemOf(basename(row.relPath));
				ctx.progress(
					(i / rows.length) * 100,
					`Moving ${title} (${i + 1} of ${rows.length})`,
				);
				const refuse = (reason: string) => {
					result.refused.push({ id: row.id, title, reason });
					ctx.log(`${title}: not moved (${reason})`);
				};
				if (MEDIA_ACTIVE.includes(row.status)) {
					refuse("it is queued or converting");
					continue;
				}
				if (!hosts.has(row.bindHost)) {
					refuse("it is not in a media folder of the stack");
					continue;
				}
				const planned = await planRow(row);
				if (!planned.ok) {
					refuse(planned.reason);
					continue;
				}
				const { plan, dirHost } = planned;
				const movieName = planned.movieName;

				// carry the plan out, checking every rename on the host
				const done: { from: string; to: string }[] = [];
				let madeDir = false;
				try {
					await runMkdir(base, dirHost, plan.targetDir);
					madeDir = true;
					for (const m of plan.moves) {
						await runMv(base, dirHost, m.from, m.to);
						if (
							!(await exists(join(dirHost, m.to))) ||
							(await exists(join(dirHost, m.from)))
						)
							throw new Error(`${m.from} was not moved`);
						done.push(m);
					}
				} catch (e) {
					const problems: string[] = [];
					for (const m of done.reverse()) {
						try {
							await runMv(undoBase, dirHost, m.to, m.from);
							if (await exists(join(dirHost, m.to)))
								throw new Error("still there");
						} catch (u) {
							problems.push(`${m.from}: ${message(u)}`);
						}
					}
					if (madeDir && problems.length === 0)
						await runRmdir(undoBase, dirHost, plan.targetDir).catch((u) =>
							problems.push(`${plan.targetDir}: ${message(u)}`),
						);
					refuse(
						`${message(e)}${problems.length ? `; not moved back: ${problems.join("; ")}` : "; everything was moved back"}`,
					);
					continue;
				}

				const dirRel = dirname(row.relPath);
				const relPath = `${dirRel === "." ? "" : `${dirRel}/`}${plan.targetDir}/${movieName}`;
				deps.store.update(row.id, { relPath });
				result.moved.push({ id: row.id, title, to: relPath });
				ctx.log(
					`${title}: moved into ${plan.targetDir}/ (${plan.moves.length} file${plan.moves.length === 1 ? "" : "s"})`,
				);
			}
			ctx.step(0, "done");
			return { ...result } as unknown as Record<string, unknown>;
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers it again with its dependencies (`media/wiring.ts`). */
export const mediaTidyJob = createMediaTidyJob(() => {
	throw new Error(
		"the media move runs inside neo-server, with TV versions wired in",
	);
});
