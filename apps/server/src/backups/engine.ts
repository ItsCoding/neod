import { randomInt } from "node:crypto";
import {
	mkdir,
	readdir,
	rm,
	stat,
	statfs,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	type HelperClient,
	helperOn,
	isCompositeVm,
	NO_DIRECT_BACKUPS,
	type VmDriver,
	vmOn,
} from "@neo/host";
import {
	type AttentionItem,
	BackupDefaults,
	type BackupRunInput,
	BackupSchedule,
	type BackupSubject,
	type BoxId,
	DEFAULT_BACKUP_FOLDER,
	FIRMWARE_CHANGED,
	type FirmwareFingerprint,
	type FirmwareStep,
	isVmDiskPool,
	type JobView,
	type MachineBackupSettings,
	type MachineDetail,
	type MountName,
	machineItemId,
	NeoError,
	placeOfPool,
	type RetentionPolicy,
	VM_DISK_POOLS,
	type VmBackup,
	type VmDestinationView,
	type VmPoolName,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import {
	dropFirmwarePending,
	type FirmwarePending,
	readFirmwarePending,
} from "../jobs/firmware-pending.js";
import { FIRMWARE_KEY_FILE } from "../jobs/kinds/vm-backup.js";
import { diskProblem, diskRefusal } from "../jobs/kinds/vm-backup-meta.js";
import {
	dropOldDisksNote,
	markOldDisksRecorded,
	oldDisksRecorded,
	readOldDisksNote,
} from "../jobs/old-disks.js";
import { type JobService, newJobId } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import { holdUntilEnded } from "../machines/create-claims.js";
import { DiskMoveNotes } from "../machines/disk-move-notes.js";
import { boxNeed, poolNeed } from "../machines/guard.js";
import { poolsOf } from "../machines/places.js";
import type { MachineService } from "../machines/service.js";
import { onShare } from "../storage/browse.js";
import type { StorageService } from "../storage/service.js";
import { machineRowsToRemove } from "./cleanup.js";
import {
	clearMovedNotice,
	decideDestination,
	lastKind,
	movedNotice,
	setLastKind,
	setMovedNotice,
	type VmDestination,
} from "./destination.js";
import {
	addLost,
	type OldDisk,
	readLost,
	readOldDisks,
	readUnowned,
	sameOldDisk,
	writeOldDisks,
	writeUnowned,
} from "./engine-state.js";
import { backupFirmwareKey, keyFingerprint } from "./key.js";
import {
	backupDirName,
	backupRel,
	machineDirName,
	machineRel,
	splitBackupRel,
	targetFolder,
} from "./layout.js";
import { BackupNotes } from "./notes.js";
import { boxRecovery, recoverBackupOverlays } from "./overlay-recovery.js";
import type { SubjectKind } from "./scheduler.js";
import { BackupStore, consistencyOf } from "./store.js";
import { hostZone, lastPlanned, nextPlanned } from "./time.js";
import {
	handOverPassword,
	type ResticRepoParams,
	SNAPSHOT_ID,
	type VmResticPort,
	vmTag,
} from "./vm-restic.js";

export interface BackupDeps {
	db: Db;
	clock: () => number;
	storage: StorageService;
	machines: MachineService;
	jobs: JobService;
	/** neo's data key; without it a backup cannot seal its firmware files. */
	dataKey?: Buffer;
	neoVersion?: string;
	/** Where a restore keeps the copy of a disk it checks (`NEO_STAGING_DIR`); the job's own default when left out. */
	stagingDir?: string;
	onError?: (what: string, error: unknown) => void;
	/** Information for the log: every snapshot neo forgets on its own, and snapshots it keeps that no backup row owns. */
	onInfo?: (message: string, detail: Record<string, unknown>) => void;
	/**
	 * One audit entry for every snapshot the retention forgets on its own (the policy, or the leftover of a failed backup): it is the only
	 * place where neo deletes backups without the owner clicking. Names and ids only.
	 */
	audit?: (entry: {
		action: string;
		target?: string;
		detail?: Record<string, unknown>;
	}) => void;
	/** Called after a backup succeeded (the pruner hooks in here). */
	onSucceeded?: (backup: VmBackup) => void;
	/** The host time zone (retention days, schedules). Default: the system's. */
	zone?: () => string;
	/** Free bytes on the share's file system (default `statfs`); tests give a fixed number, the build host's disk is not theirs to judge. */
	freeBytes?: (dir: string) => Promise<number>;
	/** How long the job that makes a machine's folder may take (default 60 s); tests shorten it. */
	folderJobMs?: number;
	/**
	 * The restic repository of the Docker backups. A ready repository takes every new backup (encrypted on the share, whether or
	 * not the state lock is configured). One that was never set up leaves the plain folder as before, with a warning on Home,
	 * unless the state lock is configured. One that is set up but not reachable refuses the backup. Without the port (a host
	 * without Docker backups, tests) a backup is a plain folder on the share.
	 */
	restic?: VmResticPort;
	/** The state lock is configured on this host: a plain folder is then never written (see `destination`). */
	stateLocked?: () => boolean;
	/** The name of a box for the owner's words ("box 2 is away"); the id when it is not known. */
	boxName?: (box: BoxId) => string | undefined;
	/** This server's neo-helper: a restore that did not end settles the UEFI and TPM state of a machine here through it (`recoverFirmware`). */
	helper?: HelperClient;
}

/**
 * What a restore's firmware note comes to at one look: `done` (the note goes), `wait` (a box away, a machine that runs: looked at
 * again), `ask` (neo cannot tell what is right and changes nothing: the owner is told on Home).
 */
type FirmwareOutcome =
	| { kind: "done" }
	| { kind: "wait"; notice?: { title: string; detail: string } }
	| {
			kind: "ask";
			notice: { title: string; detail: string };
			/** The kept earlier state fits the disks the machine is on: the owner may have it put back. */
			back?: boolean;
	  };
const ask = (title: string, detail: string, back = false): FirmwareOutcome => ({
	kind: "ask",
	notice: { title, detail },
	back,
});
/** An error that is no fact (not a box away, not a machine that runs) is looked at again once; the second time the owner is asked. */
const FIRMWARE_ERRORS_BEFORE_ASK = 2;

/** Exactly what `backupName` of the host package writes: the job id and the guest device of the copied disk. */
const SCRATCH =
	/^neo-backup-([a-z0-9]{12})-(?:vd|sd|nvme)[a-z0-9]{1,4}\.qcow2$/;
const SWEEP_MS = 3_600_000;
const FS_DEADLINE_MS = 10_000;
/** Making a folder is quick; removing a backup of hundreds of GB over NFS is not. */
const FOLDER_JOB_MS = 60_000;
const DELETE_JOB_MS = 10 * 60_000;

/**
 * Kept in the row of a backup that an earlier version saved as a plain folder although the repository was ready (Home shows it
 * while that is the newest backup). A backup that does not fit the repository route is refused now, never saved this way.
 */
export const FALLBACK_NOTE =
	"Saved as a plain folder on the share, not in the encrypted repository: this host had no room to stage the copy.";
const DEST_TTL_MS = 30_000;
/** An old repository that cannot be reached is reported once per this long, not after every finished backup (review 7, N2-m6). */
const REPORT_EVERY_MS = 24 * 3_600_000;
/** A snapshot no backup row owns is left alone this long (a backup that just made it may not have said so yet). */
const ORPHAN_GRACE_MS = 30 * 60_000;

/** A planned backup of a machine on another box that is older than this when the box is back is a missed one: the next planned time is its turn. */
const MISSED_AFTER_MS = 24 * 3_600_000;

/** The `parts` of a job's result: undefined when it has none, null when it is not a list of snapshot ids. */
function partsOf(value: unknown): string[] | null | undefined {
	if (value === undefined) return undefined;
	return Array.isArray(value) &&
		value.every((id) => typeof id === "string" && SNAPSHOT_ID.test(id))
		? (value as string[])
		: null;
}

const GB = 2 ** 30;
const gb = (bytes: number): string => (bytes / GB).toFixed(1);

/** What a backup that reads the disks in place puts into the staging folder: the head (definition, firmware, manifest). */
const HEAD_ROOM = GB / 4;
/** What a running machine may write while its disks are read: 5 % of their size, at least this. */
const MIN_BUDGET = 2 * GB;
/** How the row's words for a backup that did not read the disks in place begin; the history shows such a row. */
export const COPIED_OLD_WAY = "Copied the old way";
const copiedBecause = (why: string, on: string): string =>
	`${COPIED_OLD_WAY} (needs a full copy on ${on}): ${why}`;
/** A machine by the computer it is on: two boxes may each have a machine of one name. */
const onBox = (box: BoxId, machine: string): string =>
	box === "local" ? machine : `${box}/${machine}`;
/** The name of a disk that is on the working layer of a backup (`overlayName` of the host package). */
const BACKUP_LAYER = ".neo-bk-";
/**
 * When libvirt could not say where the layers of earlier backups are (a start before it is up), it is asked again this soon. So is,
 * once, a merge that failed right after a computer said `resync`.
 */
const RETRY_LAYERS_MS = 60_000;

/**
 * VM backups (4.3a): starts the backup job for a machine, keeps the row of every attempt in step with the job, verifies
 * and deletes backups, keeps the share mounted while a backup runs and sweeps scratch volumes a crash left in the pool.
 */
export class BackupService {
	readonly store: BackupStore;
	private timer: ReturnType<typeof setInterval> | undefined;
	private unwatch: (() => void) | undefined;
	/**
	 * The sweep that runs now (start, the hourly timer, a box that is back, a test: one at a time, I-2). A request while it runs joins it
	 * and gets one more pass after it, so what changed meanwhile is looked at.
	 */
	private sweep: { run: Promise<string[]>; again: boolean } | null = null;
	/** Home items about restores whose UEFI and TPM state neo could not finish by itself, by job id (set by each `recoverFirmware`). */
	private firmwareNotices = new Map<string, AttentionItem>();
	/** Per job id: how many looks in a row at its note ended in an error that is no fact (N-1). */
	private readonly firmwareErrors = new Map<string, number>();
	private readonly unregister: () => void;
	/** The backups a clean-up is deleting right now. */
	private readonly removing = new Set<string>();
	/** The last prune of each machine: the next one waits for it (two would forget the same snapshots twice). */
	private readonly pruning = new Map<string, Promise<unknown>>();
	/** Per machine: the backups with snapshots in the repository, past the grace, that no row owns (kept, listed on Home). */
	private readonly unowned: Map<string, string[]>;
	/** When each retention problem was last reported (the key says which), so that a down share is told once a day. */
	private readonly reported = new Map<string, number>();
	/** Machines whose backup layer could not be merged, with why (on Home; backups of them wait). Keyed by `onBox`. */
	private readonly mergePending = new Map<
		string,
		{ box: BoxId; machine: string; reason: string }
	>();
	/**
	 * The recovery of layers that runs now, one per computer (a request meanwhile runs it once more). One each: a merge of
	 * hours on one box does not hold back the look at this server or at another box.
	 */
	private readonly recovering = new Map<
		BoxId,
		{ run: Promise<void>; again: boolean }
	>();
	/** Per computer: when each layer no machine uses was first found so: it goes only after it stayed unused for an hour. */
	private readonly unusedLayers = new Map<BoxId, Map<string, number>>();
	/** Layers no machine uses that something was written into (kept, on Home), per computer. */
	private readonly keptLayers = new Map<BoxId, string[]>();
	/** Layers kept because a machine's disk files cannot all be read (on Home), per computer. */
	private readonly unreadLayers = new Map<
		BoxId,
		{ volume: string; machines: string[] }[]
	>();
	/** Why the last look for layers that were left behind failed (on Home), per computer. */
	private readonly layersUnknown = new Map<BoxId, string>();
	private retryLayers: ReturnType<typeof setTimeout> | undefined;
	/** neod is shutting down: no merge of a layer is started any more (`stopMerging`). */
	private stopping = false;
	/** Computers that said `resync` and whose layers were not looked at since. */
	private readonly justBack = new Set<BoxId>();

	constructor(readonly deps: BackupDeps) {
		this.store = new BackupStore(deps.db);
		// kept in the database: the Home item must not vanish with a restart (review 8, N3-m2)
		this.unowned = new Map(Object.entries(readUnowned(deps.db)));
		// A share is in use while a backup writes to it (the scheduler adds "due within 10 minutes").
		this.unregister = deps.storage.registerUser(async (share: MountName) =>
			this.store.running().some((row) => row.mount === share)
				? ["a backup is running on it"]
				: [],
		);
	}

	/** The words for a box: its name, or "another box". */
	boxLabel(box: BoxId): string {
		return this.deps.boxName?.(box) ?? "another box";
	}

	private err(what: string) {
		return (error: unknown) => this.deps.onError?.(what, error);
	}

	/** Like `err`, but the same problem of the same repository is reported again only after a day. */
	private errDaily(what: string, key: string) {
		return (error: unknown) => {
			const now = this.deps.clock();
			const last = this.reported.get(`${what}\0${key}`);
			if (last !== undefined && now - last < REPORT_EVERY_MS) return;
			this.reported.set(`${what}\0${key}`, now);
			this.deps.onError?.(what, error);
		};
	}

	/** A failure that nobody watched (the start-up sweep, an interrupted job): not evidence that its snapshot is a leftover. */
	private markLost(backupId: string): void {
		addLost(this.deps.db, backupId, this.deps.clock());
	}

	private persistUnowned(): void {
		writeUnowned(
			this.deps.db,
			Object.fromEntries(this.unowned),
			this.deps.clock(),
		);
	}

	private auditForget(
		machine: string,
		backup: string,
		snapshot: string,
		reason: "policy" | "failed backup",
		disks: string[] = [],
	): void {
		this.deps.audit?.({
			action: "backup retention forgot a VM backup snapshot",
			target: `vm:${machine}`,
			detail: {
				machine,
				backup,
				snapshot,
				...(disks.length > 0 ? { disks } : {}),
				reason,
			},
		});
	}

	// ---- start and stop ----

	/** Takes up the rows of backups whose job ended while neo was down, and sweeps scratch volumes (after jobs.startup). */
	async start(): Promise<void> {
		this.stopping = false;
		await this.reconcile().catch(
			this.err("backup rows could not be reconciled"),
		);
		this.forgetDeletedMachines();
		// A layer a crash or a power cut left in front of a machine's disks. Not waited for: a big merge takes long.
		void this.recoverOverlays();
		// The first sweep asks the boxes and looks at every restore that ever ran: the server is ready without it, like with the later ones.
		void this.sweepScratch().catch(this.err("backup scratch sweep failed"));
		this.timer = setInterval(() => {
			void this.sweepScratch().catch(this.err("backup scratch sweep failed"));
			void this.recoverOverlays();
		}, SWEEP_MS);
		this.timer.unref();
		// A box that was away and is back (the composite says so with a `resync`) is swept for the scratch copies its jobs left,
		// and looked at for the layers that were left behind there.
		if (isCompositeVm(this.deps.machines.driver))
			this.unwatch = this.deps.machines.driver.watch((event) => {
				if (event.type === "resync") {
					void this.sweepScratch().catch(
						this.err("backup scratch sweep failed"),
					);
					void this.recoverOverlays({ back: true });
				}
			});
	}

	/**
	 * The first thing of a shutdown, before anything is taken down: a merge that would start now would be cut, or still run when
	 * libvirt-guests saves the machines. The next start does it.
	 */
	stopMerging(): void {
		this.stopping = true;
	}

	stop(): void {
		this.stopMerging();
		if (this.timer) clearInterval(this.timer);
		if (this.retryLayers) clearTimeout(this.retryLayers);
		this.unwatch?.();
		this.unwatch = undefined;
		this.unregister();
	}

	/** The snapshots of a machine that is gone cannot be dealt with in neo: they leave the Home item (they stay in the repository). */
	private forgetDeletedMachines(): void {
		let changed = false;
		for (const uuid of [...this.unowned.keys()])
			if (!this.deps.machines.list().some((m) => m.id === uuid)) {
				this.unowned.delete(uuid);
				changed = true;
			}
		if (changed) this.persistUnowned();
	}

	/** Resolves when the retention runs that are going (and the ones queued behind them) are over. */
	async pruned(): Promise<void> {
		while (this.pruning.size > 0) await Promise.all([...this.pruning.values()]);
	}

	/** Rows still `running` follow their job: a job that ended is applied, one that is gone is a failure. */
	async reconcile(): Promise<void> {
		for (const row of this.store.running()) {
			const view = row.jobId ? this.deps.jobs.get(row.jobId) : null;
			if (view && !isFinal(view.state)) {
				this.follow(row.id, row.jobId as string);
				// job units outlive a restart of neod: the machine stays taken, nothing else may touch its disks meanwhile
				const release = await this.deps.machines
					.hold(row.machineName, "backup")
					.catch(() => null);
				if (release)
					holdUntilEnded(this.deps.jobs, row.jobId as string, () => {
						release();
						void this.recoverOverlays();
					});
				continue;
			}
			if (view) this.finish(row.id, view);
			else {
				this.failRow(
					row.id,
					"neod restarted while this backup ran; it did not finish",
					true,
				);
			}
		}
	}

	/**
	 * Merges the layers a backup that read the disks in place left behind (its job was killed, the host lost power, a box was
	 * away): every layer whose job is over is merged into the machine's disks, a stopped machine included, and a layer no
	 * machine uses is removed. Runs at the start, hourly, when a backup fails and when a box is back; this server and every
	 * box. Never throws. `back`: a computer said `resync`.
	 */
	recoverOverlays({ back = false } = {}): Promise<void> {
		if (this.stopping) return Promise.resolve();
		const driver = this.deps.machines.driver;
		const boxes: BoxId[] = [
			"local",
			...(isCompositeVm(driver) ? driver.boxes() : []),
		];
		// what was said of a box that was removed goes with it
		for (const map of [
			this.unusedLayers,
			this.keptLayers,
			this.unreadLayers,
			this.layersUnknown,
			this.justBack,
		])
			for (const box of [...map.keys()])
				if (!boxes.includes(box)) map.delete(box);
		for (const [key, item] of [...this.mergePending])
			if (!boxes.includes(item.box)) this.mergePending.delete(key);
		if (back) for (const box of boxes) this.justBack.add(box);
		return Promise.all(boxes.map((box) => this.recoverOn(box))).then(() => {});
	}

	private recoverOn(box: BoxId): Promise<void> {
		const running = this.recovering.get(box);
		if (running) {
			running.again = true;
			return running.run;
		}
		const state = { again: false, run: Promise.resolve() };
		this.recovering.set(box, state);
		state.run = (async () => {
			try {
				do {
					state.again = false;
					await this.recoverOnce(box);
				} while (state.again && !this.stopping);
			} finally {
				this.recovering.delete(box);
			}
		})();
		return state.run;
	}

	private async recoverOnce(box: BoxId): Promise<void> {
		const { machines, jobs } = this.deps;
		const back = this.justBack.delete(box);
		try {
			let unused = this.unusedLayers.get(box);
			if (!unused) {
				unused = new Map();
				this.unusedLayers.set(box, unused);
			}
			const out = await recoverBackupOverlays({
				driver:
					box === "local"
						? machines.driver
						: boxRecovery(vmOn(machines.driver, box), this.boxLabel(box)),
				jobs,
				hold: (name) => machines.hold(name, "backup").catch(() => null),
				log: (message, detail) =>
					this.deps.onInfo?.(
						message,
						box === "local" ? detail : { ...detail, box },
					),
				clock: this.deps.clock,
				unused,
				stopping: () => this.stopping,
			});
			this.keptLayers.set(box, out.kept);
			this.unreadLayers.set(box, out.unread);
			this.layersUnknown.delete(box);
			// a machine that was busy keeps what was said of it; a layer that is gone is no problem any more
			const still = new Map(
				out.skipped.flatMap((name) => {
					const item = this.mergePending.get(onBox(box, name));
					return item ? [[onBox(box, name), item] as const] : [];
				}),
			);
			for (const { machine, reason } of out.failed)
				still.set(onBox(box, machine), { box, machine, reason });
			for (const [key, item] of [...this.mergePending])
				if (item.box === box) this.mergePending.delete(key);
			for (const [key, item] of still) this.mergePending.set(key, item);
			// a computer that just started may not be able to start the unit of a merge yet
			if (back && out.failed.length > 0) this.lookAgainSoon();
		} catch (error) {
			// no look yet: the next one still counts as the first after the `resync`
			if (back) this.justBack.add(box);
			// A box that is away is looked at when it is back (`resync`); what was said of a merge there stays. By its link,
			// not by the error: a box that is there and whose libvirt does not answer says UNAVAILABLE too.
			if (this.boxAway(box)) {
				this.layersUnknown.delete(box);
				return;
			}
			this.errDaily(
				"the layers of earlier backups could not be looked for",
				box === "local" ? "overlays" : `overlays:${box}`,
			)(error);
			this.layersUnknown.set(box, error instanceof Error ? error.message : "?");
			// a machine may sit on a layer: not left for an hour because libvirt was not up yet
			this.lookAgainSoon();
		}
	}

	/** One more look a minute from now, for every computer; one that is due already stands. */
	private lookAgainSoon(): void {
		if (this.retryLayers) return;
		this.retryLayers = setTimeout(() => {
			this.retryLayers = undefined;
			void this.recoverOverlays();
		}, RETRY_LAYERS_MS);
		this.retryLayers.unref();
	}

	/** Whether a box's connection is down now; never true for this server. */
	private boxAway(box: BoxId): boolean {
		const driver = this.deps.machines.driver;
		return box !== "local" && isCompositeVm(driver) && driver.away(box);
	}

	/** " on box 2" for a box, nothing for this server: what follows a machine or a pool in the owner's words. */
	private onWhere(box: BoxId): string {
		return box === "local" ? "" : ` on ${this.boxLabel(box)}`;
	}

	private keptAttention(): AttentionItem[] {
		return [...this.keptLayers].flatMap(([box, volumes]) =>
			volumes.map((volume) => ({
				id: `vm-backup-layer-kept:${onBox(box, volume)}`,
				level: "warn" as const,
				title: `A backup layer no machine uses${this.onWhere(box)} holds data`,
				// nothing here tells the owner to remove it: it may be the only copy of what was written during a backup
				detail:
					`${volume} in the machine pool${this.onWhere(box)} holds what was written during a backup, and no machine uses it. Often it was merged already, but neod cannot tell, so it keeps it. Do not delete it. If something you made while that backup ran is missing, shut down the machine whose disk the file name starts with, so that its disk changes no further, and get help before you do anything with the file`.slice(
						0,
						1000,
					),
				href: "/backups",
			})),
		);
	}

	private unreadAttention(): AttentionItem[] {
		return [...this.unreadLayers].flatMap(([box, layers]) =>
			layers.map(({ volume, machines }) => ({
				id: `vm-backup-layer-unread:${onBox(box, volume)}`,
				level: "warn" as const,
				title: `A backup layer is kept${this.onWhere(box)}: neod cannot read all disk files`,
				detail:
					`neod cannot follow the disk files of ${machines.join(", ").slice(0, 300)}${this.onWhere(box)} to their end, so it cannot tell whether ${volume} is in use, and keeps it. Do not delete it. neod looks again every hour, and this warning goes once it can follow those files; a disk file in a folder that is no libvirt storage pool can be the reason. If something you made while that backup ran is missing, shut down the machine whose disk the file name starts with, so that its disk changes no further, and get help before you do anything with the file`.slice(
						0,
						1000,
					),
				href: "/backups",
			})),
		);
	}

	private lookAttention(): AttentionItem[] {
		// Judged now, not when the look failed: a call can fail before the connection says that the box is gone.
		const there = [...this.layersUnknown].filter(([box]) => !this.boxAway(box));
		return there.map(([box, why]) => ({
			id:
				box === "local"
					? "vm-backup-layers-unknown"
					: `vm-backup-layers-unknown:${box}`,
			level: "warn" as const,
			title: `neod cannot look for backup layers that were left behind${this.onWhere(box)}`,
			detail:
				`neod could not ask which machines still run on a backup's working layer. Nothing was changed, and it asks again every minute. If this message stays, restart ${box === "local" ? "the server" : this.boxLabel(box)}. If it is still there after that, this is what is broken: ${why}`.slice(
					0,
					500,
				),
			href: "/backups",
		}));
	}

	private mergeAttention(): AttentionItem[] {
		return [...this.mergePending].map(([key, { box, machine, reason }]) => ({
			id: `vm-backup-merge-pending:${key}`,
			level: "warn" as const,
			title: `neod could not merge the backup layer of ${machine}${this.onWhere(box)}`,
			// the item's limit is 1000: a long reason is cut, never the sentence behind it
			detail: `${reason.replace(/\.$/, "").slice(0, 900)}. ${this.boxAway(box) ? `neod puts it back together when ${this.boxLabel(box).slice(0, 40)} is connected again` : "neod tries again every hour; until then backups of this machine wait"}`,
			href: "/backups",
		}));
	}

	/**
	 * Removes `neo-backup-<id>-<target>.qcow2` volumes of the machine pool that no active job owns: the primitive of a
	 * running export or backup leaves its scratch copy behind when the host crashes or neo is killed in the middle of it.
	 * A volume is removed only when its 12-character id is the id of a backup or export job the job store knows (job ids
	 * are random, a machine name never is one) and is not active: a machine named like `neo-backup-veeamserver1` has a
	 * base disk and snapshot overlays that match the scratch name, and the machine's current disks are only the overlays.
	 * Volumes a machine uses are skipped as well. A volume of a job the store has forgotten stays (a leak, not a loss).
	 * The same is done on every other box that is there (its pool has the scratch copies of the machines on it): a job that lost its
	 * connection could not remove its copy there, and the box is swept when it is back (`start` watches for that), by the job's id in
	 * the name. A box that is away is left for later; what is used there is asked of that box's own driver (`volumeHolders`).
	 */
	sweepScratch(): Promise<string[]> {
		if (this.sweep) {
			this.sweep.again = true;
			return this.sweep.run;
		}
		const state = { again: false, run: Promise.resolve([] as string[]) };
		state.run = (async () => {
			try {
				let removed: string[] = [];
				do {
					state.again = false;
					try {
						removed = await this.sweepOnce();
					} catch (error) {
						if (!state.again) throw error;
					}
				} while (state.again);
				return removed;
			} finally {
				this.sweep = null;
			}
		})();
		this.sweep = state;
		return state.run;
	}

	private async sweepOnce(): Promise<string[]> {
		const { driver } = this.deps.machines;
		const removed = await this.sweepScratchOn("local");
		if (isCompositeVm(driver))
			for (const box of driver.boxes())
				removed.push(...(await this.sweepScratchOn(box)));
		await this.sweepStaging().catch(
			this.err("neod's staging folder could not be cleaned"),
		);
		await this.recoverFirmware().catch(
			this.err("the UEFI and TPM state of a restore could not be settled"),
		);
		await this.recoverOldDisks().catch(
			this.err("old disks could not be recovered"),
		);
		await this.sweepOldDisks().catch(this.err("old disks could not be swept"));
		return removed;
	}

	/**
	 * The working folders of jobs that are over (`<staging>/<job id>` and `<job id>-snapshot`: whole disks of a backup or a restore, and
	 * plain UEFI and TPM state): a job that was killed (a crash, a power cut) never removed its own. Only a folder named exactly like
	 * that, of a job that is not active, and not touched for an hour (a job that is just starting may not have its row yet) goes.
	 */
	async sweepStaging(): Promise<string[]> {
		const root = this.deps.stagingDir ?? "/var/lib/neo/staging";
		const names = await readdir(root).catch(() => [] as string[]);
		const active = new Set(
			this.deps.jobs.list({ active: true }).map((job) => job.id),
		);
		const removed: string[] = [];
		for (const name of names) {
			const id = /^([a-z0-9]{12})(?:-snapshot)?$/.exec(name)?.[1];
			if (!id || active.has(id)) continue;
			const path = join(root, name);
			const info = await stat(path).catch(() => null);
			if (!info?.isDirectory() || Date.now() - info.mtimeMs < 3_600_000)
				continue;
			await rm(path, { recursive: true, force: true });
			removed.push(name);
		}
		return removed;
	}

	private async sweepScratchOn(box: BoxId): Promise<string[]> {
		const owners = new Set(
			this.deps.jobs.list({ active: true }).map((job) => job.id),
		);
		const vm = vmOn(this.deps.machines.driver, box);
		const used = new Set<string>();
		if (box === "local")
			try {
				// A box that is away must not stop the sweep: this server's volumes are looked up by its own machines.
				for (const machine of (await this.deps.machines.driver.list()).filter(
					(m) => (m.box ?? "local") === "local",
				)) {
					const detail = await this.deps.machines.driver.get(machine.name);
					for (const disk of detail?.disks ?? [])
						if (disk.volume) used.add(`${disk.pool}/${disk.volume}`);
				}
			} catch (error) {
				// Without knowing which volumes machines use, nothing is removed.
				this.err(
					"the machines' disks could not be listed for the scratch sweep",
				)(error);
				return [];
			}
		const removed: string[] = [];
		// A scratch copy lies next to its disk. A pool that does not run (a data disk that is away) is looked at when it does.
		const pools = await vm.pools().then(
			(all) =>
				VM_DISK_POOLS.filter((p) => all.some((q) => q.name === p && q.active)),
			() => ["neo-vms" as const],
		);
		for (const pool of pools) {
			let volumes: { name: string }[];
			try {
				volumes = await vm.volumes(pool);
			} catch (error) {
				// a box that is away is swept when it is back
				if (
					box === "local" ||
					!(error instanceof NeoError && error.code === "UNAVAILABLE")
				)
					this.err("scratch volumes could not be listed")(error);
				continue;
			}
			for (const volume of volumes) {
				const id = SCRATCH.exec(volume.name)?.[1];
				if (!id || owners.has(id) || used.has(`${pool}/${volume.name}`))
					continue;
				// the disk of an original that was kept after a move is held by no definition and may be named like a scratch copy
				if (this.deps.machines.originals?.isKept(box, pool, volume.name))
					continue;
				const job = this.deps.jobs.get(id);
				// Asked right before the delete: a job that started after the active list was taken is not final yet.
				if (
					!job ||
					(job.kind !== "vm.backup" && job.kind !== "disk.export") ||
					!isFinal(job.state)
				)
					continue;
				try {
					// on another box the machines there are asked: a volume one of them holds is not a scratch copy any more
					if (
						box !== "local" &&
						(await vm.volumeHolders(pool, volume.name)).length > 0
					)
						continue;
					await vm.deleteVolume(pool, volume.name);
					removed.push(volume.name);
				} catch (error) {
					this.err("a scratch volume could not be removed")(error);
				}
			}
		}
		return removed;
	}

	// ---- running a backup ----

	/**
	 * Runs a job that touches the share and waits for its end. The server never writes into a share itself: neo.service
	 * sees a share that was mounted when it started as read-only, a job unit starts from the host's mount namespace.
	 * A job that does not end within `ms` is cancelled and the share counts as not answering.
	 */
	private async onShareJob(
		mount: MountName,
		kind: "vm.backup.folder" | "vm.backup.prune",
		params: Record<string, unknown>,
		ms: number,
	): Promise<void> {
		const { jobs } = this.deps;
		const job = await jobs.start(kind, params);
		let unwatch: (() => void) | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const view = await new Promise<JobView | null>((resolve) => {
			timer = setTimeout(() => resolve(null), ms);
			unwatch = jobs.watch(job.id, (v) => {
				if (isFinal(v.state)) resolve(v);
			});
		}).finally(() => {
			clearTimeout(timer);
			unwatch?.();
		});
		if (!view) {
			await jobs.cancel(job.id).catch(() => {});
			throw new NeoError(
				"UNAVAILABLE",
				`The NAS share ${mount} did not answer`,
			);
		}
		await jobs.ended(job.id);
		if (view.state !== "succeeded")
			throw new NeoError(
				"UNAVAILABLE",
				`The NAS share ${mount} could not be written to: ${view.message || "the job failed"}`,
			);
	}

	/**
	 * The machine's folder on the share, made 0700 where it is missing and proven to be inside the share. Looking is
	 * done here; making is a job (see `onShareJob`), and only when something is missing.
	 */
	private async machineFolder(
		mount: MountName,
		folder: string,
		name: string,
		uuid: string,
	): Promise<string> {
		const storage = this.deps.storage;
		await storage.ensureMounted(mount);
		const rel = machineRel(folder, name, uuid);
		try {
			return await storage.confinedDir(mount, rel);
		} catch (error) {
			if (!(error instanceof NeoError) || error.code !== "NOT_FOUND")
				throw error;
		}
		await this.onShareJob(
			mount,
			"vm.backup.folder",
			{ root: await storage.confinedDir(mount, ""), rel },
			this.deps.folderJobMs ?? FOLDER_JOB_MS,
		);
		return storage.confinedDir(mount, rel);
	}

	/** `.partial-<job>` folders of the backups that run now (retention and delete leave them alone). */
	private runningPartials(): string[] {
		return this.store.running().map((row) => `.partial-${row.jobId}`);
	}

	/**
	 * Starts a backup of a machine now. `held`: the caller holds the machine already (a move that backs it up before it copies it), so this
	 * run does not take the hold of its own.
	 */
	/** The full backup an automatic update takes as its safety copy: it stays 30 days, outside the schedule's rule. */
	async runBeforeUpdate(input: {
		name: string;
	}): Promise<{ backupId: string; jobId: string }> {
		const started = await this.run(input);
		const row = this.store.get(started.backupId);
		if (row)
			new BackupNotes(this.deps.db).set(
				row.id,
				machineItemId(row.machineUuid),
				{ note: null, keep: "30d" },
				this.deps.clock(),
			);
		return started;
	}

	/** The clean-up is deleting this backup right now: it can no longer be kept. */
	isBeingRemoved(backupId: string): boolean {
		return this.removing.has(backupId);
	}

	/**
	 * Plain-folder backups no clean-up reaches: it runs after a backup, on the share that backup went to. That is the
	 * repository's once backups go there, else the one the machine's schedule names.
	 */
	outOfReach(uuid: string): Set<string> {
		const rows = this.store.byMachine(uuid, 1000);
		// not looked at since the start: the newest backup says where the last one went
		const last = this.dest
			? undefined
			: rows.find((r) => r.state === "succeeded");
		const mount =
			this.dest?.value.kind === "repository"
				? this.dest.value.mount
				: last?.format === "restic"
					? last.mount
					: this.store.settings(uuid).schedule?.target?.mount;
		return new Set(
			mount === undefined
				? []
				: rows
						.filter((r) => r.format !== "restic" && r.mount !== mount)
						.map((r) => r.id),
		);
	}

	async run(
		input: BackupRunInput,
		kind: "manual" | "scheduled" = "manual",
		opts: { held?: boolean } = {},
	): Promise<{ backupId: string; jobId: string }> {
		const { machines, storage, jobs } = this.deps;
		const detail = await machines.driver.get(input.name);
		if (!detail)
			throw new NeoError(
				"NOT_FOUND",
				`The machine ${input.name} does not exist`,
			);
		const box: BoxId = detail.box ?? "local";
		const where = box === "local" ? "this server" : this.boxLabel(box);
		// A machine of a box that is away has only its last known state: nothing can be copied now.
		if (detail.offline)
			throw new NeoError(
				"UNAVAILABLE",
				`${input.name} is on ${where}, which is away right now; the backup can be made when it is back`,
			);
		await machines.assertSettled?.(input.name, "a backup");
		const settings = this.store.settings(detail.id);
		// With a ready repository the backup is a snapshot there (the share of the machine's schedule is not used); without one
		// the plain folder, unless the state lock forbids it (see `destination`).
		const dest = await this.refreshDestination();
		if (dest.kind === "refused") throw new NeoError("UNAVAILABLE", dest.reason);
		const restic = dest.kind === "repository" ? dest : null;
		const encryptFirmware =
			input.encryptFirmware ?? settings.schedule?.encryptFirmware ?? false;
		if (encryptFirmware && !this.deps.dataKey)
			throw new NeoError(
				"INVALID",
				"neod has no data key to seal the UEFI and TPM state with (sudo neo secrets init)",
			);
		const exclude = new Set<string>(
			input.excludeDisks ?? settings.schedule?.excludeDisks ?? [],
		);
		const included = detail.disks.filter((d) => !exclude.has(d.target));
		// before anything starts: never a backup that lacks a disk the owner did not leave out
		for (const disk of included) {
			const refusal = diskRefusal(detail.name, disk);
			if (refusal) throw new NeoError("CONFLICT", refusal);
		}
		await machines.places?.readyFor(included);
		if (included.length === 0)
			throw new NeoError(
				"INVALID",
				"Every disk is left out: there is nothing to back up",
			);

		// A machine that is still on the layer of an earlier backup is refused until that is merged, whatever the backup goes to:
		// a copy of the layer's file alone would not be the disk, and a second layer on top would leave two.
		this.refuseLeftover(detail, opts.held === true);
		// Into the repository a running machine's disks are read where they lie (`stream`); what cannot be is copied the old way.
		const route = restic
			? await this.chooseRoute(detail, box, where, included, opts.held === true)
			: null;
		const stream = route?.stream === true;
		const need = included.reduce((sum, d) => sum + d.allocationBytes, 0);
		// What is made for a disk while the machine runs lies next to that disk, so the room is asked of each pool with a disk in it.
		// A running machine's disk is copied into its pool first and moved to the staging folder after, one disk at a time.
		// When the staging folder is on the file system of the pool, the staged copies and the pool copy of the largest disk
		// are on the disk together at the end: both must fit (not each on its own).
		const rooms = poolsOf(included).map((pool) => {
			const mine = included.filter((d) => d.pool === pool);
			return {
				pool,
				// what the machine may write while it is read; the pool is asked for twice that (the layers, and merging them back)
				budget: Math.max(
					MIN_BUDGET,
					Math.ceil(0.05 * mine.reduce((sum, d) => sum + d.capacityBytes, 0)),
				),
				scratch:
					detail.state !== "stopped"
						? Math.max(...mine.map((d) => d.allocationBytes))
						: 0,
			};
		});
		/** The pool on the disk of the staging folder, when a copy is staged beside its scratch copy. */
		let shared: (typeof rooms)[number] | undefined;
		let machineDir: string | undefined;
		// A machine of another box that is copied is copied in that box's pool (the scratch copy) and staged here: the two never
		// share a file system.
		if (restic) {
			// The copy is staged on neo's own disk first (restic reads the staged folder), so that is where the room must be.
			// Checked before anything is copied, so a refusal leaves no partial copy behind. Without room the backup is refused
			// (owner decision 2026-12-21), on every host: it is never saved as an unencrypted plain folder instead.
			const staging = this.deps.stagingDir ?? "/var/lib/neo/staging";
			let free: number;
			try {
				await mkdir(staging, { recursive: true, mode: 0o700 });
				free = await (this.deps.freeBytes
					? this.deps.freeBytes(staging)
					: statfs(staging).then((s) => s.bavail * s.bsize));
			} catch {
				throw new NeoError(
					"UNAVAILABLE",
					"neod's staging folder cannot be read",
				);
			}
			if (stream && free < HEAD_ROOM)
				throw new NeoError(
					"CONFLICT",
					`This backup needs about ${gb(HEAD_ROOM)} GiB free in neod's staging folder; ${gb(free)} GiB are free. Free up space and try again: it is not saved unencrypted instead.`,
				);
			// Whether the pool says it shares the disk; when it cannot say (the pool is down), assume it does.
			if (!stream && box === "local")
				for (const room of rooms)
					if (
						!shared &&
						room.scratch > 0 &&
						(await machines.guard
							.samePool?.(staging, room.pool)
							.catch(() => true)) === true
					)
						shared = room;
			// On the pool's disk the pool guard also keeps Disk > VM reserve free: counted here too, so that a backup that passes
			// this check is not refused by the guard after it, and both say the same.
			const reserve = shared
				? await (
						machines.guard.reserveBytes?.(shared.pool) ?? Promise.resolve(0)
					).catch(() => 0)
				: 0;
			const staged = need + (shared ? shared.scratch + reserve : 0);
			// Never an unencrypted copy in its place: a backup that does not fit the repository route is refused, before any copying.
			if (!stream && free < staged)
				throw new NeoError(
					"CONFLICT",
					shared
						? `This backup needs about ${gb(staged)} GiB free on the disk that the VM pool and neod's staging folder share, for its two working copies (${gb(need)} GiB for the staged copies, ${gb(shared.scratch)} GiB for the working copy of the largest disk${reserve > 0 ? `, ${gb(reserve)} GiB that Disk > VM reserve keeps free` : ""}); ${gb(free)} GiB are free. Free up space and try again: it is not saved unencrypted instead.`
						: `This backup needs about ${gb(staged)} GiB free in neod's staging folder for its working copies; ${gb(free)} GiB are free. Free up space and try again: it is not saved unencrypted instead.`,
				);
		}
		const target = restic
			? { mount: restic.mount as MountName, folder: "" }
			: (input.target ?? settings.schedule?.target);
		if (!restic) {
			if (!target)
				throw new NeoError(
					"INVALID",
					"Choose a NAS share and folder for backups first (Settings > Backups)",
				);
			const share = (await storage.list()).find(
				(m) => m.spec.name === target.mount && !m.foreign,
			);
			if (!share)
				throw new NeoError("NOT_FOUND", `No NAS share named ${target.mount}`);
			if (!share.purposes.includes("backups"))
				throw new NeoError(
					"INVALID",
					`The share ${target.mount} is not set up for backups (Disk > NAS shares)`,
				);
			machineDir = await this.machineFolder(
				target.mount,
				target.folder,
				detail.name,
				detail.id,
			);
			// The share must have room for the copies; a running machine also needs room for one pool copy at a time.
			let free: number;
			try {
				free = await onShare(
					target.mount,
					this.deps.freeBytes
						? this.deps.freeBytes(machineDir)
						: statfs(machineDir).then((s) => s.bavail * s.bsize),
					FS_DEADLINE_MS,
				);
			} catch {
				throw new NeoError(
					"UNAVAILABLE",
					`The NAS share ${target.mount} cannot be read`,
				);
			}
			if (free < need)
				throw new NeoError(
					"CONFLICT",
					`There is not enough free space on the NAS share: ${gb(need)} GB needed, ${gb(free)} GB free`,
				);
		}

		const release = opts.held
			? () => {}
			: await machines.hold(input.name, "backup");
		const taken: (() => void)[] = [];
		const unscratch = () => {
			for (const give of taken.splice(0)) give();
		};
		try {
			if (detail.state !== "stopped")
				for (const room of rooms) {
					// The staged copies share the disk with the pool copy: the pool is asked for both at once, and a request that
					// arrives meanwhile sees the room as taken.
					// (a box's unit keeps 1 GiB free on top of what merging needs, and asks for it before it makes the layer)
					const { scratch } = room;
					const asked = stream
						? 2 * room.budget + (box === "local" ? 0 : GB)
						: scratch + (room === shared ? need : 0);
					try {
						taken.push(
							await machines.guard.check({
								bytes: asked,
								purpose: "disk",
								...boxNeed(box),
								...poolNeed(room.pool),
							}),
						);
					} catch (error) {
						if (error instanceof NeoError && error.code === "CONFLICT")
							throw new NeoError(
								"CONFLICT",
								stream
									? `This backup needs about ${gb(asked)} GiB free on the disk that holds the VM pool${this.onWhere(box)}, for what ${detail.name} writes while its disks are read (the copy itself needs no room on ${box === "local" ? "this host" : where}). ${error.message}`
									: box !== "local"
										? `Not enough room on ${where} for a consistent copy of the largest disk (${gb(scratch)} GiB needed there); free some space on it and try again. ${error.message}`
										: room === shared
											? `Not enough local space for the staged backup and a consistent copy of the largest disk; free ${gb(asked)} GiB. ${error.message}`
											: `Not enough local space for a consistent copy of the largest disk; free ${gb(scratch)} GiB. ${error.message}`,
							);
						throw error;
					}
				}
			const backupId = newJobId();
			const createdAt = this.deps.clock();
			const key = encryptFirmware
				? backupFirmwareKey(this.deps.dataKey as Buffer, backupId)
				: null;
			const job = await jobs.start("vm.backup", {
				machine: detail.name,
				uuid: detail.id,
				...(box === "local" ? {} : { box, boxName: where }),
				backupId,
				kind,
				...(restic
					? {
							restic: { repoDir: restic.repoDir, image: restic.image },
							...(this.deps.stagingDir
								? { stagingDir: this.deps.stagingDir }
								: {}),
						}
					: { machineDir }),
				excludeDisks: [...exclude],
				encryptFirmware,
				keyFingerprint: this.deps.dataKey
					? keyFingerprint(this.deps.dataKey)
					: null,
				createdAt,
				neoVersion: this.deps.neoVersion ?? "unknown",
				...(stream
					? {
							route: "stream" as const,
							...(detail.state !== "stopped"
								? {
										budgetBytes: Math.max(...rooms.map((r) => r.budget)),
									}
								: {}),
						}
					: {}),
			});
			if (restic) await this.givePassword(job.id);
			this.store.insert({
				id: backupId,
				machineUuid: detail.id,
				machineName: detail.name,
				mount: (target as NonNullable<typeof target>).mount,
				path: restic
					? "restic"
					: backupRel(
							(target as NonNullable<typeof target>).folder,
							detail.name,
							detail.id,
							createdAt,
						),
				format: restic ? "restic" : "folder",
				...(restic ? { repoDir: restic.repoDir } : {}),
				kind,
				state: "running",
				startedAt: createdAt,
				finishedAt: null,
				bytes: null,
				jobId: job.id,
				verifiedAt: null,
				message:
					route?.stream === false
						? copiedBecause(
								route.why,
								// a running machine's copy is made on its own computer, a stopped one's is only staged here
								box !== "local" && detail.state !== "stopped"
									? where
									: "this host",
							)
						: null,
				consistent: null,
				firmwareEncrypted: encryptFirmware,
			});
			if (key) {
				// The key goes to the job as a file in its directory (parameters are kept in the database): read once, deleted.
				await writeFile(
					join(jobs.dirOf(job.id), FIRMWARE_KEY_FILE),
					key.toString("base64"),
					{ mode: 0o600 },
				);
			}
			holdUntilEnded(jobs, job.id, () => {
				// The job may have ended (and cleaned up) before the key was written: nothing of it stays in the folder.
				void unlink(join(jobs.dirOf(job.id), FIRMWARE_KEY_FILE)).catch(
					() => {},
				);
				unscratch();
				release();
				// A job that read the disks in place and did not get to merge them left its layer: merged now, not in an hour. Looked
				// at only here, where the job's process is gone and the machine is free again.
				if (stream) void this.recoverOverlays();
			});
			this.follow(backupId, job.id);
			return { backupId, jobId: job.id };
		} catch (error) {
			unscratch();
			release();
			throw error;
		}
	}

	/**
	 * Refuses a machine an earlier backup left on its layer, and starts the merge. `layer`: the driver already said there is
	 * one; else the machine's disks and the failed merges say.
	 */
	private refuseLeftover(
		detail: MachineDetail,
		held: boolean,
		layer = false,
	): void {
		const { name } = detail;
		const box: BoxId = detail.box ?? "local";
		if (
			!layer &&
			!this.mergePending.has(onBox(box, name)) &&
			!detail.disks.some((d) => d.volume?.includes(BACKUP_LAYER))
		)
			return;
		// the layer of a backup that runs right now is no leftover: that one says "busy"
		if (!held) this.deps.machines.assertNotBusy(name);
		void this.recoverOverlays();
		throw new NeoError(
			"CONFLICT",
			`The last backup of ${name}${this.onWhere(box)} left its working layer in place; neod merges it first. Try again in a few minutes`,
		);
	}

	/** Whether a backup into the repository reads the disks in place, or why it copies them as before. */
	private async chooseRoute(
		detail: MachineDetail,
		box: BoxId,
		where: string,
		included: MachineDetail["disks"],
		held: boolean,
	): Promise<{ stream: true } | { stream: false; why: string }> {
		const { name } = detail;
		// the driver of the machine's own computer: by the name alone another box's machine of that name could answer
		const vm = vmOn(this.deps.machines.driver, box);
		if (detail.state === "stopped") {
			const odd = included.find(
				(d) => !isVmDiskPool(d.pool) || d.format !== "qcow2",
			);
			return odd
				? {
						stream: false,
						why: `the disk ${odd.target} of ${name} is not a qcow2 image in neod's machine storage`,
					}
				: { stream: true };
		}
		const support = await vm.backupSnapshotSupport(
			name,
			included.map((d) => d.target),
		);
		if (!support.ok) {
			if (support.leftoverId) this.refuseLeftover(detail, held, true);
			return {
				stream: false,
				why:
					support.reason === NO_DIRECT_BACKUPS
						? `neod on ${where} does not know direct backups yet`
						: support.reason,
			};
		}
		// The frozen file has to be the whole disk. A running machine whose is not can still be copied by libvirt, which follows
		// what its header names.
		for (const disk of included) {
			const why = await diskProblem(
				vm,
				disk.pool as VmPoolName,
				disk.volume as string,
				disk.target,
				name,
			);
			if (why) return { stream: false, why };
		}
		return { stream: true };
	}

	/**
	 * Hands a started restic job the repository password in a file of its folder. The jobs run in units that cannot open the
	 * vault (they read images of unknown origin), so the password comes from here, once, and the file goes when the job ends.
	 */
	async givePassword(jobId: string): Promise<void> {
		if (!this.deps.restic) return;
		await handOverPassword(this.deps.jobs, this.deps.restic, jobId);
	}

	/** Keeps a row in step with its job until the job is final. */
	private follow(backupId: string, jobId: string): void {
		let unwatch: (() => void) | undefined;
		let over = false;
		unwatch = this.deps.jobs.watch(jobId, (view) => {
			if (!isFinal(view.state) || over) return;
			over = true;
			queueMicrotask(() => unwatch?.());
			this.finish(backupId, view);
		});
		if (over) unwatch();
	}

	private finish(backupId: string, view: JobView): void {
		const row = this.store.get(backupId);
		if (!row || row.state !== "running") return;
		const result = (view.result ?? {}) as {
			dir?: string;
			snapshotId?: string;
			bytes?: number;
			consistent?: string;
			firmwareEncrypted?: boolean;
			parts?: unknown;
		};
		const now = this.deps.clock();
		const isRestic = row.format === "restic";
		// The snapshots of the disks of a streamed backup: they go into the row, so anything but snapshot ids fails the backup.
		const parts = partsOf(result.parts);
		if (
			view.state === "succeeded" &&
			(parts === null || (parts && !isRestic))
		) {
			this.failRow(backupId, "The backup reported invalid snapshots", false);
			return;
		}
		if (
			view.state === "succeeded" &&
			typeof result.dir === "string" &&
			(!isRestic || typeof result.snapshotId === "string")
		) {
			const split = isRestic ? null : splitBackupRel(row.path);
			this.store.update(backupId, {
				state: "succeeded",
				finishedAt: now,
				bytes: result.bytes ?? 0,
				consistent: result.consistent ?? null,
				firmwareEncrypted: result.firmwareEncrypted ?? row.firmwareEncrypted,
				// The folder name is the job's second, which may differ from the row's when the job started late.
				path: split
					? `${split.folder}/${split.machineDir}/${result.dir}`
					: row.path,
				...(isRestic ? { snapshotId: result.snapshotId ?? null } : {}),
				...(parts ? { diskSnapshots: parts } : {}),
				message: row.message,
			});
			const done = this.view(this.store.get(backupId) as typeof row);
			try {
				this.deps.onSucceeded?.(done);
				void this.prune(done.machineUuid, done.mount).catch(
					this.err("backup retention could not run"),
				);
			} catch (error) {
				this.err("backup follow-up failed")(error);
			}
			return;
		}
		// an interrupted job did not say it failed: restic may have finished its snapshot (review 8, N3-m1)
		this.failRow(
			backupId,
			view.state === "cancelled"
				? "Cancelled"
				: view.message || "The backup failed",
			view.state === "interrupted",
		);
	}

	/**
	 * The row says `failed` and, when nobody watched it fail, the id is noted as lost: one transaction, so that a crash between the two writes cannot
	 * leave a failed row without its note (its good snapshot would be forgotten as a leftover; review 9, m16).
	 */
	private failRow(backupId: string, message: string, lost: boolean): void {
		this.deps.db.transaction(() => {
			this.store.update(backupId, {
				state: "failed",
				finishedAt: this.deps.clock(),
				message,
			});
			if (lost) this.markLost(backupId);
		});
	}

	// ---- reading ----

	view(row: ReturnType<BackupStore["get"]> & object): VmBackup {
		const exists = this.deps.machines
			.list()
			.some((m) => m.id === row.machineUuid);
		return {
			id: row.id,
			machineUuid: row.machineUuid,
			machineName: row.machineName,
			mount: row.mount as MountName,
			path: row.path,
			kind: row.kind,
			state: row.state,
			startedAt: row.startedAt,
			finishedAt: row.finishedAt,
			bytes: row.bytes,
			jobId: row.jobId,
			verifiedAt: row.verifiedAt,
			message: row.message,
			consistent: consistencyOf(row.consistent),
			firmwareEncrypted: row.firmwareEncrypted,
			format: row.format,
			machineExists: exists,
		};
	}

	list(machine?: string, limit = 200): VmBackup[] {
		return (
			machine ? this.store.byMachine(machine, limit) : this.store.all(limit)
		).map((row) => this.view(row));
	}

	get(id: string): VmBackup {
		const row = this.store.get(id);
		if (!row) throw new NeoError("NOT_FOUND", "No such backup");
		return this.view(row);
	}

	/** The backup's folder as a real path, proven to be inside the share (and a backup folder by its name). */
	async dirOf(id: string): Promise<{
		dir: string;
		row: NonNullable<ReturnType<BackupStore["get"]>>;
	}> {
		const row = this.store.get(id);
		if (!row) throw new NeoError("NOT_FOUND", "No such backup");
		if (row.format === "restic")
			throw new NeoError(
				"INVALID",
				"This backup is a snapshot of the repository, not a folder",
			);
		if (!splitBackupRel(row.path))
			throw new NeoError("INVALID", "This backup has no valid location");
		const dir = await this.deps.storage.confinedDir(
			row.mount as MountName,
			row.path,
		);
		return { dir, row };
	}

	// ---- verify and delete ----

	/** Recomputes every checksum of a backup in a job; `verifiedAt` is set when it passes. */
	async verify(id: string): Promise<{ jobId: string }> {
		const restic = await this.snapshotOf(id);
		const folder = restic ? null : await this.dirOf(id);
		const row = (restic?.row ?? folder?.row) as NonNullable<
			ReturnType<BackupStore["get"]>
		>;
		const dir = folder?.dir;
		if (row.state !== "succeeded")
			throw new NeoError("CONFLICT", "Only a finished backup can be verified");
		const job = await this.deps.jobs.start(
			"vm.backup.verify",
			restic
				? {
						backupId: id,
						restic: restic.repo,
						snapshotId: restic.snapshotId,
						...(this.deps.stagingDir
							? { stagingDir: this.deps.stagingDir }
							: {}),
					}
				: { backupId: id, dir },
		);
		if (restic) await this.givePassword(job.id);
		const unwatch = this.deps.jobs.watch(job.id, (view) => {
			if (view.state === "succeeded") {
				this.store.update(id, { verifiedAt: this.deps.clock() });
			}
			if (isFinal(view.state)) queueMicrotask(() => unwatch());
		});
		return { jobId: job.id };
	}

	/**
	 * The snapshot of a restic backup and the repository it is in; null for a folder backup. A snapshot of a repository
	 * that is not reachable now is an UNAVAILABLE, never a folder that is not there.
	 */
	async snapshotOf(id: string): Promise<{
		row: NonNullable<ReturnType<BackupStore["get"]>>;
		snapshotId: string;
		repo: ResticRepoParams;
	} | null> {
		const row = this.store.get(id);
		if (!row) throw new NeoError("NOT_FOUND", "No such backup");
		if (row.format !== "restic") return null;
		if (!row.snapshotId)
			throw new NeoError(
				"CONFLICT",
				"This backup has no snapshot (it did not finish)",
			);
		const repo = await this.deps.restic?.repo();
		if (!repo?.ok)
			throw new NeoError(
				"UNAVAILABLE",
				repo?.reason ?? "The backup repository is not set up",
			);
		return {
			row,
			snapshotId: row.snapshotId,
			// The repository the snapshot was made in (the Docker backups' target may have moved since); a row from before that was
			// recorded is looked up in the repository as it is now.
			repo: { repoDir: row.repoDir ?? repo.repoDir, image: repo.image },
		};
	}

	/**
	 * Where a disk export "to the NAS" goes: the repository when it is ready (null: the old plaintext NAS folder, on a host
	 * that has no repository set up and no state lock). A repository that is set up but not ready, and any plain folder under
	 * the state lock, is a refusal with the reason.
	 */
	async exportRepo(): Promise<ResticRepoParams | null> {
		const dest = await this.refreshDestination();
		if (dest.kind === "refused") throw new NeoError("UNAVAILABLE", dest.reason);
		return dest.kind === "repository"
			? { repoDir: dest.repoDir, image: dest.image }
			: null;
	}

	// ---- where VM backups go ----

	private dest: { at: number; value: VmDestination } | null = null;
	private destLooking = false;

	/** Where a new VM backup or export goes right now (see `decideDestination`). */
	async destination(): Promise<VmDestination> {
		const repo = this.deps.restic ? await this.deps.restic.repo() : null;
		return decideDestination({
			locked: this.deps.stateLocked?.() ?? false,
			repo,
			hasSnapshots: this.store
				.all(500)
				.some((row) => row.format === "restic" && row.state === "succeeded"),
		});
	}

	/**
	 * `destination`, remembered for Home (`attention` is synchronous) and compared with the last look: a host whose VM backups
	 * were plain folders and now go to the repository gets a one-time notice. No silent move.
	 */
	async refreshDestination(): Promise<VmDestination> {
		const value = await this.destination();
		this.dest = { at: this.deps.clock(), value };
		const now = this.deps.clock();
		const before = lastKind(this.deps.db);
		if (value.kind === "repository") {
			if (before !== "repository") {
				if (this.hasFolderHistory())
					setMovedNotice(this.deps.db, { mount: value.mount, at: now }, now);
				setLastKind(this.deps.db, "repository", now);
			}
		} else if (value.kind === "folder" && before !== "folder") {
			setLastKind(this.deps.db, "folder", now);
		}
		return value;
	}

	/** Backups that are plain folders, or VM schedules that would make some: there is something to move or to warn about. */
	private hasFolderHistory(): boolean {
		return (
			this.store.enabledSchedules().length > 0 ||
			this.store
				.all(500)
				.some((row) => row.format === "folder" && row.state === "succeeded")
		);
	}

	/** The one-time notice of the move to the repository has been read. */
	destinationSeen(): void {
		clearMovedNotice(this.deps.db);
	}

	/** The destination as the UI shows it (the machine's Backups tab, Settings > Backups). */
	async destinationView(): Promise<VmDestinationView> {
		const value = await this.refreshDestination();
		const moved = movedNotice(this.deps.db);
		return {
			kind: value.kind,
			...(value.kind === "repository" ? { mount: value.mount } : {}),
			...(value.kind === "refused" ? { reason: value.reason } : {}),
			locked: this.deps.stateLocked?.() ?? false,
			moved: moved ? { mount: moved.mount, at: moved.at } : null,
		};
	}

	/** Removes one backup (a folder from the share, or a snapshot from the repository) and its row. */
	async delete(id: string): Promise<void> {
		const restic = await this.snapshotOf(id);
		if (restic) {
			if (restic.row.state === "running")
				throw new NeoError("CONFLICT", "This backup is still running");
			await this.deps.restic?.forget(
				[restic.snapshotId, ...(restic.row.diskSnapshots ?? [])],
				restic.repo,
			);
			this.store.remove(id);
			return;
		}
		const { dir, row } = await this.dirOf(id);
		if (row.state === "running")
			throw new NeoError("CONFLICT", "This backup is still running");
		await this.deps.storage.ensureMounted(row.mount as MountName);
		// The prune job removes exactly this one folder (it is a job, not an `rm` here: see `onShareJob`).
		await this.onShareJob(
			row.mount as MountName,
			"vm.backup.prune",
			{
				dir: dirname(dir),
				remove: [splitBackupRel(row.path)?.dir as string],
				keepPartial: this.runningPartials(),
			},
			DELETE_JOB_MS,
		);
		this.store.remove(id);
	}

	// ---- helpers for the scheduler and the pruner ----

	/** Backups of a machine on one share, newest first (successful ones only). */
	succeeded(uuid: string, mount: string) {
		return this.store.succeeded(uuid, mount);
	}

	schedule(uuid: string): BackupSchedule | null {
		return this.store.settings(uuid).schedule;
	}

	/** Why a backup of this machine cannot be made now (before a move asks for one); null when it can. */
	async whyNotBackedUp(uuid: string): Promise<string | null> {
		const dest = await this.refreshDestination();
		if (dest.kind === "refused") return dest.reason;
		if (dest.kind === "folder" && !this.store.settings(uuid).schedule)
			return "No place for the backups of this machine is chosen yet (the Backups tab of the machine)";
		return null;
	}

	/** The backup a move makes of the stopped machine, to the place of the machine's schedule; the caller holds the machine. */
	async runForMove(name: string): Promise<{ jobId: string }> {
		const started = await this.run(
			{ name, target: this.settingsOf(name).schedule.target },
			"manual",
			{ held: true },
		);
		return { jobId: started.jobId };
	}

	/** The settings of one machine as the UI shows them, with the next planned time and the last success. */
	settingsOf(name: string): MachineBackupSettings {
		const machine = this.deps.machines.list().find((m) => m.name === name);
		if (!machine)
			throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
		const settings = this.store.settings(machine.id);
		const defaults = this.store.defaults();
		const schedule: BackupSchedule = settings.schedule ?? {
			enabled: false,
			at: defaults.at,
			days: defaults.days,
			// The share is chosen by the owner; until then a placeholder the UI shows as "not chosen".
			target: this.store.suggestedTarget(),
			encryptFirmware: defaults.encryptFirmware,
			excludeDisks: [],
		};
		return {
			schedule,
			retention: settings.retention,
			custom: settings.custom,
			targetChosen: settings.schedule !== null,
			nextRunAt: schedule.enabled
				? nextPlanned(
						this.deps.clock(),
						schedule.at,
						schedule.days,
						this.zone(),
					)
				: null,
			lastSuccessAt: this.store.lastSuccessAt(machine.id),
		};
	}

	/** Saves the machine's own schedule and retention; the share must exist and be meant for backups. */
	async setSchedule(
		name: string,
		schedule: BackupSchedule,
		retention: RetentionPolicy,
	): Promise<MachineBackupSettings> {
		const machine = this.deps.machines.list().find((m) => m.name === name);
		if (!machine)
			throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
		const parsed = BackupSchedule.parse(schedule);
		// The share of the schedule is only used by the plain folder route; a repository ready to take the backups needs none. It
		// is looked at when it is chosen or when backups are turned on, not when something else of the machine is saved: a machine
		// whose share went away must still be able to turn backups off, change the firmware switch and be given another share.
		const stored = this.store.settings(machine.id).schedule;
		const sameTarget =
			stored !== null &&
			stored.target.mount === parsed.target.mount &&
			stored.target.folder === parsed.target.folder;
		const turnedOn = parsed.enabled && !stored?.enabled;
		if (
			(!sameTarget || turnedOn) &&
			(await this.refreshDestination()).kind !== "repository"
		) {
			const share = (await this.deps.storage.list()).find(
				(m) => m.spec.name === parsed.target.mount && !m.foreign,
			);
			if (!share)
				throw new NeoError(
					"NOT_FOUND",
					`No NAS share named ${parsed.target.mount}`,
				);
			if (!share.purposes.includes("backups"))
				throw new NeoError(
					"INVALID",
					`The share ${parsed.target.mount} is not set up for backups (Disk > NAS shares)`,
				);
		}
		if (parsed.encryptFirmware && !this.deps.dataKey)
			throw new NeoError(
				"INVALID",
				"neod has no data key to seal the UEFI and TPM state with",
			);
		targetFolder(parsed.target.folder);
		this.store.saveSchedule(machine.id, parsed, retention, this.deps.clock());
		return this.settingsOf(name);
	}

	defaults(): BackupDefaults {
		return this.store.defaults();
	}

	setDefaults(next: BackupDefaults): BackupDefaults {
		return this.store.setDefaults(
			BackupDefaults.parse(next),
			this.deps.clock(),
		);
	}

	private zone(): string {
		return this.deps.zone?.() ?? hostZone();
	}

	// ---- retention (4.3b) ----

	/**
	 * Applies the machine's retention policy to its successful backups on one share: the ones the policy does not keep go
	 * (never the newest, whatever the policy says), and so do old `.partial-*` folders of crashed runs. A backup whose
	 * folder name cannot be parsed, or that is not a successful row, is not touched.
	 */
	async prune(uuid: string, mount: string): Promise<string[]> {
		// One prune at a time per machine: a second one starts when the first is over, from the rows as they are then.
		const run = (this.pruning.get(uuid) ?? Promise.resolve()).then(async () => [
			...(await this.pruneSnapshots(uuid)),
			...(await this.pruneFolders(uuid, mount)),
		]);
		const tail = run.catch(() => undefined);
		this.pruning.set(uuid, tail);
		void tail.then(() => {
			if (this.pruning.get(uuid) === tail) this.pruning.delete(uuid);
		});
		return run;
	}

	/** The rows the clean-up removes (`planCleanup`); none while the notes cannot be read. */
	private outOfRule<
		R extends Parameters<typeof machineRowsToRemove>[1][number],
	>(uuid: string, rows: R[]): R[] {
		try {
			const gone = machineRowsToRemove(this.deps.db, rows, {
				policy: this.store.settings(uuid).retention,
				zone: this.zone(),
				now: this.deps.clock(),
			});
			return rows.filter((row) => gone.has(row.id));
		} catch (error) {
			this.errDaily(
				"backup retention could not read the notes of backups",
				uuid,
			)(error);
			return [];
		}
	}

	/** The same policy for the backups that are snapshots: the ones it does not keep are forgotten (the weekly upkeep prunes). */
	private async pruneSnapshots(uuid: string): Promise<string[]> {
		// All of the machine's snapshots, whichever share they are on: the Docker backups' target can move, and the policy is the machine's.
		const rows = this.store
			.byMachine(uuid, 1000)
			.filter(
				(row) =>
					row.state === "succeeded" &&
					row.format === "restic" &&
					row.snapshotId,
			);
		const newest = rows[0];
		await this.forgetOrphans(uuid).catch(
			this.err("backup retention could not look for orphaned snapshots"),
		);
		if (!newest || !this.deps.restic) return [];
		const repo = await this.deps.restic.repo();
		// picked after the waits above: a note or a choice made meanwhile counts
		const drop = this.outOfRule(uuid, rows);
		if (drop.length === 0) return [];
		if (!repo.ok) {
			this.errDaily(
				"backup retention could not reach the repository",
				"",
			)(new Error(repo.reason));
			return [];
		}
		// Each snapshot is forgotten in the repository that holds it (the Docker backups' target may have moved since it was made).
		const byRepo = new Map<string, typeof drop>();
		for (const row of drop) {
			const dir = row.repoDir ?? repo.repoDir;
			byRepo.set(dir, [...(byRepo.get(dir) ?? []), row]);
		}
		// all of them now: a choice for one in the second repository would be answered and lost
		for (const row of drop) this.removing.add(row.id);
		const gone: string[] = [];
		for (const [repoDir, rows] of byRepo) {
			try {
				await this.deps.restic.forget(
					rows.flatMap((row) => [
						row.snapshotId as string,
						...(row.diskSnapshots ?? []),
					]),
					{ repoDir, image: repo.image },
				);
			} catch (error) {
				// an old repository that is not reachable now: its snapshots stay listed, the rest of the policy still applies; one report a day
				this.errDaily(
					"backup retention could not forget in an older repository",
					repoDir,
				)(error);
				continue;
			}
			for (const row of rows) {
				this.store.remove(row.id);
				gone.push(row.id);
				this.deps.onInfo?.(
					"backup retention forgot a snapshot the policy no longer keeps",
					{
						machine: uuid,
						backup: row.id,
						snapshot: row.snapshotId,
						...(row.diskSnapshots ? { disks: row.diskSnapshots } : {}),
						repoDir,
					},
				);
				this.auditForget(
					uuid,
					row.id,
					row.snapshotId as string,
					"policy",
					row.diskSnapshots ?? [],
				);
			}
		}
		for (const row of drop) this.removing.delete(row.id);
		return gone;
	}

	/**
	 * A cancelled or crashed backup can leave a snapshot behind (restic was still sending when the job went). It carries the
	 * tags `vm:<uuid>` and `backup:<id>`, and its row says `failed`: such a snapshot is forgotten once it is older than the grace.
	 * Only that positive evidence counts. A snapshot whose id has no row at all is kept (review 7, N2-I1): a rollback with the
	 * database copy, or a database restored by hand, removes the rows of good backups and leaves their snapshots. Those are
	 * logged and listed on Home. The ones of a running or a succeeded backup are never touched.
	 */
	private async forgetOrphans(uuid: string): Promise<void> {
		const port = this.deps.restic;
		if (!port) return;
		const repo = await port.repo();
		if (!repo.ok) return;
		const params = { repoDir: repo.repoDir, image: repo.image };
		const failed: { snapshot: string; backup: string }[] = [];
		const unowned: { snapshot: string; backup: string }[] = [];
		const listed = await port.snapshots(uuid, params);
		// read after the listing: a row can be marked lost while restic answers
		const lost = new Set(readLost(this.deps.db));
		const backupOf = (tags: string[]) =>
			tags.find((t) => t.startsWith("backup:"))?.slice("backup:".length);
		/** The backups that have their head: only those can be restored. */
		const headed = new Set(
			listed
				.filter((s) => s.tags.includes("part:head"))
				.map((s) => backupOf(s.tags)),
		);
		for (const snap of listed) {
			if (snap.time > this.deps.clock() - ORPHAN_GRACE_MS) continue;
			if (!snap.tags.includes(vmTag(uuid))) continue;
			const id = backupOf(snap.tags);
			if (!id) continue;
			const row = this.store.get(id);
			const found = { snapshot: snap.id, backup: id };
			// The disk of a backup that failed and never got its head (a crash, a power cut): nothing can restore it.
			if (
				row?.state === "failed" &&
				snap.tags.includes("part:disk") &&
				!headed.has(id)
			)
				failed.push(found);
			// No row, or a row that a restart or an interrupted job made `failed`: nothing says the snapshot is a leftover (review 8, N3-m1)
			else if (!row || (row.state === "failed" && lost.has(id)))
				unowned.push(found);
			else if (row.state === "failed") failed.push(found);
		}
		const before = this.unowned.get(uuid) ?? [];
		// counted by backup: a streamed one is several snapshots
		const backups = [...new Set(unowned.map((u) => u.backup))];
		if (backups.length === 0) this.unowned.delete(uuid);
		else {
			this.unowned.set(uuid, backups);
			if (backups.some((id) => !before.includes(id)))
				this.deps.onInfo?.(
					"VM backup snapshots that have no backup row are kept (a rollback or a restored database removed the rows)",
					{ machine: uuid, snapshots: unowned.map((u) => u.snapshot) },
				);
		}
		if (JSON.stringify(before) !== JSON.stringify(backups))
			this.persistUnowned();
		if (failed.length === 0) return;
		await port.forget(
			failed.map((f) => f.snapshot),
			params,
		);
		for (const f of failed) {
			this.deps.onInfo?.(
				"backup retention forgot the snapshot of a failed backup",
				{ machine: uuid, ...f },
			);
			this.auditForget(uuid, f.backup, f.snapshot, "failed backup");
		}
	}

	/** One Home item for the snapshots `forgetOrphans` kept because no row owns them (none are deleted). */
	private unownedAttention(): AttentionItem[] {
		const count = [...this.unowned.values()].reduce((n, l) => n + l.length, 0);
		if (count === 0) return [];
		const names = [...this.unowned.keys()].map(
			(uuid) =>
				this.deps.machines.list().find((m) => m.id === uuid)?.name ?? uuid,
		);
		const one = count === 1;
		return [
			{
				id: "vm-backup-snapshots-unowned",
				level: "warn",
				title: `${count} VM ${one ? "backup" : "backups"} in the repository ${one ? "has" : "have"} no entry in neod`,
				detail:
					`They are kept, nothing was deleted (e.g. after a rollback with the database copy). Machines: ${names.join(", ")}. List them with restic snapshots --tag vm:<machine uuid>.`.slice(
						0,
						500,
					),
				href: "/backups/storage",
			},
		];
	}

	private async pruneFolders(uuid: string, mount: string): Promise<string[]> {
		const rows = this.store
			.succeeded(uuid, mount)
			.filter((row) => row.format !== "restic" && splitBackupRel(row.path));
		const drop = this.outOfRule(uuid, rows);
		const newest = rows[0];
		if (!newest) return [];
		// Rows are grouped by machine folder (a target folder can change over time).
		const groups = new Map<string, typeof rows>();
		const machineOf = (row: (typeof rows)[number]) => {
			const split = splitBackupRel(row.path) as NonNullable<
				ReturnType<typeof splitBackupRel>
			>;
			return `${split.folder}/${split.machineDir}`;
		};
		groups.set(machineOf(newest), []);
		for (const row of drop) {
			const key = machineOf(row);
			groups.set(key, [...(groups.get(key) ?? []), row]);
		}
		// from the pick on: a choice made now would be answered and lost
		for (const row of drop) this.removing.add(row.id);
		const running = new Set(this.runningPartials());
		const removedIds: string[] = [];
		for (const [rel, victims] of groups) {
			let dir: string;
			try {
				dir = await this.deps.storage.confinedDir(mount as MountName, rel);
			} catch (error) {
				this.err("a backup folder could not be reached for retention")(error);
				for (const row of victims) this.removing.delete(row.id);
				continue;
			}
			const job = await this.deps.jobs
				.start("vm.backup.prune", {
					dir,
					remove: victims.map((row) => splitBackupRel(row.path)?.dir as string),
					keepPartial: [...running],
				})
				.catch((error) => {
					// no job holds these: the groups already started keep theirs
					for (const row of drop)
						if (!removedIds.includes(row.id)) this.removing.delete(row.id);
					throw error;
				});
			const ids = victims.map((row) => row.id);
			const unwatch = this.deps.jobs.watch(job.id, (view) => {
				if (!isFinal(view.state)) return;
				queueMicrotask(() => unwatch());
				if (view.state === "succeeded")
					for (const id of ids) this.store.remove(id);
				for (const id of ids) this.removing.delete(id);
			});
			removedIds.push(...ids);
		}
		return removedIds;
	}

	// ---- scheduling (4.3b) ----

	/** The scheduler's view of machines: due when the last planned time has no attempt of its own after it. */
	machineKind(): SubjectKind {
		const { machines } = this.deps;
		return {
			due: async (now) => {
				const out: BackupSubject[] = [];
				for (const {
					uuid,
					schedule,
					updatedAt,
				} of this.store.enabledSchedules()) {
					const machine = machines.list().find((m) => m.id === uuid);
					if (!machine) continue;
					// The box of a machine is away: nothing can be copied. That is a missed run, not a failed one (no row, no retry
					// every 30 s): it is looked at again each time, and runs when the box is back, if that is within the day.
					if (machine.offline) continue;
					const planned = lastPlanned(
						now,
						schedule.at,
						schedule.days,
						this.zone(),
					);
					if (planned === null) continue;
					if (machine.box !== "local" && now - planned > MISSED_AFTER_MS)
						continue;
					const last = this.store.lastAttempt(uuid);
					if (last?.state === "running") continue;
					// A schedule saved after its time of the day waits for the next one; a failed run counts as the run for that time.
					if (planned > Math.max(updatedAt, last?.startedAt ?? 0))
						out.push({ kind: "machine", uuid });
				}
				return out;
			},
			start: async (subject) => {
				if (subject.kind !== "machine")
					throw new NeoError("INVALID", "Not a machine");
				const machine = machines.list().find((m) => m.id === subject.uuid);
				if (!machine) throw new NeoError("NOT_FOUND", "The machine is gone");
				const started = await this.run({ name: machine.name }, "scheduled");
				return started.jobId;
			},
			failed: (subject, error) => {
				if (subject.kind !== "machine") return;
				const machine = machines.list().find((m) => m.id === subject.uuid);
				const settings = this.store.settings(subject.uuid);
				if (!machine || !settings.schedule) return;
				// The box went away between "due" and the start: missed, not failed.
				if (
					machine.box !== "local" &&
					error instanceof NeoError &&
					error.code === "UNAVAILABLE" &&
					(machine.offline || /is away right now/.test(error.message))
				)
					return;
				// The failure is a row, so the machine's history and Home show it, and the missed time is not retried every 30 s.
				this.store.insert({
					id: newJobId(),
					machineUuid: subject.uuid,
					machineName: machine.name,
					mount: settings.schedule.target.mount,
					path: `${settings.schedule.target.folder}/${machineDirName(machine.name, subject.uuid)}/${backupDirName(this.deps.clock())}`,
					kind: "scheduled",
					state: "failed",
					startedAt: this.deps.clock(),
					finishedAt: this.deps.clock(),
					bytes: null,
					jobId: null,
					verifiedAt: null,
					message:
						error instanceof Error
							? error.message
							: "The backup could not start",
					consistent: null,
					firmwareEncrypted: false,
				});
			},
		};
	}

	/**
	 * Home items about the machines' backups that are not about one item: where they go and snapshots nobody owns. A failed or overdue
	 * backup of a machine is the items layer's (`ItemsService.attention`), so it is not told twice.
	 */
	attention(): AttentionItem[] {
		const now = this.deps.clock();
		return [
			...this.destinationAttention(now),
			...this.unownedAttention(),
			...this.lookAttention(),
			...this.mergeAttention(),
			...this.keptAttention(),
			...this.unreadAttention(),
			...this.oldDiskAttention(),
			...this.firmwareAttention(),
		];
	}

	// ---- old disks a restore had to leave behind (m-M) ----

	/** The disks a restore could not delete, as they are remembered. */
	oldDisks(): OldDisk[] {
		return readOldDisks(this.deps.db);
	}

	/**
	 * Remembers disks a finished restore left in a pool (its result lists them: another machine or a snapshot still used them), so that
	 * they are shown until they are gone. `sweepOldDisks` removes them by itself once nothing uses them.
	 */
	async recordOldDisks(
		box: BoxId,
		machine: { name: string; uuid: string },
		disks: { pool: string; volume: string; why: string }[],
		opts: { manual?: boolean } = {},
	): Promise<void> {
		if (disks.length === 0) return;
		const vm = vmOn(this.deps.machines.driver, box);
		// The machine as the box has it now: a volume that is one of ITS disks is not an old disk (a later machine of the same name).
		const now = await vm.get(machine.name).catch(() => null);
		const found: OldDisk[] = [];
		for (const disk of disks) {
			// Only the machine pool: the holder check answers "no holders" for any other pool, which is not a fact about the disk.
			if (!isVmDiskPool(disk.pool)) continue;
			if (
				now?.disks.some((d) => d.pool === disk.pool && d.volume === disk.volume)
			)
				continue;
			const capacityBytes = await vm
				.volumes(disk.pool as never)
				.then(
					(list) =>
						list.find((v) => v.name === disk.volume)?.capacityBytes ?? null,
				)
				.catch(() => null);
			found.push({
				box,
				pool: disk.pool,
				volume: disk.volume,
				machine: machine.name,
				machineUuid: machine.uuid,
				why: disk.why,
				since: this.deps.clock(),
				capacityBytes,
				...(opts.manual ? { manual: true } : {}),
			});
		}
		// read here and not before: others work on the list while the box is asked
		const list = readOldDisks(this.deps.db);
		for (const disk of found) {
			const at = list.findIndex((d) => sameOldDisk(d, disk));
			if (at < 0) list.push(disk);
			// only the owner removes it from now on; the other way round nothing changes
			else if (disk.manual && !list[at]?.manual) list[at] = disk;
		}
		writeOldDisks(this.deps.db, list, this.deps.clock());
	}

	/**
	 * Removes an old disk the owner asked to be removed. Refused while a machine holds it (the machines are named): the owner removes
	 * that machine or its snapshot first. A disk that is gone already only leaves the list.
	 */
	async removeOldDisk(box: BoxId, pool: string, volume: string): Promise<void> {
		const asked = { box, pool, volume };
		if (!readOldDisks(this.deps.db).some((d) => sameOldDisk(d, asked)))
			throw new NeoError("NOT_FOUND", "That disk is not on the list");
		if (!isVmDiskPool(pool))
			throw new NeoError(
				"INVALID",
				"Only a disk of the machine pool can be removed here",
			);
		if (this.deps.machines.originals?.isKept(box, pool, volume))
			throw new NeoError(
				"CONFLICT",
				"This disk belongs to the original of a machine that was moved to another box; delete the original from the machine list",
			);
		const vm = vmOn(this.deps.machines.driver, box);
		const exists = (await vm.volumes(pool as never)).some(
			(v) => v.name === volume,
		);
		if (exists) {
			const holders = await vm.volumeHolders(pool as never, volume);
			if (holders.length > 0)
				throw new NeoError(
					"CONFLICT",
					`${holders.join(", ")} still uses this disk: remove the machine, or its snapshots, first`,
				);
			if (this.moving(asked))
				throw new NeoError(
					"CONFLICT",
					"A move of a machine's disk still needs this file. Try again when it is over",
				);
			await vm.deleteVolume(pool as never, volume);
		}
		this.dropOldDisks([asked]);
	}

	/**
	 * Works the list off: a disk that is gone leaves it, one that nothing holds any more (and still is the size it was) is removed. A box
	 * that is away is left for later.
	 */
	async sweepOldDisks(): Promise<void> {
		const have = readOldDisks(this.deps.db);
		if (have.length === 0) return;
		const gone: OldDisk[] = [];
		for (const disk of have) {
			try {
				// not a pool whose holders can be asked: it stays on the list, untouched
				if (!isVmDiskPool(disk.pool)) continue;
				const vm = vmOn(this.deps.machines.driver, disk.box as BoxId);
				const found = (await vm.volumes(disk.pool as never)).find(
					(v) => v.name === disk.volume,
				);
				if (!found) {
					gone.push(disk);
					continue;
				}
				// the original of a moved machine is held by no definition: it is not an old disk to be cleaned up
				if (
					this.deps.machines.originals?.isKept(
						disk.box as BoxId,
						disk.pool,
						disk.volume,
					)
				)
					continue;
				const holders = await vm.volumeHolders(disk.pool as never, disk.volume);
				const same =
					disk.capacityBytes === null ||
					found.capacityBytes === disk.capacityBytes;
				// asked again: it can have become one that only the owner removes since the list was read
				const now = readOldDisks(this.deps.db).find((d) =>
					sameOldDisk(d, disk),
				);
				if (
					holders.length === 0 &&
					same &&
					now &&
					!now.manual &&
					!this.moving(disk)
				) {
					await vm.deleteVolume(disk.pool as never, disk.volume);
					gone.push(disk);
				}
			} catch (error) {
				// a box that was forgotten has nothing to show or to clean: the entry goes with it
				if (
					error instanceof NeoError &&
					error.code === "NOT_FOUND" &&
					/no such box/i.test(error.message)
				)
					gone.push(disk);
				else if (!(error instanceof NeoError && error.code === "UNAVAILABLE"))
					this.err("an old disk could not be looked at")(error);
			}
		}
		this.dropOldDisks(gone);
	}

	/** A move of a machine's disk is not over and may still need this file. */
	private moving(at: Pick<OldDisk, "box" | "pool" | "volume">): boolean {
		return (
			at.box === "local" &&
			new DiskMoveNotes(this.deps.db, this.deps.clock).names(at)
		);
	}

	/** Makes an entry of the list one that only the owner removes. A file that is not on it is not put there. */
	keepOldDisk(box: BoxId, pool: string, volume: string): void {
		const list = readOldDisks(this.deps.db);
		const at = list.find((d) => sameOldDisk(d, { box, pool, volume }));
		if (!at || at.manual) return;
		at.manual = true;
		writeOldDisks(this.deps.db, list, this.deps.clock());
	}

	/** Takes these off the list as it is now; what was put there in the meantime stays. */
	private dropOldDisks(gone: Pick<OldDisk, "box" | "pool" | "volume">[]): void {
		if (gone.length === 0) return;
		writeOldDisks(
			this.deps.db,
			readOldDisks(this.deps.db).filter(
				(d) => !gone.some((g) => sameOldDisk(d, g)),
			),
			this.deps.clock(),
		);
	}

	/**
	 * Records the disks a succeeded restore says it left, ONCE per job, whoever asks first (the end of the job or a later sweep): the
	 * job's folder is marked before anything is recorded. A restore job stays in the store for ever, and a volume of the same name that
	 * turns up later (a new machine of that name, a disk its owner kept) is not the disk this job left. A job that cannot be marked is
	 * not recorded: an old disk that stays unlisted is a leak, one that is listed again could be removed.
	 */
	async recordLeftDisks(view: JobView): Promise<void> {
		if (view.state !== "succeeded") return;
		const result = view.result as {
			box?: string;
			name?: string;
			uuid?: string;
			leftDisks?: { pool: string; volume: string; why: string }[];
		} | null;
		if (!result?.name || !result.uuid || !Array.isArray(result.leftDisks))
			return;
		const left = result.leftDisks.filter(
			(d) =>
				typeof d?.pool === "string" &&
				typeof d?.volume === "string" &&
				typeof d?.why === "string",
		);
		if (left.length === 0) return;
		const dir = this.deps.jobs.dirOf(view.id);
		if (oldDisksRecorded(dir)) return;
		try {
			markOldDisksRecorded(dir);
		} catch (error) {
			this.err("the old disks of a restore could not be marked")(error);
			return;
		}
		await this.recordOldDisks(
			(result.box ?? "local") as BoxId,
			{ name: result.name, uuid: result.uuid },
			left,
		);
	}

	/**
	 * Finds the old disks of restores that nobody remembered: a restore that ended while this process was not watching (a restart in
	 * between), and one that was killed after it had switched the machine. Both leave the facts in the job store and the job's folder, not
	 * in a listener. A finished restore says in its result which disks it could not delete; one that did not succeed has written down the
	 * disks it was about to give up (`old-disks.json`): those that no machine holds any more are recorded, for the owner to look at (a
	 * killed restore may have left the machine on the restored disks, so they are never removed by themselves). Recording is idempotent.
	 */
	async recoverOldDisks(): Promise<void> {
		const { jobs } = this.deps;
		for (const view of jobs.list({ kind: "vm.restore" })) {
			if (!isFinal(view.state)) continue;
			if (view.state === "succeeded") {
				await this.recordLeftDisks(view);
				continue;
			}
			const note = readOldDisksNote(jobs.dirOf(view.id));
			if (!note) continue;
			try {
				const vm = vmOn(this.deps.machines.driver, note.box);
				const orphans: { pool: string; volume: string; why: string }[] = [];
				for (const disk of note.disks) {
					const there = (await vm.volumes(disk.pool as never)).some(
						(v) => v.name === disk.volume,
					);
					if (!there) continue;
					if (
						(await vm.volumeHolders(disk.pool as never, disk.volume)).length > 0
					)
						continue;
					orphans.push({
						...disk,
						why: "a restore of the machine was interrupted after it had switched the machine to the restored disks, so the machine may be on those; look at it first",
					});
				}
				await this.recordOldDisks(
					note.box,
					{ name: note.machine, uuid: note.uuid },
					orphans,
					{ manual: true },
				);
				// looked at once: what was held by a machine then is the machine's (a later change of it is not this job's doing)
				dropOldDisksNote(jobs.dirOf(view.id));
			} catch (error) {
				// a box that is away is looked at again at the next pass; one that was forgotten has nothing to look at
				const forgotten =
					error instanceof NeoError &&
					error.code === "NOT_FOUND" &&
					/no such box/i.test(error.message);
				if (forgotten) dropOldDisksNote(jobs.dirOf(view.id));
				else if (!(error instanceof NeoError && error.code === "UNAVAILABLE"))
					this.err("the old disks of a restore could not be looked at")(error);
			}
		}
	}

	/**
	 * Settles the UEFI and TPM state of restores that did not end it themselves: a panel that was killed in the middle, a box that was
	 * away during the undo, a settle that failed. Each such job left `firmware-pending.json`. What is done is decided by what the box says
	 * NOW (see `settleFirmware`), never by the note, and only for a restore that is over and when no restore of that machine runs. The note
	 * goes when the box has been put right; a box that is away or a machine that runs is left for the next pass.
	 */
	async recoverFirmware(): Promise<void> {
		const { jobs, machines } = this.deps;
		const running = new Set(
			jobs.list({ active: true, kind: "vm.restore" }).map((job) => job.target),
		);
		const notices = new Map<string, AttentionItem>();
		for (const { jobId, note } of this.firmwareNotes()) {
			const shown = this.firmwareNotices.get(jobId);
			// One actor per machine (I-2): a restore of it, a panel operation or another pass has it now; looked at again next time.
			let release: (() => void) | null = null;
			if (!running.has(note.machine))
				release = await machines
					.hold(note.machine, "restore", note.box)
					.catch(() => null);
			if (!release) {
				if (shown) notices.set(jobId, shown);
				continue;
			}
			try {
				const outcome = await this.firmwareOutcome(jobId, note);
				if (outcome.kind === "done") this.dropFirmwareNote(jobId);
				else if (outcome.notice)
					notices.set(
						jobId,
						this.firmwareItem(
							jobId,
							note,
							outcome.notice,
							outcome.kind === "ask" ? { back: outcome.back === true } : null,
						),
					);
			} finally {
				release();
			}
		}
		// a note that went while this pass ran (a restore or the owner's choice let go of it) takes its item with it (m-C)
		for (const jobId of notices.keys())
			if (!readFirmwarePending(jobs.dirOf(jobId))) notices.delete(jobId);
		this.firmwareNotices = notices;
	}

	/** The notes of restores that are over, by job id; only those of one machine on one box when `of` is given. */
	private firmwareNotes(of?: {
		box: BoxId;
		uuid: string;
	}): { jobId: string; note: FirmwarePending }[] {
		const { jobs } = this.deps;
		const out: { jobId: string; note: FirmwarePending }[] = [];
		for (const view of jobs.list({ kind: "vm.restore" })) {
			if (!isFinal(view.state)) continue;
			const note = readFirmwarePending(jobs.dirOf(view.id));
			if (!note || (of && (note.box !== of.box || note.uuid !== of.uuid)))
				continue;
			out.push({ jobId: view.id, note });
		}
		return out;
	}

	/**
	 * Whether a restore of the machine (by UUID, on any box) still has a note: kept UEFI and TPM files it owns, or a choice that waits for
	 * the owner. A move of such a machine is refused until the note is gone (a move acts on the same files).
	 */
	hasOpenFirmware(uuid: string): boolean {
		return this.firmwareNotes().some((n) => n.note.uuid === uuid);
	}

	/** The note is done with: it goes, and its Home item with it. */
	private dropFirmwareNote(jobId: string): void {
		dropFirmwarePending(this.deps.jobs.dirOf(jobId));
		this.firmwareNotices.delete(jobId);
		this.firmwareErrors.delete(jobId);
	}

	/**
	 * Before a restore over a machine (under the restore's hold, before any disk is copied: m-3): the notes of earlier restores of that
	 * machine are worked off first. One that neo finishes by the facts goes; one that waits for the owner goes too, because restoring
	 * again is a way out its Home item names (its kept state is let go); one that waits for the box or a stop refuses the restore.
	 */
	async finishFirmwareBefore(
		box: BoxId,
		machine: { name: string; uuid: string },
	): Promise<void> {
		for (const { jobId, note } of this.firmwareNotes({
			box,
			uuid: machine.uuid,
		})) {
			const outcome = await this.firmwareOutcome(jobId, note);
			if (outcome.kind === "ask") await this.letGo(note, machine.name);
			else if (outcome.kind === "wait")
				throw new NeoError(
					"CONFLICT",
					`An earlier restore of ${machine.name} has not finished with its UEFI and TPM state yet${outcome.notice ? ` (${outcome.notice.title})` : ""}. Try again later`,
				);
			this.dropFirmwareNote(jobId);
		}
	}

	/** The machine keeps the state it has: what the restore staged and what it kept go (the helper keeps a copy). */
	private async letGo(note: FirmwarePending, name: string): Promise<void> {
		await this.firmwareStep(note, name, "discard");
		await this.firmwareStep(note, name, "settle");
	}

	/**
	 * The owner's choice on the Home item of a restore whose UEFI and TPM state neo left as it was (N-2): `leave` keeps the machine's
	 * state as it is and clears away what the restore staged and kept; `back` puts the kept earlier state back (only where it fits the
	 * disks the machine is on). Under the machine's hold, like the sweep, and only after the facts were looked at again: a note that
	 * neo can finish by itself now is finished instead, one that waits for the box or a stop refuses. Afterwards the note, the kept
	 * copies and the Home item are gone.
	 */
	async chooseFirmware(input: {
		jobId: string;
		choice: "leave" | "back";
		confirmName: string;
	}): Promise<{ machine: string }> {
		const found = this.firmwareNotes().find((n) => n.jobId === input.jobId);
		if (!found)
			throw new NeoError(
				"NOT_FOUND",
				"This restore has nothing left to decide; neo has finished it",
			);
		const { note } = found;
		const m = note.machine;
		if (input.confirmName !== m)
			throw new NeoError("INVALID", `Type ${m} to confirm`);
		const release = await this.deps.machines.hold(m, "restore", note.box);
		try {
			const outcome = await this.firmwareOutcome(input.jobId, note);
			if (outcome.kind === "done") {
				this.dropFirmwareNote(input.jobId);
				return { machine: m };
			}
			if (outcome.kind === "wait")
				throw new NeoError(
					"CONFLICT",
					outcome.notice
						? `${outcome.notice.title}. Try again after it has stopped`
						: `The box of ${m} cannot be reached now. Try again later`,
				);
			if (input.choice === "back") {
				if (!outcome.back)
					throw new NeoError(
						"CONFLICT",
						`The earlier UEFI and TPM state does not fit the disks ${m} is on; only "Leave it as it is" can be chosen`,
					);
				// the owner chose it, knowing what the guest wrote since: no fingerprint
				await this.firmwareStep(note, m, "revert").catch((error: unknown) => {
					if (
						error instanceof NeoError &&
						error.code === "CONFLICT" &&
						/is running/.test(error.message)
					)
						throw new NeoError("CONFLICT", `Shut down ${m} first`);
					throw error;
				});
			}
			await this.letGo(note, m);
			this.dropFirmwareNote(input.jobId);
			return { machine: m };
		} finally {
			release();
		}
	}

	/** One `vm.firmware.write` step for a note's machine on its box. */
	private firmwareStep(
		note: FirmwarePending,
		name: string,
		step: FirmwareStep,
		extra: {
			keep?: boolean;
			expect?: FirmwareFingerprint;
			was?: FirmwareFingerprint;
		} = {},
	): Promise<unknown> {
		const driver = this.deps.machines.driver;
		const helper =
			note.box === "local"
				? this.deps.helper
				: helperOn(driver, this.deps.helper as HelperClient, note.box);
		if (!helper)
			throw new NeoError("UNAVAILABLE", "No helper to settle the state with");
		return helper.call("vm.firmware.write", {
			name,
			uuid: note.uuid,
			step,
			...extra,
		});
	}

	/**
	 * What a note comes to now; errors are facts too (a box away, a machine that runs). Any other error is logged and looked at again
	 * at the next look; when it comes back, the owner is asked instead of neo trying for ever in silence (N-1).
	 */
	private async firmwareOutcome(
		jobId: string,
		note: FirmwarePending,
	): Promise<FirmwareOutcome> {
		try {
			const outcome = await this.decideFirmware(note);
			this.firmwareErrors.delete(jobId);
			return outcome;
		} catch (error) {
			if (error instanceof NeoError) {
				// a box that was forgotten has no machine and no files left to look at
				if (error.code === "NOT_FOUND" && /no such box/i.test(error.message))
					return { kind: "done" };
				if (error.code === "UNAVAILABLE") return { kind: "wait" };
				if (error.code === "CONFLICT" && /is running/.test(error.message))
					return {
						kind: "wait",
						notice: {
							title: `${note.machine} was started before neo had finished its restore`,
							detail: `Its UEFI and TPM state may not be the one of the disks it is on. neo changes nothing while it runs and looks again after it has stopped.`,
						},
					};
			}
			this.err("the UEFI and TPM state of a restore could not be settled")(
				error,
			);
			const seen = (this.firmwareErrors.get(jobId) ?? 0) + 1;
			this.firmwareErrors.set(jobId, seen);
			if (seen < FIRMWARE_ERRORS_BEFORE_ASK) return { kind: "wait" };
			return ask(
				`neo could not finish the UEFI and TPM state of ${note.machine}`,
				`A restore of ${note.machine} did not finish, and the box answered with an error each time neo tried to finish it (the error is in neod's log). neo changed nothing more.`,
			);
		}
	}

	/**
	 * Decides by what the box says now, never by the note alone, and replaces live firmware files only while they hold what the restore
	 * wrote down (`before`/`after`, checked by the helper): a machine that has run since keeps its state, and the owner is asked.
	 * - The machine (by UUID) is gone: nothing stands on its files; its staged and kept files go (only files of its UUID).
	 * - It is on its old disks: the old state is put back (`revert`), or only the staged files go when nothing was committed.
	 * - It is on the restored disks: the restore is finished forward (`commit`, kept), and the kept copy goes once the old disks it
	 *   belongs to are gone (or the owner keeps them on purpose).
	 * - Anything else (renamed, on other disks, a note without fingerprints): nothing is changed, the owner is asked.
	 */
	private async decideFirmware(
		note: FirmwarePending,
	): Promise<FirmwareOutcome> {
		const vm: VmDriver = vmOn(this.deps.machines.driver, note.box);
		const m = note.machine;
		const again = (name: string) =>
			`Restore ${name} again to end this; what neo kept is let go then.`;
		const found = (await vm.list()).find((x) => x.id === note.uuid);
		if (!found) {
			const named = await vm.get(m);
			if (named?.id === note.uuid) return { kind: "wait" };
			await this.firmwareStep(note, m, "discard");
			await this.firmwareStep(note, m, "settle");
			return { kind: "done" };
		}
		if (found.name !== m)
			return ask(
				`A restore of ${m} did not finish its UEFI and TPM state`,
				`${m} was renamed to ${found.name} before neo had finished the UEFI and TPM state of its restore. neo changed nothing. ${again(found.name)}`,
			);
		const detail = await vm.get(m);
		if (!detail || detail.id !== note.uuid) return { kind: "wait" };
		const onRestored = detail.disks.some(
			(d) => d.volume !== null && note.volumes.includes(d.volume),
		);
		// old disks that are no pool volumes are not written down: then "not on the restored ones" is "on the old ones" (m-D)
		const onOld =
			note.oldVolumes.length === 0
				? !onRestored
				: detail.disks.some((d) =>
						note.oldVolumes.some(
							(o) => o.pool === d.pool && o.volume === d.volume,
						),
					);
		const unclear = ask(
			`A restore of ${m} did not finish its UEFI and TPM state`,
			`${m} is not on the disks neo expected after an interrupted restore, so neo changed nothing of its UEFI and TPM state. ${again(m)}`,
		);
		if (onRestored === onOld) return unclear;
		const changed = (error: unknown) =>
			error instanceof NeoError &&
			error.code === "CONFLICT" &&
			error.message.includes(FIRMWARE_CHANGED);
		if (onOld) {
			if (!note.after) return unclear;
			try {
				await this.firmwareStep(note, m, "revert", {
					expect: note.after,
					...(note.before ? { was: note.before } : {}),
				});
				return { kind: "done" };
			} catch (error) {
				if (!changed(error)) throw error;
				return ask(
					`${m} runs with the UEFI and TPM state of a backup`,
					`A restore of ${m} failed and its old disks are back, but ${m} has run since with the UEFI and TPM state of the backup. neo changed nothing and keeps the state ${m} had before beside it. ${again(m)}`,
					true,
				);
			}
		}
		if (!note.before) return unclear;
		try {
			await this.firmwareStep(note, m, "commit", {
				...(note.overwrite ? { keep: true } : {}),
				expect: note.before,
			});
		} catch (error) {
			if (changed(error))
				return ask(
					`${m} runs with the UEFI and TPM state it had before a restore`,
					`A restore of ${m} stopped after it had switched the disks, and ${m} has run since with its earlier UEFI and TPM state. neo changed nothing, so nothing ${m} wrote is lost. Restore ${m} again to finish the restore.`,
				);
			// "Nothing is staged": the commit was done
			if (
				!(
					error instanceof NeoError &&
					error.code === "NOT_FOUND" &&
					/Nothing is staged/.test(error.message)
				)
			)
				throw error;
		}
		// a new machine keeps nothing; a commit cut off while it deleted the old files may have left some (they are no state of it)
		if (!note.overwrite) {
			await this.firmwareStep(note, m, "settle");
			return { kind: "done" };
		}
		// The state from before belongs to the old disks: it is kept as long as one of them is there and the owner did not keep them.
		if (!note.oldDisksKept) {
			const left: string[] = [];
			for (const old of note.oldVolumes)
				if (
					(await vm.volumes(old.pool as never)).some(
						(v) => v.name === old.volume,
					)
				)
					left.push(old.volume);
			if (left.length > 0)
				return ask(
					`The earlier UEFI and TPM state of ${m} is kept`,
					`A restore of ${m} was interrupted after its disks and its UEFI and TPM state were switched. The state ${m} had before is kept as long as its old disk ${left.join(", ")} is there, because they belong together. It goes by itself once you remove that disk; restoring ${m} again lets it go too.`,
				);
		}
		await this.firmwareStep(note, m, "settle");
		return { kind: "done" };
	}

	private firmwareAttention(): AttentionItem[] {
		return [...this.firmwareNotices.values()];
	}

	/** The Home item of a note; one that waits for the owner has the owner's choices (`chooseFirmware`). */
	private firmwareItem(
		jobId: string,
		note: FirmwarePending,
		notice: { title: string; detail: string },
		/** Set for a note that waits for the owner. */
		choice: { back: boolean } | null,
	): AttentionItem {
		return {
			id: `restore-firmware:${jobId}`,
			level: "warn",
			title: notice.title.slice(0, 300),
			detail: notice.detail.slice(0, 500),
			href: `/backups/item/${machineItemId(note.uuid)}`,
			...(choice
				? {
						action: {
							kind: "restore-firmware" as const,
							jobId,
							machine: note.machine,
							back: choice.back,
						},
					}
				: {}),
		};
	}

	private oldDiskAttention(): AttentionItem[] {
		return this.oldDisks().map((d) => {
			const shared = {
				id: `old-disk:${d.box}:${d.pool}:${d.volume}`,
				level: "warn" as const,
				href: `/backups/item/${machineItemId(d.machineUuid)}`,
			};
			if (!d.manual)
				return {
					...shared,
					title: `An old disk of ${d.machine} is still in ${d.box === "local" ? "the pool" : `the pool of ${this.boxLabel(d.box as BoxId)}`}`,
					detail: `${d.volume} was replaced by a restore but ${d.why}, so it stays and uses space. It is removed by itself as soon as nothing uses it, or you can remove it by hand.`,
				};
			const place = placeOfPool(d.pool) ?? "system";
			const where =
				d.box !== "local"
					? this.boxLabel(d.box as BoxId)
					: place === "system"
						? "the system disk"
						: this.deps.machines.places.nameOf(place);
			const size =
				d.capacityBytes === null
					? ""
					: ` (up to ${(d.capacityBytes / 2 ** 30).toFixed(1)} GiB)`;
			return {
				...shared,
				title: `An old disk of ${d.machine} is still on ${where}`,
				detail: `neod keeps ${d.volume}${size}: ${d.why}. It uses space until you remove it.`,
			};
		});
	}

	/**
	 * Home items about where VM backups go (spec section 5): plain folders while there is no repository, the one-time notice of a
	 * move to it, and a backup that was saved as a plain folder for lack of room. The destination is looked up in the background
	 * (this list is synchronous): the first call after a start shows what is known by then.
	 */
	private destinationAttention(now: number): AttentionItem[] {
		if (!this.deps.restic) return [];
		if (!this.destLooking && (!this.dest || now - this.dest.at > DEST_TTL_MS)) {
			this.destLooking = true;
			void this.refreshDestination()
				.catch(this.err("the place of the VM backups could not be looked up"))
				.finally(() => {
					this.destLooking = false;
				});
		}
		const items: AttentionItem[] = [];
		if (this.dest?.value.kind === "folder" && this.hasFolderHistory())
			items.push({
				id: "vm-backups-plain",
				level: "warn",
				title: "VM backups are not encrypted",
				detail:
					"They are saved as plain folders on the NAS share. Set up the backup repository (Backups > Docker) to encrypt them.",
				href: "/backups/storage",
			});
		const moved = movedNotice(this.deps.db);
		if (moved)
			items.push({
				id: "vm-backups-moved",
				level: "warn",
				title: "VM backups now go to the backup repository",
				detail: `From now on they are saved encrypted in the repository on the share ${moved.mount}, not as plain folders. Older plain copies stay where they are (Backups lists them).`,
				href: "/backups/storage",
			});
		for (const machine of this.deps.machines.list()) {
			const newest = this.store.byMachine(machine.id, 1)[0];
			if (newest?.state === "succeeded" && newest.message === FALLBACK_NOTE)
				items.push({
					id: `backup-not-encrypted:${machine.id}`,
					level: "warn",
					title: `The last backup of ${machine.name} was not encrypted`,
					detail: `${FALLBACK_NOTE} A backup is no longer saved this way: the next one goes to the repository when there is room, and is refused with the room it needs when there is not.`,
					href: `/backups/item/${machineItemId(machine.id)}`,
				});
		}
		return items;
	}
}

export const newBackupId = (): string => {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	let id = "";
	// randomInt rejects the values that would make some characters likelier than others (a byte modulo 36 does).
	for (let i = 0; i < 12; i++)
		id += alphabet.charAt(randomInt(alphabet.length));
	return id;
};
