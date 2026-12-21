import type { HostDrivers } from "@neo/host";
import { type BoxId, type JobKind, NEO_UPDATE_PATHS } from "@neo/shared";
import { ownUpdateRunning } from "../boxes/release.js";
import type { BoxService } from "../boxes/service.js";
import type { Db } from "../db/open.js";
import type { JobService } from "../jobs/service.js";
import { HwcheckService, type HwcheckServiceDeps } from "./service.js";

// The hardware check put together for the app: the helper of this box, the boxes, and what makes a check wait (a backup, a move, an
// update or a disk job). `app.ts` calls `createHwcheck` once with the feature `settings`; `start` and `stop` go to onReady/onClose.

/** The jobs that read or write the disk or the box's memory for a long time; a check beside them would measure the wrong thing. */
const BUSY_KINDS: ReadonlyArray<readonly [JobKind, string]> = [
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
	["media.tidy", "A disk job"],
	["autoupdate.run", "An update"],
	["maintenance.vm.upgrade", "An update"],
];

export interface BusyDeps {
	jobs?: Pick<JobService, "list">;
	boxes?: Pick<BoxService, "list">;
	/** Whether this server's own update is going on (default: root's status file). */
	ownUpdateRunning?: () => Promise<boolean>;
}

/**
 * Why a check cannot start on a box right now, or null. On this box: an active backup, restore, move, disk or update job, or the
 * server's own update. On another box: the box is being updated. (Jobs that work on a box other than this one come with the
 * machines of that box; until then they run here.)
 */
export function busyReason(
	d: BusyDeps,
): (box: BoxId) => Promise<string | null> {
	return async (box) => {
		if (box !== "local") {
			const view = d.boxes?.list().find((b) => b.id === box);
			if (view?.update && view.update.step !== "current")
				return `${view.name} is being updated`;
			return null;
		}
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
		jobs?: Pick<JobService, "list">;
		boxes?: BoxService;
		onError: (what: string, error: unknown) => void;
	},
	override: Partial<HwcheckServiceDeps> = {},
): HwcheckParts {
	const service = new HwcheckService({
		db: d.db,
		clock: d.clock,
		local: d.host.helper,
		boxes: d.boxes,
		busy: busyReason({ jobs: d.jobs, boxes: d.boxes }),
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
