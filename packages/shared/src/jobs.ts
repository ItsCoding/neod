import { z } from "zod";
import { EpochMs } from "./terminal.js";

/** A background job (machine create, ISO upload and download, disk export). */
export const JobId = z.string().regex(/^[a-z0-9]{12}$/);
export type JobId = z.infer<typeof JobId>;

export const JobKind = z.enum([
	"machine.create",
	"iso.upload",
	"iso.download",
	"disk.export",
	"vm.backup",
	"vm.backup.verify",
	"vm.restore",
	"machine.move",
	"machine.moveback",
	"vm.backup.prune",
	"vm.backup.folder",
	"vm.export.remove",
	"catalog.refresh",
	"stack.deploy",
	"stack.action",
	"stack.delete",
	// what a second box runs for a deploy of its stacks (no job of this server)
	"stack.apply",
	"image.pull",
	"image.update",
	"image.build",
	"volume.backup",
	"volume.restore",
	"dump.restore",
	"folder.backup",
	"folder.restore",
	"server.backup",
	"server.restore",
	"files.restore",
	"neo.backup",
	"neo.restore",
	"backup.maintain",
	"maintenance.vm.upgrade",
	"vuln.scan",
	"vuln.db.update",
	"vuln.image.check",
	"changelog.run",
	"geoip.update",
	"autoupdate.run",
	"disk.scan",
	"preboot.refresh",
	"system-move.erase",
	"media.scan",
	"media.tv-version",
	"media.tidy",
	"app.archive",
	"memory.move",
	"icloud.sync",
	"icloud.test",
	"icloud.folder",
	"icloud.move",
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
	"catalog.folder",
]);
export type JobKind = z.infer<typeof JobKind>;

export const JobState = z.enum([
	"queued",
	"running",
	"succeeded",
	"failed",
	"interrupted",
	"cancelled",
]);
export type JobState = z.infer<typeof JobState>;

export const JobStep = z.object({
	label: z.string(),
	state: z.enum(["pending", "running", "done", "failed"]),
});
export type JobStep = z.infer<typeof JobStep>;

export const JobView = z.object({
	id: JobId,
	kind: JobKind,
	state: JobState,
	/** 0-100, null while the job cannot tell. */
	progress: z.number().min(0).max(100).nullable(),
	message: z.string(),
	steps: z.array(JobStep),
	/** What the job works on: a machine name or an image name. */
	target: z.string().nullable(),
	createdAt: EpochMs,
	updatedAt: EpochMs,
	result: z.record(z.string(), z.unknown()).nullable(),
});
export type JobView = z.infer<typeof JobView>;

export const JobIdInput = z.object({ id: JobId });
export type JobIdInput = z.infer<typeof JobIdInput>;

export const JobListInput = z.object({
	/** Only jobs that are queued or running. */
	active: z.boolean().optional(),
	kind: JobKind.optional(),
});
export type JobListInput = z.infer<typeof JobListInput>;

/** `jobs.logTail`: the job's log from line `fromLine` on, so a reconnecting client resumes where it stopped. */
export const JobLogTailInput = z.object({
	id: JobId,
	fromLine: z.number().int().nonnegative(),
});
export type JobLogTailInput = z.infer<typeof JobLogTailInput>;

export const JobLogTail = z.object({
	lines: z.array(z.string()),
	nextLine: z.number().int().nonnegative(),
	final: z.boolean(),
});
export type JobLogTail = z.infer<typeof JobLogTail>;
