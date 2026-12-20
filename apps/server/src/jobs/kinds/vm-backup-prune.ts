import { lstat, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	BACKUP_DIR_NAME,
	NeoError,
	NormalisedAbsolutePath,
	PARTIAL_MAX_AGE_MS,
	PARTIAL_PREFIX,
} from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../service.js";

export const VmBackupPruneParams = z.object({
	/** The machine's backup folder on the share, confined by the server. */
	dir: NormalisedAbsolutePath,
	/** Backup folder names (`yyyymmdd-hhmmss`) the retention policy no longer keeps. */
	remove: z.array(z.string().regex(BACKUP_DIR_NAME)).max(500),
	/** Partial folders that belong to a running job and must stay. */
	keepPartial: z.array(z.string().max(80)).max(20).default([]),
});
export type VmBackupPruneParams = z.infer<typeof VmBackupPruneParams>;

/**
 * Removes the backup folders retention no longer keeps, and `.partial-*` folders a crash left (older than a day, not
 * owned by a running job). Only folders named exactly like a backup are touched, never a symlink, nothing it cannot parse.
 *
 * A partial folder's age is measured against the share's own clock (the time of a scratch folder made now, next to it),
 * never against this computer's: an NFS server's file times come from the server, and a backup that started a minute ago
 * on a share whose clock runs a day behind must not look a day old. A folder from the future (the other way round) is
 * young by the same measure. `keepPartial` names the folders of running jobs: it protects a backup that runs longer
 * than a day without touching its folder; one that starts after the list was made is young.
 */
export const vmBackupPruneJob = defineJob({
	kind: "vm.backup.prune",
	params: VmBackupPruneParams,
	steps: () => ["Remove old backups"],
	target: (p) => p.dir.split("/").slice(-1)[0] ?? null,
	offline: true,
	readWritePaths: (p) => [p.dir],
	async run(ctx) {
		const p = ctx.params;
		ctx.step(0, "running");
		let removed = 0;
		for (const name of p.remove) {
			ctx.signal.throwIfAborted();
			const path = join(p.dir, name);
			const info = await lstat(path).catch(() => null);
			if (!info) continue;
			if (!info.isDirectory())
				throw new NeoError("INVALID", `${name} is not a backup folder`);
			await rm(path, { recursive: true, force: true });
			removed += 1;
		}
		let partials = 0;
		const candidates = (await readdir(p.dir, { withFileTypes: true })).filter(
			(entry) =>
				entry.isDirectory() &&
				entry.name.startsWith(PARTIAL_PREFIX) &&
				!p.keepPartial.includes(entry.name),
		);
		if (candidates.length > 0) {
			// The share's "now": the modification time of a folder made right here.
			const probe = await mkdtemp(join(p.dir, ".neo-clock-"));
			let shareNow: number;
			try {
				shareNow = (await stat(probe)).mtimeMs;
			} finally {
				await rm(probe, { recursive: true, force: true });
			}
			for (const entry of candidates) {
				const info = await lstat(join(p.dir, entry.name));
				if (shareNow - info.mtimeMs < PARTIAL_MAX_AGE_MS) continue;
				await rm(join(p.dir, entry.name), { recursive: true, force: true });
				partials += 1;
			}
		}
		ctx.step(0, "done");
		return { removed, partials };
	},
});
