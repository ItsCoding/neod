import { z } from "zod";
import {
	type AppId,
	type Level,
	type Network,
	refusalMessage,
} from "./access.js";
import { EpochMs } from "./terminal.js";

/** A background job (machine create, ISO upload and download, disk export). */
export const JobId = z.string().regex(/^[a-z0-9]{12}$/);
export type JobId = z.infer<typeof JobId>;

export const JobKind = z.enum([
	"machine.create",
	"iso.upload",
	"iso.download",
	"disk.export",
	// an image of the library from a machine's disk
	"image.from-disk",
	"vm.backup",
	"vm.backup.verify",
	"vm.restore",
	"machine.move",
	"machine.moveback",
	// one disk of a machine to another place on this server
	"machine.disk-move",
	"vm.backup.prune",
	"vm.backup.folder",
	"vm.export.remove",
	"catalog.refresh",
	"stack.deploy",
	"stack.action",
	"stack.delete",
	"stack.data-move",
	"stack.data-delete",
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
	// setting up a data disk (Disk > Drives): erase or check, then connect
	"disk.attach",
	// Docker's images, layers and build cache to another disk of this server
	"docker.images-move",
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

/**
 * The apps a job is about. It says no more than kind and state where one of them is hidden, and cancelling it takes full
 * access to every one of them. Every kind is here, or the build fails.
 */
export const APPS_OF_JOB: Record<JobKind, readonly [AppId, ...AppId[]]> = {
	"machine.create": ["machines"],
	"iso.upload": ["machines"],
	"iso.download": ["machines"],
	"disk.export": ["machines"],
	"image.from-disk": ["machines"],
	"machine.move": ["machines"],
	"machine.moveback": ["machines"],
	"machine.disk-move": ["machines"],
	"vm.export.remove": ["machines"],
	"vm.backup": ["machines", "settings"],
	"vm.backup.verify": ["machines", "settings"],
	"vm.restore": ["machines", "settings"],
	"vm.backup.prune": ["machines", "settings"],
	"vm.backup.folder": ["machines", "settings"],
	"maintenance.vm.upgrade": ["machines", "settings"],
	"catalog.refresh": ["docker"],
	"catalog.folder": ["docker"],
	"stack.deploy": ["docker"],
	"stack.action": ["docker"],
	"stack.delete": ["docker"],
	"stack.data-move": ["docker"],
	"stack.data-delete": ["docker"],
	"stack.apply": ["docker"],
	"image.pull": ["docker"],
	"docker.images-move": ["docker", "settings"],
	"image.update": ["docker"],
	"image.build": ["docker"],
	"app.archive": ["docker"],
	"volume.backup": ["docker", "settings"],
	"volume.restore": ["docker", "settings"],
	"dump.restore": ["docker", "settings"],
	"folder.backup": ["settings"],
	"folder.restore": ["settings"],
	"files.restore": ["settings"],
	"server.backup": ["settings"],
	"server.restore": ["settings"],
	"neo.backup": ["settings"],
	"neo.restore": ["settings"],
	"backup.maintain": ["settings"],
	"vuln.scan": ["settings"],
	"vuln.db.update": ["settings"],
	"vuln.image.check": ["settings"],
	"changelog.run": ["settings"],
	"autoupdate.run": ["settings"],
	"preboot.refresh": ["settings"],
	"system-move.erase": ["settings"],
	"disk.attach": ["settings"],
	"icloud.sync": ["settings"],
	"icloud.test": ["settings"],
	"icloud.folder": ["settings"],
	"icloud.move": ["settings"],
	"takeout.folder": ["settings"],
	"takeout.survey": ["settings"],
	"takeout.import": ["settings"],
	"takeout.audit": ["settings"],
	"takeout.plan": ["settings"],
	"takeout.apply": ["settings"],
	"takeout.undo": ["settings"],
	"takeout.close": ["settings"],
	"takeout.duplicates": ["settings"],
	"takeout.move": ["settings"],
	"geoip.update": ["network"],
	"disk.scan": ["activity"],
	"media.scan": ["media"],
	"media.tv-version": ["media"],
	"media.tidy": ["media"],
	"memory.move": ["memory"],
};

/** A job of a kind that belongs to no app goes by Settings. */
export const appsOfJob = (
	kind: JobKind | undefined,
): readonly [AppId, ...AppId[]] => (kind && APPS_OF_JOB[kind]) || ["settings"];

/** The sentence that refuses to act on a job from this network (cancel it), or null when it may. */
export function jobActRefusal(
	kind: JobKind | undefined,
	network: Network,
	levels: Partial<Record<AppId, Level>>,
): string | null {
	for (const app of appsOfJob(kind)) {
		const level = levels[app];
		if (level !== "full")
			return refusalMessage(app, network, level === "view" ? "view" : "hidden");
	}
	return null;
}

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
