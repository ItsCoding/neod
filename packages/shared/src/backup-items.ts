import { z } from "zod";
import { BackupKeep, BackupNoteText } from "./backup-keep.js";
import { BindKey, HostFolderExclude, HostFolderPath } from "./backup-paths.js";
import {
	ServerContainerConfig,
	ServerFoldersConfig,
	ServerProjectConfig,
} from "./backup-servers.js";
import {
	BackupConsistency,
	BackupTarget,
	ClockTime,
	RetentionPolicy,
	Weekday,
} from "./backups.js";
import { StackBackupConfig } from "./docker-backups.js";
import { ICloudSettings } from "./icloud.js";
import { BoxId } from "./ids.js";
import { JobId } from "./jobs.js";
import { DiskTarget, MachineName, PoolName } from "./machines.js";
import { SnapshotSelection } from "./snapshot-paths.js";
import { ServiceName } from "./stack-names.js";
import {
	AbsolutePath,
	EpochMs,
	NormalisedAbsolutePath,
	noControl,
} from "./terminal.js";

// Backup items (refine round, spec sections 3, 6a and 8): one list of everything that is backed up, whatever it is. An item is
// neo itself, a machine, a stack, a set of folders of this host or (from B6) a folder or compose project of another server.
// One state rule, one strip, one runs view and one restore request serve every kind.

export const BackupItemKind = z.enum([
	"neo",
	"machine",
	"stack",
	"host-folders",
	"server-folders",
	"server-project",
	"server-container",
	"icloud",
]);
export type BackupItemKind = z.infer<typeof BackupItemKind>;

/** The order the scheduler runs kinds in, and the order lists show them in. */
export const BACKUP_KIND_ORDER: readonly BackupItemKind[] = [
	"machine",
	"stack",
	"neo",
	"host-folders",
	"server-folders",
	"server-project",
	"server-container",
	"icloud",
];

/**
 * The id of an item. Items of subjects that exist already derive it (`neo`, `vm-<uuid>`, `stack-<stackId>`); new rows get a random
 * one (`fld-<12>` for host folders, `srv-<12>-…` for other servers, from B6).
 */
export const BackupItemId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
export type BackupItemId = z.infer<typeof BackupItemId>;

export const NEO_ITEM_ID = "neo";
export const machineItemId = (uuid: string): string => `vm-${uuid}`;
export const stackItemId = (stackId: string): string => `stack-${stackId}`;

/** The restic tag every snapshot written by neo carries for its item. */
export const itemTag = (id: string): string => `item:${id}`;

/**
 * protected: planned and nothing missing. overdue: the last planned time is over two hours ago and nothing started since. failed:
 * the newest finished run failed. never: no successful backup yet. off: backups are switched off (and some exist). incomplete: the
 * newest backup succeeded but does not hold a part that is switched on (a bind mount or volume turned on since), or a part of
 * another server can no longer be copied; nothing is late, so no reminder is sent, and the item says which parts are missing
 * (`BackupItemView.missing`).
 */
export const BackupItemState = z.enum([
	"protected",
	"incomplete",
	"overdue",
	"failed",
	"never",
	"off",
	"signin",
]);
export type BackupItemState = z.infer<typeof BackupItemState>;
export const BACKUP_ITEM_STATES = BackupItemState.options;

/** One day of the strip: a successful run started that day, a failed one, planned but nothing ran, not planned, running now. */
export const StripCell = z.enum([
	"done",
	"failed",
	"skipped",
	"none",
	"running",
]);
export type StripCell = z.infer<typeof StripCell>;
/** The strip shows four weeks, oldest first, in the host's time zone. */
export const STRIP_DAYS = 28;
/** A planned time counts as missed (overdue, a skipped cell) only after this grace. */
export const OVERDUE_GRACE_MS = 2 * 3_600_000;

export const ItemSchedule = z.strictObject({
	/** `defaults`: the group's defaults show through (and follow them); `own`: this item's own time, days and retention. */
	mode: z.enum(["defaults", "own"]),
	at: ClockTime,
	/** Empty means every day. */
	days: z.array(Weekday).max(7),
	retention: RetentionPolicy,
});
export type ItemSchedule = z.infer<typeof ItemSchedule>;

/** What a group's defaults say (no mode: they are the thing `defaults` shows through). */
export const GroupSchedule = ItemSchedule.omit({ mode: true });
export type GroupSchedule = z.infer<typeof GroupSchedule>;

export const BackupDefaultsGroup = z.enum([
	"machines",
	"stacks",
	"neo",
	"folders-servers",
]);
export type BackupDefaultsGroup = z.infer<typeof BackupDefaultsGroup>;

/** `neo` | `machines` | `stacks` | `this-host` | `cloud` | `server:<id>`. */
export const BackupItemGroup = z
	.string()
	.regex(
		/^(neo|machines|stacks|this-host|cloud|server:[a-z0-9][a-z0-9-]{0,79})$/,
	);
export type BackupItemGroup = z.infer<typeof BackupItemGroup>;

const Count = z.number().int().nonnegative();

export const BackupItemView = z.strictObject({
	id: BackupItemId,
	kind: BackupItemKind,
	name: z.string().min(1).max(200),
	group: BackupItemGroup,
	state: BackupItemState,
	running: z.boolean(),
	enabled: z.boolean(),
	/** What applies now: the group's defaults while `mode` is `defaults`. */
	schedule: ItemSchedule,
	nextRunAt: EpochMs.nullable(),
	newest: z
		.strictObject({
			at: EpochMs,
			bytes: Count.nullable(),
			addedBytes: Count.nullable(),
		})
		.nullable(),
	/**
	 * The space the item's kept backups use in the repository (restic's raw data of its snapshots, deduplicated inside the item; data
	 * shared with other items counts for each of them). Null: not measured yet.
	 */
	repoBytes: Count.nullable(),
	/** When `repoBytes` was measured; null with it. */
	repoBytesAt: EpochMs.nullable(),
	strip: z.array(StripCell).length(STRIP_DAYS),
	links: z.strictObject({ app: z.string().max(300).optional() }),
	/** A machine: the share and folder its plain-folder backups go to (its row's, else the defaults'); null when none is chosen. */
	target: BackupTarget.nullable().optional(),
	/** The parts that are switched on but not in the newest backup (names for the owner); only for the state `incomplete`. */
	missing: z.array(z.string().min(1).max(300)).max(50).optional(),
	/** Those of `missing` that the next backup cannot take either (parts of another server that are not there). */
	missingGone: z.array(z.string().min(1).max(300)).max(50).optional(),
});
export type BackupItemView = z.infer<typeof BackupItemView>;

export const BackupRunKind = z.enum(["backup", "restore", "check", "prune"]);
export type BackupRunKind = z.infer<typeof BackupRunKind>;
export const BackupRunTrigger = z.enum(["scheduled", "manual", "pre-update"]);
export type BackupRunTrigger = z.infer<typeof BackupRunTrigger>;
export const BackupRunResult = z.enum([
	"running",
	"succeeded",
	"failed",
	"skipped",
	"interrupted",
]);
export type BackupRunResult = z.infer<typeof BackupRunResult>;

export const BackupRunView = z.strictObject({
	id: z.string().min(1).max(100),
	itemId: BackupItemId,
	kind: BackupRunKind,
	trigger: BackupRunTrigger,
	startedAt: EpochMs,
	finishedAt: EpochMs.nullable(),
	result: BackupRunResult,
	bytes: Count.nullable(),
	addedBytes: Count.nullable(),
	/** The item's space used in the repository right after this run (this run plus the kept older ones); null: not known (older runs). */
	keptBytes: Count.nullable(),
	snapshotId: z.string().max(100).nullable(),
	consistency: BackupConsistency.nullable(),
	verifiedAt: EpochMs.nullable(),
	error: z.string().max(1000).nullable(),
	/** The snapshot this run made is no longer in the repository (retention forgot it). */
	pruned: z.boolean(),
	/** The job that ran it, for its progress and log; null for a failure that never started a job. */
	jobId: z.string().max(100).nullable(),
	/** A succeeded run: how many files it left out because they could not be read (its note says which); absent or 0: none. */
	warnings: Count.optional(),
	/** The owner's note on this backup. */
	note: BackupNoteText.optional(),
	/** The owner's choice how long it stays; absent: the default of its trigger (`auto`). */
	keep: BackupKeep.optional(),
	/** No clean-up gets to it (a folder on a share the machine no longer backs up to): it is never said to go. */
	stays: z.boolean().optional(),
	/** When it goes, when that is not the schedule's rule: a time, or `forever` (until the owner deletes it). */
	keptUntil: z.union([EpochMs, z.literal("forever")]).optional(),
});
export type BackupRunView = z.infer<typeof BackupRunView>;

/** A backup that can be restored from: a real snapshot of the repository after retention (an older machine backup may be a folder). */
export const RestorePointView = z.strictObject({
	pointId: z.string().min(1).max(200),
	at: EpochMs,
	bytes: Count.nullable(),
	consistency: BackupConsistency.nullable(),
	verifiedAt: EpochMs.nullable(),
	snapshotId: z.string().max(100).nullable(),
	/** A machine backup made as a plain folder on a share, before backups went into the repository (`<share>/<folder>`). */
	folder: z.string().max(400).nullable(),
	/** A stack's backup: the services whose database dump is in it (B5). */
	dumps: z.array(ServiceName).max(50).optional(),
	/** A stack's backup: its files were copied while the stack was stopped, so they are consistent without the dumps (B5). */
	filesStopped: z.boolean().optional(),
	/** A stack's backup: the bind mounts that are in it, by key (B8; `bindKey` of the folder). */
	binds: z.array(BindKey).max(50).optional(),
	/** A stack's backup: the volumes in it that do have a name. */
	volumes: z.array(z.string().min(1).max(255)).max(400).optional(),
	/** A stack's backup: the volumes in it that have no name of their own, and what each is called. */
	unnamed: z
		.array(
			z.strictObject({
				name: z.string().min(1).max(64),
				label: z.string().max(4400),
				/** For the restore sheet: why this one cannot go back in place now, as the restore itself would say it. */
				blocked: z.string().max(10_000).optional(),
			}),
		)
		.max(400)
		.optional(),
	/** For the restore sheet: why the whole stack cannot be restored in place from this backup now. */
	wholeBlocked: z.string().max(10_000).optional(),
	/** For the restore sheet: the unnamed volumes the app has now that this backup holds no copy of. */
	lacking: z.array(z.string().max(4400)).max(400).optional(),
	/**
	 * Whether the backup holds the project folder. A stack's backup says it both ways; a server project's says false when it
	 * does not (absent in older ones).
	 */
	projectDir: z.boolean().optional(),
	/** The owner's note on this backup. */
	note: BackupNoteText.optional(),
	/** The run that made it, when the repository says so: a failed run's row stores no snapshot id. */
	runId: z.string().max(100).optional(),
});
export type RestorePointView = z.infer<typeof RestorePointView>;

export const RepositoryState = z.enum([
	"ready",
	"missing",
	"unreachable",
	"no-share",
]);
export type RepositoryState = z.infer<typeof RepositoryState>;

export const BackupsSummary = z.strictObject({
	counts: z.record(BackupItemState, Count),
	running: Count,
	nextRun: z.strictObject({ at: EpochMs, itemCount: Count }).nullable(),
	repository: z.strictObject({
		state: RepositoryState,
		share: z.string().max(200).nullable(),
		folder: z.string().max(400).nullable(),
		bytes: Count.nullable(),
		snapshots: Count.nullable(),
		lastCheckAt: EpochMs.nullable(),
		lastCheckOk: z.boolean().nullable(),
	}),
	lastFailure: z
		.strictObject({
			itemId: BackupItemId,
			name: z.string(),
			at: EpochMs,
			error: z.string().max(1000).nullable(),
		})
		.nullable(),
	lastSuccess: z
		.strictObject({
			itemId: BackupItemId,
			name: z.string(),
			at: EpochMs,
			bytes: Count.nullable(),
		})
		.nullable(),
});
export type BackupsSummary = z.infer<typeof BackupsSummary>;

// ---- per-kind configuration ----

export const NeoItemConfig = z.strictObject({});
export type NeoItemConfig = z.infer<typeof NeoItemConfig>;

/**
 * Said where the services of a stack are not known: its saved compose file (which may not be the deployed one) cannot be read.
 * That is not a stack without any.
 */
export const UNREAD_COMPOSE =
	"The saved compose file of the stack cannot be read";

/**
 * Said of a switched-on folder that the saved compose file does not bind, where what was deployed cannot be read: whether the
 * app that runs still binds it is not known.
 */
export const UNREAD_DEPLOYED = "The deployed model of the stack cannot be read";

/** A bind mount of a stack that lies outside its project folder, with the owner's switch. */
export const StackBindMount = z.strictObject({
	/** Any path the compose file binds (what may be backed up is `problem`, not the shape: the list must show every bind mount). */
	source: NormalisedAbsolutePath,
	enabled: z.boolean(),
	/** Read only: why this one cannot be backed up (a system folder, a place a backup never reads, the NAS); null when it can. Ignored when saved. */
	problem: z.string().max(400).nullable().optional(),
	/** Read only: the bind mount is one file, not a folder. Ignored when saved. */
	file: z.boolean().optional(),
});
export type StackBindMount = z.infer<typeof StackBindMount>;

/** The databases a dump can be taken from (spec 6a): Postgres, MySQL and MariaDB. */
export const DumpEngine = z.enum(["postgres", "mysql", "mariadb"]);
export type DumpEngine = z.infer<typeof DumpEngine>;

/**
 * A database service of a stack and whether its dump is part of the stack's backup (B5). `service`, `engine` and `enabled` are
 * what is stored; the rest is read only (what the last backups did) and ignored when saved. No credential is ever in here: they
 * are read by a script inside the container and never by neo.
 */
export const StackDumpConfig = z.strictObject({
	service: ServiceName,
	engine: DumpEngine,
	enabled: z.boolean(),
	/** A container of the service is running now. */
	running: z.boolean().optional(),
	/** The last dump that was taken: when, and its (compressed) size. */
	lastAt: EpochMs.nullable().optional(),
	lastBytes: Count.nullable().optional(),
	/** The last dump failed: the sentence the run shows. */
	lastError: z.string().max(500).nullable().optional(),
});
export type StackDumpConfig = z.infer<typeof StackDumpConfig>;

/** Today's `StackBackupConfig` plus the switches of the bind mounts and the database dumps. */
export const StackItemConfig = StackBackupConfig.extend({
	bindMounts: z.array(StackBindMount).max(100).default([]),
	/** Left out when saving: the stored switches stay as they are. Always present when read. */
	dumps: z.array(StackDumpConfig).max(50).optional(),
});
export type StackItemConfig = z.infer<typeof StackItemConfig>;

export const MachineItemConfig = z.strictObject({
	/** Seal the machine's UEFI and TPM state in the backup. */
	encryptFirmware: z.boolean(),
	/** Disks left out of the backup. */
	excludeDisks: z.array(DiskTarget).max(32),
	/**
	 * The share and folder of the machine's backups while they go to a plain folder (no repository was set up). Read: the one the
	 * machine's schedule row stores, else the defaults', else null. Written: left out keeps it, a target replaces it.
	 */
	target: BackupTarget.nullable().optional(),
});
export type MachineItemConfig = z.infer<typeof MachineItemConfig>;

export const HostFoldersConfig = z.strictObject({
	paths: z.array(HostFolderPath).min(1).max(50),
	excludes: z.array(HostFolderExclude).max(100),
});
export type HostFoldersConfig = z.infer<typeof HostFoldersConfig>;

/** The configuration of an item, discriminated by the item's kind. The other servers' kinds are defined in `backup-servers.ts` (B6). */
export const ItemConfig = z.discriminatedUnion("kind", [
	NeoItemConfig.extend({ kind: z.literal("neo") }),
	MachineItemConfig.extend({ kind: z.literal("machine") }),
	StackItemConfig.extend({ kind: z.literal("stack") }),
	HostFoldersConfig.extend({ kind: z.literal("host-folders") }),
	ServerFoldersConfig.extend({ kind: z.literal("server-folders") }),
	ServerProjectConfig.extend({ kind: z.literal("server-project") }),
	ServerContainerConfig.extend({ kind: z.literal("server-container") }),
	ICloudSettings.extend({ kind: z.literal("icloud") }),
]);
export type ItemConfig = z.infer<typeof ItemConfig>;

/**
 * What neo's own backup holds and what it leaves out (spec section 8 item 12), as labelled entries. B2 mounts exactly the included
 * entries and B3 shows both lists, so neither depends on the other.
 */
export const NEO_SELF_CONTENTS = {
	included: [
		{
			id: "database",
			label: "neod's database",
			detail:
				"An online copy of the SQLite database: settings, history, notes metadata.",
		},
		{
			id: "vault-key",
			label: "The vault key",
			detail:
				"So sealed secrets work after a total loss. The repository password protects it.",
		},
		{
			id: "config",
			label: "neod's configuration files",
			detail: "The files neod reads at start.",
		},
		{
			id: "stack-files",
			label: "Stack project folders",
			detail: "Compose files and the files neod generates for each stack.",
		},
		{
			id: "desktop",
			label: "Desktop wallpaper and icons",
			detail: "What you uploaded for the desktop.",
		},
		{
			id: "notes-files",
			label: "Notes files kept on this host",
			detail: "Attachments of your notes.",
		},
		{
			id: "memory",
			label: "Memory’s conversations",
			detail:
				"As they are stored, sealed, from neod’s disk or the NAS. Not the search index.",
		},
	],
	excluded: [
		{
			id: "machines",
			label: "Machines",
			detail: "Back them up as their own items.",
		},
		{
			id: "stack-volumes",
			label: "Stack volumes",
			detail: "Back them up with their stacks.",
		},
		{ id: "nas", label: "NAS content", detail: "It is on the NAS already." },
		{
			id: "drop",
			label: "Drop files",
			detail: "Shared files are temporary.",
		},
		{
			id: "caches",
			label: "Caches, jobs, uploads and exports",
			detail: "They can be made again.",
		},
	],
} as const;

// ---- restore ----

const RestoreWhere = z.union([
	z.enum(["copy", "in-place"]),
	z.strictObject({
		vm: z.literal("new"),
		name: MachineName,
		/** The box the machine is made on (`local` for this server); left out: the box of the machine of the backup, else this server. */
		box: BoxId.optional(),
		start: z.boolean(),
		firmware: z.enum(["restore", "fresh"]).optional(),
		/** The first machine is still there: the new one gets a name, a machine ID and SSH host keys of its own (`RestoreInput`). */
		ownIdentity: z.boolean().optional(),
		pool: PoolName.optional(),
	}),
	z.strictObject({
		vm: z.literal("over"),
		/** Keep the replaced disks as a safety copy (on by default in the sheet). */
		keepOld: z.boolean(),
		firmware: z.enum(["restore", "fresh"]),
		pool: PoolName.optional(),
	}),
]);

/** One unified request for every kind. `confirm` is the item's full name and is required for anything that replaces data. */
export const RestoreRequest = z.strictObject({
	itemId: BackupItemId,
	pointId: z.string().min(1).max(200),
	what: z.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("whole"),
			/** A stack restored in place: load its database dumps after the files (B5; for backups taken without stopping the stack). */
			loadDumps: z.boolean().optional(),
		}),
		z.strictObject({
			kind: z.literal("volume"),
			name: z.string().min(1).max(64),
		}),
		z.strictObject({ kind: z.literal("project-dir") }),
		/** B8: one bind mount of a stack, named by its key (`bindKey` of its folder). */
		z.strictObject({ kind: z.literal("bind"), key: BindKey }),
		/** B4: single files and folders of a snapshot. */
		z.strictObject({
			kind: z.literal("paths"),
			paths: SnapshotSelection,
		}),
		/** B5: one database dump of a stack. */
		z.strictObject({
			kind: z.literal("dump"),
			service: ServiceName,
		}),
	]),
	where: RestoreWhere,
	confirm: z.string().max(300).optional(),
});
export type RestoreRequest = z.infer<typeof RestoreRequest>;

// ---- procedure inputs ----

export const ItemIdInput = z.strictObject({ id: BackupItemId });

/** "Back up now", with a note and how long this one stays. */
export const ItemRunNowInput = z.strictObject({
	id: BackupItemId,
	note: BackupNoteText.optional(),
	keep: BackupKeep.optional(),
});
export type ItemRunNowInput = z.infer<typeof ItemRunNowInput>;

/** `noteSaved: false`: the backup runs, but the note and the choice how long it stays could not be stored. */
export const ItemRunNowResult = z.strictObject({
	jobId: z.string().max(100),
	noteSaved: z.literal(false).optional(),
});
export type ItemRunNowResult = z.infer<typeof ItemRunNowResult>;

/** The note and the time to stay of one backup (a run of the item). An empty note removes it. */
export const ItemSetNoteInput = z.strictObject({
	id: BackupItemId,
	runId: z.string().min(1).max(100),
	note: BackupNoteText,
	keep: BackupKeep,
});
export type ItemSetNoteInput = z.infer<typeof ItemSetNoteInput>;

/**
 * Restores one database dump of a stack (B5). `file`: the dump is copied as a file into the restore area. `load`: it is piped into
 * the running database, which replaces what the dump holds; the other services of the stack are stopped meanwhile. `confirm` is
 * the service's name and is required for `load` (the server checks it).
 */
export const DumpRestoreInput = z.strictObject({
	id: BackupItemId,
	pointId: z.string().min(1).max(200),
	service: ServiceName,
	mode: z.enum(["file", "load"]),
	confirm: z.string().max(300).optional(),
});
export type DumpRestoreInput = z.infer<typeof DumpRestoreInput>;

export const ItemRunsInput = z.strictObject({
	itemId: BackupItemId.optional(),
	kinds: z.array(BackupRunKind).max(4).optional(),
	results: z.array(BackupRunResult).max(5).optional(),
	/** Only runs that started before this instant (the page before). */
	before: EpochMs.optional(),
	limit: z.number().int().min(1).max(200).default(50),
});
export type ItemRunsInput = z.input<typeof ItemRunsInput>;

export const ItemSetEnabledInput = z.strictObject({
	id: BackupItemId,
	enabled: z.boolean(),
});

export const ItemSetScheduleInput = z.strictObject({
	id: BackupItemId,
	/** Null: back to the group's defaults. */
	schedule: ItemSchedule.nullable(),
});

export const ItemSetConfigInput = z.strictObject({
	id: BackupItemId,
	config: ItemConfig,
});

export const ItemDeletePointInput = z.strictObject({
	id: BackupItemId,
	pointId: z.string().min(1).max(200),
	/** The item's full name, typed in the dialog. */
	confirm: z.string().max(300).optional(),
});

export const ItemVerifyInput = z.strictObject({
	id: BackupItemId,
	pointId: z.string().min(1).max(200).optional(),
});

export const ItemDefaultsSetInput = z.strictObject({
	group: BackupDefaultsGroup,
	schedule: GroupSchedule,
});

export const ItemDefaults = z.strictObject({
	machines: GroupSchedule,
	stacks: GroupSchedule,
	neo: GroupSchedule,
	"folders-servers": GroupSchedule,
});
export type ItemDefaults = z.infer<typeof ItemDefaults>;

/** A folder item's name: what the owner calls it. */
export const FolderItemName = z
	.string()
	.trim()
	.min(1)
	.max(80)
	.refine(noControl, { message: "must not contain control characters" });

export const FolderCreateInput = z.strictObject({
	name: FolderItemName,
	config: ItemConfig.refine((c) => c.kind === "host-folders", {
		message: "must be the configuration of host folders",
	}),
});
export type FolderCreateInput = z.infer<typeof FolderCreateInput>;

export const FolderRemoveInput = z.strictObject({
	id: BackupItemId,
	/** The item's full name. */
	confirm: z.string().max(300),
});

export const StorageView = z.strictObject({
	repository: BackupsSummary.shape.repository,
	passwordSet: z.boolean(),
	encrypted: z.literal(true),
	/** Space on the share the repository is on; null when it cannot be read now. */
	space: z.strictObject({ totalBytes: Count, freeBytes: Count }).nullable(),
	/** What the local mirror of other servers takes on this host's disk (they are copied here before the snapshot); absent when there is none. */
	mirrorBytes: Count.nullable().optional(),
	/** The retention of each group of defaults. */
	retention: z.strictObject({
		machines: RetentionPolicy,
		stacks: RetentionPolicy,
		neo: RetentionPolicy,
		"folders-servers": RetentionPolicy,
	}),
});
export type StorageView = z.infer<typeof StorageView>;

/** A started job; `chain` when the restore goes on in more jobs (see `RestoreChainView`). */
export const ItemJob = z.strictObject({
	jobId: JobId,
	chain: z.string().min(1).max(64).optional(),
});

/**
 * A restore that is more than one job (a whole stack: the project folder and each volume, one after the other) names its chain.
 * The restore is over only when the chain is: `state` says so, `jobIds` are the parts started so far, `message` is the failure.
 */
export const RestoreChainInput = z.strictObject({
	chain: z.string().min(1).max(64),
});
export const RestoreChainView = z.strictObject({
	state: z.enum(["running", "succeeded", "failed"]),
	/** The parts in the order they run; the last is the one that runs now. */
	jobIds: z.array(JobId),
	/** How many parts the chain has (the ones not started yet are not in `jobIds`). */
	total: z.number().int().min(1),
	message: z.string().max(500).nullable(),
});
export type RestoreChainView = z.infer<typeof RestoreChainView>;
