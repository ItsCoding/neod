import { z } from "zod";
import { BackupItemId } from "./backup-items.js";
import { SnapshotPath, SnapshotSelectionPath } from "./snapshot-paths.js";
import { EpochMs } from "./terminal.js";

// Browsing a backup, downloading from it and "what changed since" (refine round, B4; spec sections 2, 3, 6a and 8 items 18 and 19).
// The path rules are in `snapshot-paths.ts`.

const Count = z.number().int().nonnegative();
const MAX_SELECTION_PATHS = 100;

/** The most entries one folder listing holds; the rest is cut and `truncated` says so. */
export const MAX_BROWSE_ENTRIES = 2000;

export const BrowseEntryType = z.enum(["dir", "file", "symlink", "other"]);
export type BrowseEntryType = z.infer<typeof BrowseEntryType>;

export const BrowseEntry = z.strictObject({
	name: z.string().min(1).max(1024),
	path: SnapshotPath,
	type: BrowseEntryType,
	/** Bytes of a file; 0 for anything else (a folder's size is not known without reading all of it). */
	size: Count,
	/** When the file was last changed; null when the backup does not say. */
	mtime: EpochMs.nullable(),
	/** Where a link points, as text (links are shown, never followed); left out for anything that is not a link. */
	target: z.string().max(4096).optional(),
});
export type BrowseEntry = z.infer<typeof BrowseEntry>;

export const BrowseInput = z.strictObject({
	id: BackupItemId,
	pointId: z.string().min(1).max(200),
	path: SnapshotPath,
});
export type BrowseInput = z.infer<typeof BrowseInput>;

export const BrowseResult = z.strictObject({
	/** The folder that was listed. */
	path: SnapshotPath,
	/** Folders first, then by name; at most `MAX_BROWSE_ENTRIES`. */
	entries: z.array(BrowseEntry).max(MAX_BROWSE_ENTRIES),
	truncated: z.boolean(),
});
export type BrowseResult = z.infer<typeof BrowseResult>;

// ---- download ----

export const DownloadLinkInput = z.strictObject({
	id: BackupItemId,
	pointId: z.string().min(1).max(200),
	paths: z.array(SnapshotSelectionPath).min(1).max(MAX_SELECTION_PATHS),
});
export type DownloadLinkInput = z.infer<typeof DownloadLinkInput>;

export const DownloadLinkView = z.strictObject({
	/** Same origin, one use, this session only. */
	url: z.string().min(1).max(200),
	expiresAt: EpochMs,
});
export type DownloadLinkView = z.infer<typeof DownloadLinkView>;

/** The one-time link's lifetime. */
export const DOWNLOAD_TTL_MS = 60_000;
export const DOWNLOAD_PATH_PREFIX = "/api/backups/download/";
/** 32 random bytes as hex. */
export const DownloadToken = z.string().regex(/^[0-9a-f]{64}$/);

// ---- what changed ----

/** The most entries of one list of changes; the totals still count everything. */
export const MAX_CHANGE_ENTRIES = 500;

export const ChangeStatus = z.enum(["new", "modified", "removed"]);
export type ChangeStatus = z.infer<typeof ChangeStatus>;

export const ChangeEntry = z.strictObject({
	status: ChangeStatus,
	path: z.string().min(1).max(4096),
});
export type ChangeEntry = z.infer<typeof ChangeEntry>;

export const ChangeSet = z.strictObject({
	new: Count,
	modified: Count,
	/** Null: the comparison cannot tell (a live folder is compared by a dry run of a backup, which does not see what is gone). */
	removed: Count.nullable(),
	entries: z.array(ChangeEntry).max(MAX_CHANGE_ENTRIES),
	/** More changes than `entries` holds. */
	truncated: z.boolean(),
});
export type ChangeSet = z.infer<typeof ChangeSet>;

export const ChangesInput = z.strictObject({
	id: BackupItemId,
	pointId: z.string().min(1).max(200),
	/** Only what lies below these paths (the files picked in Browse); left out: the whole backup. */
	paths: z.array(SnapshotSelectionPath).max(MAX_SELECTION_PATHS).optional(),
});
export type ChangesInput = z.infer<typeof ChangesInput>;

export const ChangeDisk = z.strictObject({
	name: z.string().min(1).max(200),
	/** Bytes in this backup. */
	bytes: Count,
	/** Bytes in the newest backup; null when the disk is not in it. */
	newestBytes: Count.nullable(),
	virtualSize: Count,
});
export type ChangeDisk = z.infer<typeof ChangeDisk>;

/**
 * What differs. `betweenPoints`: this backup against the newest one (restic's diff). `sinceNewest`: the live data against the newest
 * backup (a dry run of a backup). A part that cannot be known is null and `notes` says why. A machine has no files: it shows its
 * disks instead.
 */
export const ChangesView = z.strictObject({
	/** The newest backup of the item (what the comparisons use); null when there is none. */
	newestPointId: z.string().max(200).nullable(),
	/** This backup is the newest one. */
	isNewest: z.boolean(),
	sinceNewest: ChangeSet.nullable(),
	betweenPoints: ChangeSet.nullable(),
	disks: z.array(ChangeDisk).max(32).nullable(),
	notes: z.array(z.string().max(300)).max(5),
});
export type ChangesView = z.infer<typeof ChangesView>;
