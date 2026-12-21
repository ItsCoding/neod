import { type JobKind, NeoError } from "@neo/shared";
import { z } from "zod";
import type { JobService } from "../../jobs/service.js";
import { overlaps } from "../icloud/paths.js";

// Who may run now. One Google Photos job at a time, and never while a folder backup or restore uses a folder it writes; the
// other way round, a backup that is about to read the copy waits for an import that writes it (`takeoutWriting`).

const KINDS = [
	"takeout.folder",
	"takeout.survey",
	"takeout.import",
	"takeout.audit",
	"takeout.plan",
	"takeout.apply",
	"takeout.undo",
	"takeout.close",
	"takeout.duplicates",
	"takeout.move",
] as const satisfies readonly JobKind[];

/** The kinds that write into the copy (an import; the repair writes the copy's `Immich/` folder and the iCloud archive too). */
const WRITING = [
	"takeout.import",
	"takeout.apply",
	"takeout.undo",
] as const satisfies readonly JobKind[];

const paramsPaths = z.object({ paths: z.array(z.string()) });
/** A writing job names the folders it writes: its copy, and (a repair) the iCloud archive. */
const paramsArchive = z.object({
	archive: z.string(),
	icloud: z.string().optional(),
});

type Jobs = Pick<JobService, "activeParams">;

/** An iCloud job that writes the archive is queued or running: a copy, a test run, or a move of its folders. */
export const icloudWriting = (jobs: Jobs): boolean =>
	(["icloud.sync", "icloud.test", "icloud.move"] as const).some(
		(kind) => jobs.activeParams(kind).length > 0,
	);

/** A Google Photos job that is queued or running now, of any kind. */
export const takeoutActive = (jobs: Jobs) =>
	KINDS.flatMap((kind) => jobs.activeParams(kind));

/**
 * `paths`: the folders the new job writes (its copy). Refused with `CONFLICT` while another Google Photos job runs, while a folder
 * backup or restore touches one of them, and (`icloud`, for the jobs that read the iCloud archive) while iCloud is copied.
 */
export function assertTakeoutFree(
	jobs: Jobs,
	paths: readonly string[],
	opts: { icloud?: boolean } = {},
): void {
	if (takeoutActive(jobs).length > 0)
		throw new NeoError("CONFLICT", "busy: a Google Photos job is running");
	if (
		opts.icloud &&
		(jobs.activeParams("icloud.sync").length > 0 ||
			jobs.activeParams("icloud.test").length > 0)
	)
		throw new NeoError("CONFLICT", "busy: iCloud is being copied or tested");
	// a move of the iCloud folders copies, switches and renames the archive: nothing may write into it meanwhile
	if (opts.icloud && jobs.activeParams("icloud.move").length > 0)
		throw new NeoError("CONFLICT", "busy: the iCloud folders are being moved");
	for (const kind of ["folder.backup", "folder.restore"] as const)
		for (const row of jobs.activeParams(kind)) {
			const p = paramsPaths.safeParse(row.params);
			if (
				p.success &&
				p.data.paths.some((other) =>
					paths.some((path) => overlaps(other, path)),
				)
			)
				throw new NeoError(
					"CONFLICT",
					"busy: a folder backup or restore is using a folder of the Google Photos import",
				);
		}
}

/** A Google Photos job writes into one of `paths` now: a folder backup or restore of them has to wait. */
export function takeoutWriting(jobs: Jobs, paths: readonly string[]): boolean {
	return WRITING.some((kind) =>
		jobs.activeParams(kind).some((row) => {
			const p = paramsArchive.safeParse(row.params);
			return (
				p.success &&
				paths.some(
					(path) =>
						overlaps(path, p.data.archive) ||
						(p.data.icloud !== undefined && overlaps(path, p.data.icloud)),
				)
			);
		}),
	);
}
