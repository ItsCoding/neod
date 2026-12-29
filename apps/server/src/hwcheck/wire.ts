import type { HostDrivers } from "@neo/host";
import { type BoxId, type JobKind, NEO_UPDATE_PATHS } from "@neo/shared";
import { mismatchRefusal } from "../boxes/mismatch.js";
import { ownUpdateRunning } from "../boxes/release.js";
import type { BoxService } from "../boxes/service.js";
import type { Db } from "../db/open.js";
import type { JobService } from "../jobs/service.js";
import { HwcheckService, type HwcheckServiceDeps } from "./service.js";

// The hardware check put together for the app: the helper of this box, the boxes, and what makes a check wait (a backup, a move, an
// update or a disk job). `app.ts` calls `createHwcheck` once with the feature `settings`; `start` and `stop` go to onReady/onClose.

/**
 * The jobs that read or write the disk or the box's memory for a long time. Both ways: a check does not start beside them (it
 * would measure the wrong thing), and they do not start beside a check (a full disk test leaves a tenth of the disk free, so a
 * backup, a snapshot or an image pull would run out of room, and a machine that starts beside the memory test finds no memory).
 */
const BUSY_KINDS: ReadonlyArray<readonly [JobKind, string]> = [
	["machine.create", "A machine creation"],
	["machine.disk-move", "A move"],
	["docker.images-move", "A move"],
	["iso.download", "A download"],
	["iso.upload", "A download"],
	["image.pull", "An image job"],
	["image.update", "An image job"],
	["image.build", "An image job"],
	["stack.deploy", "A stack deployment"],
	["stack.data-move", "A move"],
	["icloud.sync", "A backup"],
	["takeout.import", "A move"],
	["vm.backup", "A backup"],
	["vm.backup.verify", "A backup"],
	["vm.backup.prune", "A backup"],
	["vm.backup.folder", "A backup"],
	["vm.restore", "A restore"],
	["volume.backup", "A backup"],
	["volume.restore", "A restore"],
	["dump.restore", "A restore"],
	["folder.backup", "A backup"],
	["folder.restore", "A restore"],
	["server.backup", "A backup"],
	["server.restore", "A restore"],
	["files.restore", "A restore"],
	["neo.backup", "A backup"],
	["neo.restore", "A restore"],
	["backup.maintain", "A backup"],
	["icloud.move", "A move"],
	["takeout.move", "A move"],
	["takeout.apply", "A move"],
	["disk.scan", "A disk job"],
	["disk.export", "A disk job"],
	["image.from-disk", "A disk job"],
	["disk.attach", "A disk job"],
	["media.tidy", "A disk job"],
	["autoupdate.run", "An update"],
	["maintenance.vm.upgrade", "An update"],
];

const HEAVY_KINDS: ReadonlySet<JobKind> = new Set(
	BUSY_KINDS.map(([kind]) => kind),
);

/**
 * What the owner (or a schedule) is told when heavy work starts while a check runs on this box. It starts with "busy:", which the
 * backup scheduler takes for "try again later". Scheduled work does not even get this far: the schedulers' gates hold it back
 * (`holdsThisBox` below) and it starts when the check is over, so nothing is skipped.
 */
export const HWCHECK_BUSY_TEXT =
	"busy: a hardware check is running on this server. Try again when it is over, or cancel the check first";

/** Whether a check runs on this box (box 1) and so scheduled heavy work waits. Safe to call with no service. */
export const holdsThisBox = (
	service: Pick<HwcheckService, "isRunning"> | undefined,
): boolean => service?.isRunning("local") ?? false;

/**
 * The gate of a scheduler (backups, auto-update, the disk scan): open when its own gate is (the catch-up after neod started) and no
 * check runs here. A closed gate means "not yet": the tick starts nothing and the work that was due is still due at the next tick, so
 * a backup that comes due during a check starts when the check is over and is neither skipped nor counted as busy for two hours.
 */
export const scheduleGate =
	(own: () => boolean, holds: () => boolean): (() => boolean) =>
	() =>
		own() && !holds();

/** What a heavy job for another box is told while a check runs on that box. */
export const HWCHECK_BOX_BUSY_TEXT =
	"busy: a hardware check is running on the box this job works on. Try again when it is over, or cancel the check first";

/**
 * The start guard of the job service: no heavy job starts while a check runs on this box, nor while one runs on a box the job works
 * on (a machine made on box 2 while box 2 is measured).
 */
export const hwcheckJobGuard =
	(service: Pick<HwcheckService, "isRunning"> | undefined) =>
	(kind: JobKind, boxes: readonly BoxId[] = []): string | null => {
		if (!HEAVY_KINDS.has(kind)) return null;
		if (holdsThisBox(service)) return HWCHECK_BUSY_TEXT;
		return boxes.some((box) => service?.isRunning(box))
			? HWCHECK_BOX_BUSY_TEXT
			: null;
	};

export interface BusyDeps {
	/** `activeOn` (the jobs that work on another box) makes a check on that box wait for them. */
	jobs?: Pick<JobService, "list"> & Partial<Pick<JobService, "activeOn">>;
	boxes?: Pick<BoxService, "list">;
	/** Whether this server's own update is going on (default: root's status file). */
	ownUpdateRunning?: () => Promise<boolean>;
	/** A sentence while a drive of this server is being set up, formatted or partitioned (the last two are no jobs). */
	diskWork?: () => string | null;
}

/**
 * Why a check cannot start on a box right now, or null. On this box: an active backup, restore, move, disk or update job, or the
 * server's own update. On another box: the box is being updated, or one of these jobs works on it (a machine made there). A job for
 * another box also counts for this one: its process runs here.
 */
export function busyReason(
	d: BusyDeps,
): (box: BoxId) => Promise<string | null> {
	return async (box) => {
		if (box !== "local") {
			const view = d.boxes?.list().find((b) => b.id === box);
			if (view?.update && view.update.step !== "current")
				return mismatchRefusal(view);
			const onBox = d.jobs?.activeOn?.(box) ?? [];
			for (const [kind, text] of BUSY_KINDS) {
				if (onBox.some((job) => job.kind === kind))
					return `${text} is running on ${view?.name ?? "this box"}. Try again when it is over`;
			}
			return null;
		}
		const disk = d.diskWork?.();
		if (disk) return disk;
		const active = d.jobs?.list({ active: true }) ?? [];
		for (const [kind, text] of BUSY_KINDS) {
			if (active.some((job) => job.kind === kind))
				return `${text} is running on this server. Try again when it is over`;
		}
		const updating = await (
			d.ownUpdateRunning ?? (() => ownUpdateRunning(NEO_UPDATE_PATHS.status))
		)().catch(() => false);
		if (updating)
			return "This server is being updated. Try again when it is over";
		return null;
	};
}

export interface HwcheckParts {
	service: HwcheckService;
	start(): void;
	stop(): Promise<void>;
}

export function createHwcheck(
	d: {
		db: Db;
		host: HostDrivers;
		clock: () => number;
		jobs?: Pick<JobService, "list" | "activeOn">;
		boxes?: BoxService;
		diskWork?: () => string | null;
		onError: (what: string, error: unknown) => void;
	},
	override: Partial<HwcheckServiceDeps> = {},
): HwcheckParts {
	const service = new HwcheckService({
		db: d.db,
		clock: d.clock,
		local: d.host.helper,
		boxes: d.boxes,
		busy: busyReason({
			jobs: d.jobs,
			boxes: d.boxes,
			diskWork: d.diskWork,
		}),
		busyNow: (box) => (box === "local" ? (d.diskWork?.() ?? null) : null),
		runningMachines: async (box) => {
			if (box !== "local") return 0;
			try {
				return (await d.host.vm.list()).filter((m) => m.state === "running")
					.length;
			} catch {
				return 0;
			}
		},
		onError: d.onError,
		...override,
	});
	return {
		service,
		start: () => service.recover(),
		stop: () => service.stop(),
	};
}
