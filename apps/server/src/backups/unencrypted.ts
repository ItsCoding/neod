import { join } from "node:path";
import {
	DEFAULT_DESKTOP_PREFS,
	type ExportFileName,
	NeoError,
	type Regional,
	type UnencryptedCopy,
	type UnencryptedDeleteInput,
	utcDay,
	utcTime,
} from "@neo/shared";
import type { JobService } from "../jobs/service.js";
import { listExports } from "../machines/exports.js";
import type { BackupService } from "./engine.js";

// "Unencrypted copies" (state encryption, E2 task 7): what is still a plaintext file on the NAS after VM backups and
// exports went into the encrypted repository. Old VM backup folders (`vm_backup.format = folder`) and export images in the
// NAS folder. Deleting is the owner's decision (a typed-in confirmation in the UI); the NAS may keep copies in its own snapshots
// and recycle bin, which neo cannot reach.

/** What an export of neo is called (`<machine>-<disk>-<yyyymmdd-hhmm>[-n].<ext>`), so an ISO image in the same folder is not listed. */
const EXPORT_FILE =
	/^[a-z0-9._-]+-[a-z0-9]+-\d{8}-\d{4}(-\d+)?\.(vhdx|vmdk|img|qcow2)$/;

export interface UnencryptedDeps {
	backups: Pick<BackupService, "list" | "get" | "delete"> | undefined;
	/** The NAS folder of ISO images and exports, or null. */
	nasFolder: () => Promise<string | null>;
	/** How the owner calls that folder (`<share>/<folder>`), for the list. */
	nasLabel: (dir: string) => string;
	jobs: Pick<JobService, "start">;
	/** How the owner writes dates and times, for the titles of the list. */
	regional?: () => Regional;
}

export async function listUnencrypted(
	deps: UnencryptedDeps,
): Promise<UnencryptedCopy[]> {
	const out: UnencryptedCopy[] = [];
	const regional = deps.regional?.() ?? DEFAULT_DESKTOP_PREFS.regional;
	for (const b of deps.backups?.list(undefined, 500) ?? []) {
		if (b.format === "restic" || b.state !== "succeeded") continue;
		out.push({
			kind: "vm-backup",
			id: b.id,
			title: `${b.machineName}, backup of ${utcDay(b.startedAt, regional)} ${utcTime(b.startedAt, regional)} UTC`,
			where: `${b.mount}/${b.path}`,
			at: b.finishedAt ?? b.startedAt,
			bytes: b.bytes,
		});
	}
	const dir = await deps.nasFolder().catch(() => null);
	if (dir) {
		for (const file of await listExports(dir))
			if (EXPORT_FILE.test(file.file))
				out.push({
					kind: "export",
					id: file.file,
					title: file.file,
					where: deps.nasLabel(dir),
					at: file.createdAt,
					bytes: file.sizeBytes,
				});
	}
	return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

/** Deletes one of the listed copies. A VM backup folder goes at once; an export file goes in a job (the share is writable there). */
export async function deleteUnencrypted(
	deps: UnencryptedDeps,
	input: UnencryptedDeleteInput,
): Promise<{ jobId: string | null }> {
	if (input.kind === "vm-backup") {
		const backup = deps.backups?.get(input.id);
		if (!backup || backup.format === "restic")
			throw new NeoError("NOT_FOUND", "That is not an unencrypted backup");
		await deps.backups?.delete(input.id);
		return { jobId: null };
	}
	const dir = await deps.nasFolder();
	if (!dir || !EXPORT_FILE.test(input.id))
		throw new NeoError("NOT_FOUND", "That is not an unencrypted export");
	// It must be in the listing: the job removes a file of that name from the NAS folder, nothing else.
	const there = (await listExports(dir)).some((f) => f.file === input.id);
	if (!there)
		throw new NeoError("NOT_FOUND", "That export is not there any more");
	const job = await deps.jobs.start("vm.export.remove", {
		nasDir: join(dir),
		file: input.id as ExportFileName,
	});
	return { jobId: job.id };
}
