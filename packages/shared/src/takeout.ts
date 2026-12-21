import { z } from "zod";
import {
	ICLOUD_ERROR_TEXT,
	ICloudDisk,
	ICloudFolder,
	ICloudImmich,
	type ICloudTarget,
	runsAsLogin,
	workerUser,
} from "./icloud.js";
import { MountName } from "./storage.js";
import type { StorageLayout } from "./storage-layout.js";
import { EpochMs } from "./terminal.js";

// The Google Photos import: a Google Takeout read from a folder the owner chose and kept in an archive of neo's own
// (docs/superpowers/specs/2026-12-17-takeout-import-design.md). The worker in `apps/server/takeout` reads the untrusted
// archives; everything here is what the server and the page know of it. No file name from a Takeout is in `TakeoutView`.

/** Where a Takeout or its copy on this host lives; the installer makes it, owned by neo. */
export const TAKEOUT_LOCAL_ROOT = "/srv/takeout";
export const TAKEOUT_ITEM_ID = "takeout";

/** The limits of section 6.1 and 7. The worker (`safe.py`) holds the same numbers; `takeout.test.ts` compares them. */
export const TAKEOUT_LIMITS = {
	/** Entries read from the top level of the source folder. */
	topLevelEntries: 10_000,
	/** Longest name of an archive entry, in bytes; and of one component of it. */
	nameBytes: 1024,
	componentBytes: 255,
	depth: 12,
	/** A sidecar or album file (JSON) kept. */
	jsonBytes: 1024 * 1024,
	/** A media file. */
	mediaBytes: 64 * 2 ** 30,
	entriesPerPart: 1_000_000,
	entriesPerImport: 5_000_000,
	/** The central directory of a zip part. */
	centralDirectoryBytes: 512 * 2 ** 20,
	/** Declared size over compressed size, for entries over `ratioFromBytes`. */
	ratio: 100,
	ratioFromBytes: 10 * 2 ** 20,
	/** A part that makes no progress this long ends; the next run goes on. */
	watchdogSeconds: 600,
	/** A repeated import reads at most this long (the job stops after it). */
	runHours: 48,
} as const;

const FOLDER_ID = /^[0-9a-f]{20}$/;

/**
 * A folder of the Takeout or of its copy: a folder in the login user's home folder (`place: "home"`), a folder below a NAS share
 * (`place: "share"`), or, in a row stored before the storage order, a folder below `/srv/takeout` (`share: null` and no `place`: a
 * "legacy" row, read exactly as it was). The folder is a plain relative path.
 */
export const TakeoutLocation = z
	.strictObject({
		/** Absent in a row stored earlier: then `share` decides (a share, or `/srv/takeout`). */
		place: z.enum(["home", "share"]).optional(),
		/** A NAS share mounted by neo; null: the home folder, or (without `place`) this host, below `/srv/takeout`. */
		share: MountName.nullable(),
		folder: ICloudFolder,
	})
	.refine(
		(l) => l.place === undefined || (l.place === "home") === (l.share === null),
		{
			message:
				"A folder in the home folder has no share; a NAS folder needs one.",
			path: ["share"],
		},
	);
export type TakeoutLocation = z.infer<typeof TakeoutLocation>;

/** Where a location is: the home folder, a share, or the legacy `/srv/takeout` (a row with `share: null` and no `place`). */
export type TakeoutPlace = "home" | "share" | "local";

export const takeoutPlace = (l: {
	place?: "home" | "share" | undefined;
	share: string | null;
}): TakeoutPlace => l.place ?? (l.share === null ? "local" : "share");

/** A location as an iCloud target (home or share), for the rules both features share; null for the legacy `/srv/takeout`. */
const asTarget = (l: TakeoutLocation): ICloudTarget | null => {
	const place = takeoutPlace(l);
	return place === "local"
		? null
		: { place, share: place === "home" ? null : l.share, folder: l.folder };
};

/**
 * The folders offered to a new import: the Takeout in the Downloads of the home folder, neod's copy next to the iCloud photos (the
 * Home share when there is one, else the home folder), as `Pictures/Google Photos` (the storage rule, docs/storage-order.md).
 */
export function suggestTakeout(l: StorageLayout): {
	source: TakeoutLocation;
	archive: TakeoutLocation;
} {
	return {
		source: { place: "home", share: null, folder: "Downloads/Takeout" },
		archive:
			l.homeShare !== null
				? {
						place: "share",
						share: l.homeShare,
						folder: "Pictures/Google Photos",
					}
				: { place: "home", share: null, folder: "Pictures/Google Photos" },
	};
}

/**
 * Whether the copy is the login user's (the home folder, or a folder on the Home share). Then the worker is the login user: the
 * files it writes belong to them (the same rule as iCloud's, `runsAsLogin`). The Takeout itself is only read.
 */
export const takeoutRunsAsLogin = (
	archive: TakeoutLocation,
	l: StorageLayout,
): boolean => runsAsLogin({ drive: null, photos: asTarget(archive) }, l);

/**
 * Who the worker's container runs as, for every run of the import (the index it writes in neo's state has one owner): the login
 * user with the group `neo-stacks` when the copy is the login user's, else neo. Never root. See `workerUser`.
 */
export function takeoutWorkerUser(
	archive: TakeoutLocation,
	l: StorageLayout,
	ids: Parameters<typeof workerUser>[2],
): { user: string; groupAdd: number[] } {
	return workerUser({ drive: null, photos: asTarget(archive) }, l, ids);
}

/** A Takeout in the home folder is read by the login user only: the copy must be the login user's too, or nothing could read it. */
export function takeoutFoldersProblem(
	source: TakeoutLocation,
	archive: TakeoutLocation,
	l: StorageLayout,
): string | null {
	if (takeoutPlace(source) === "home" && !takeoutRunsAsLogin(archive, l))
		return "A Takeout in the home folder needs a folder for the copy in the home folder or on the Home share.";
	return null;
}

/** Stored in the `takeout` setting row. No secret is ever in here. */
export const TakeoutSettings = z.strictObject({
	source: TakeoutLocation,
	archive: TakeoutLocation,
	/** The id the archive's marker `.neo-takeout` got at the first import; null before it. */
	archiveId: z.string().regex(FOLDER_ID).nullable(),
	immich: ICloudImmich.nullable(),
});
export type TakeoutSettings = z.infer<typeof TakeoutSettings>;

// ---- errors ----

export const TakeoutErrorCode = z.enum([
	"source_empty",
	"source_link",
	"overlap",
	"storage_unavailable",
	"storage_full",
	"part_incomplete",
	"archive_other",
	"archive_missing",
	"archive_not_empty",
	"index_newer",
	"icloud_busy",
	"plan_stale",
	"report_unusable",
	"undo_blocked",
	"journal_damaged",
	"stack_record_damaged",
	"stack_undecided",
	"journal_refused",
	"journal_readable",
	"immich_pending",
	"immich_other",
	"overrides_full",
	"immich_unreachable",
	"immich_auth",
	"immich_path",
	"immich_failed",
	"worker_start",
	"busy",
	"stopped",
	"internal",
]);
export type TakeoutErrorCode = z.infer<typeof TakeoutErrorCode>;

/** What happened and what to do about it, for the owner (spec 11.3). */
export const TAKEOUT_ERROR_TEXT: Record<TakeoutErrorCode, string> = {
	source_empty:
		"This folder holds no Takeout parts (.zip or .tgz) and no unpacked Takeout folder.",
	source_link: "The folder must not be, or go through, a symbolic link.",
	overlap:
		"The folder for neod's copy must not be inside the Takeout folder, or the other way round.",
	storage_unavailable: "The NAS share is not mounted.",
	storage_full:
		"There is not enough free space for the next file. What is copied stays; the next import goes on.",
	part_incomplete:
		"A part is incomplete or damaged. Download it again into the same folder.",
	archive_other: "This folder holds another import's copy.",
	archive_missing:
		"The copy is not in its folder any more. Its disk or share may not be mounted; neod does not start a second copy.",
	archive_not_empty:
		"Choose an empty folder for neod's copy, or the folder of the copy you made before.",
	index_newer: "The index was made by a newer neod.",
	icloud_busy: "iCloud is being copied. Try again when it is done.",
	plan_stale: "The archives changed since this preview. Make a new preview.",
	report_unusable:
		"The photos report cannot be relied on: the iCloud archive was being copied, was incomplete or could not be read. Look again, then make a new preview.",
	undo_blocked: "A newer repair has to be undone first.",
	journal_damaged:
		"The record of this repair is damaged, so not everything could be taken back. What could be is taken back. The repair stays in the list as damaged, not undone: take it back again, or close it (what could not be taken back then stays as it is).",
	stack_record_damaged:
		"The record of this stacking run is damaged. The stacks that could be read were taken apart; neod cannot find the others and does not guess at them, so they stay in Immich, where they can be taken apart by hand.",
	stack_undecided:
		"Immich did not say whether some of these stacks are still there, so the run is not marked taken apart. Try again later.",
	journal_refused:
		"The record of this repair is damaged, so it cannot be gone on with, and nothing was changed. Take the repair back (and close it if its record stays damaged).",
	journal_readable:
		"The record of this repair reads again, so it is not closed: take it back instead.",
	immich_pending:
		"The files are taken back, but Immich still shows this repair. Connect Immich, then take the repair back again.",
	immich_other:
		"This is not the Immich this repair was made in. neod checks the user of the connected key, not only the server: a key of another user of the same Immich is refused too. Immich was not changed. Connect the key of the user the repair was made with, or, when taking it back, finish without Immich (what neod set in Immich then stays).",
	overrides_full:
		"neod's list of corrected photos for the iCloud copy is full, so this repair would be undone by the next iCloud copy. Nothing was changed.",
	immich_unreachable: ICLOUD_ERROR_TEXT.immich_unreachable,
	immich_auth: ICLOUD_ERROR_TEXT.immich_auth,
	immich_path: ICLOUD_ERROR_TEXT.immich_path,
	immich_failed: ICLOUD_ERROR_TEXT.immich_failed,
	worker_start: "The Google Photos import worker could not be started.",
	busy: "Another Google Photos import job is running.",
	stopped: ICLOUD_ERROR_TEXT.stopped,
	internal: ICLOUD_ERROR_TEXT.internal,
};

/** Why an archive entry was not kept; counted per reason, the part goes on (section 6.1). */
export const RefusalReason = z.enum([
	"name",
	"link",
	"special",
	"encrypted",
	"compression",
	"too_big",
	"size",
	"bomb",
	"crc",
	"too_many",
	"unreadable",
]);
export type RefusalReason = z.infer<typeof RefusalReason>;

export const REFUSAL_TEXT: Record<RefusalReason, string> = {
	name: "A name that is not allowed",
	link: "A link",
	special: "A device, pipe or sparse file",
	encrypted: "An encrypted entry",
	compression: "A compression neod does not read",
	too_big: "A file over the size neod reads",
	size: "A size that differs from what the entry said",
	bomb: "An entry that is far larger than its packed size",
	crc: "A damaged entry (checksum differs)",
	too_many: "More entries than neod reads",
	unreadable: "A part neod could not read",
};

// ---- what the UI reads ----

const Count = z.number().int().nonnegative();

export const TakeoutPartStatus = z.enum([
	"new",
	"imported",
	"damaged",
	"incomplete",
	"downloading",
	"not-a-part",
]);
export type TakeoutPartStatus = z.infer<typeof TakeoutPartStatus>;

/** One candidate of the source folder. The name is a name from the owner's folder: panel only. */
export const TakeoutPart = z.strictObject({
	name: z.string().max(300),
	size: Count,
	exportId: z.string().max(40).nullable(),
	number: Count.nullable(),
	type: z.enum(["zip", "tgz", "folder", "other"]),
	status: TakeoutPartStatus,
	/** The Google Photos entries of a zip part and their bytes; null for a tgz (it has no index). */
	photosEntries: Count.nullable(),
	photosBytes: Count.nullable(),
});
export type TakeoutPart = z.infer<typeof TakeoutPart>;

export const TakeoutSurvey = z.strictObject({
	at: EpochMs,
	parts: z.array(TakeoutPart).max(TAKEOUT_LIMITS.topLevelEntries),
	/** Gaps in the numbers of an export ("part 004 is missing"). */
	missing: z
		.array(
			z.strictObject({
				exportId: z.string().max(40),
				numbers: z.array(Count).max(1000),
			}),
		)
		.max(100),
	/** An unpacked `Takeout/` folder is there. */
	unpacked: z.boolean(),
	/** What the import of the new parts needs in the archive; null when it cannot be told. */
	estimateBytes: Count.nullable(),
	/** Symbolic links skipped and top-level entries over the cap. */
	skippedLinks: Count,
	capped: z.boolean(),
	/** Files in the folder that are not parts (named, counted); not a Takeout of ours. */
	otherFiles: Count,
});
export type TakeoutSurvey = z.infer<typeof TakeoutSurvey>;

/** What a survey keeps for the page without names: counts only (the view an API token can read). */
export const TakeoutSurveyCounts = z.strictObject({
	at: EpochMs,
	parts: Count,
	newParts: Count,
	importedParts: Count,
	damagedParts: Count,
	missingParts: Count,
	downloading: Count,
	unpacked: z.boolean(),
	estimateBytes: Count.nullable(),
});
export type TakeoutSurveyCounts = z.infer<typeof TakeoutSurveyCounts>;

export const TakeoutCounts = z.strictObject({
	/** Distinct contents kept. */
	files: Count,
	/** Every place a content was in (year folders, albums). */
	occurrences: Count,
	photos: Count,
	videos: Count,
	livePairs: Count,
	motion: Count,
	edited: Count,
	albums: Count,
	withDate: Count,
	withoutDate: Count,
	sidecarMatched: Count,
	sidecarUnmatched: Count,
	ambiguous: Count,
	refused: z.partialRecord(RefusalReason, Count),
	otherFiles: Count,
	bytes: Count,
});
export type TakeoutCounts = z.infer<typeof TakeoutCounts>;

export const emptyTakeoutCounts = (): TakeoutCounts => ({
	files: 0,
	occurrences: 0,
	photos: 0,
	videos: 0,
	livePairs: 0,
	motion: 0,
	edited: 0,
	albums: 0,
	withDate: 0,
	withoutDate: 0,
	sidecarMatched: 0,
	sidecarUnmatched: 0,
	ambiguous: 0,
	refused: {},
	otherFiles: 0,
	bytes: 0,
});

export const TakeoutLastImport = z.strictObject({
	at: EpochMs,
	seconds: Count,
	partsRead: Count,
	damagedParts: Count,
	incompleteParts: Count,
	counts: TakeoutCounts,
	/** Null: the run ended with an error; the code says which. */
	error: z
		.strictObject({ code: TakeoutErrorCode, detail: z.string().max(400) })
		.nullable(),
});
export type TakeoutLastImport = z.infer<typeof TakeoutLastImport>;

export const TakeoutStep = z.strictObject({
	id: z.string().max(40),
	label: z.string().max(100),
	state: z.enum(["pending", "running", "done", "failed"]),
});
export type TakeoutStep = z.infer<typeof TakeoutStep>;

export const TakeoutJobKind = z.enum([
	"folder",
	"survey",
	"import",
	"audit",
	"plan",
	"apply",
	"undo",
	"close",
	"duplicates",
]);
export type TakeoutJobKind = z.infer<typeof TakeoutJobKind>;

/** The run that is going now. The names of parts are not in here (the panel asks `parts`): `where` is a number of the order. */
export const TakeoutActive = z.strictObject({
	jobId: z.string().max(100),
	kind: TakeoutJobKind,
	steps: z.array(TakeoutStep).max(30),
	/** The worker's stage now (`parts`, `unpack`, `pairing`, ...); null before the first one. */
	phase: z.string().max(40).nullable(),
	percent: z.number().min(0).max(100).nullable(),
	/** The last things the worker said, cleaned: no control characters, secrets, addresses or names. */
	lines: z.array(z.string().max(300)).max(12),
	progress: z
		.strictObject({
			done: Count,
			total: Count.nullable(),
			bytes: Count,
			/** "Part 3 of 12": numbers only, no name. */
			part: Count.nullable(),
			parts: Count.nullable(),
			refused: Count,
		})
		.nullable(),
});
export type TakeoutActive = z.infer<typeof TakeoutActive>;

/**
 * What the audit found of the iCloud archive: `ok` it was read; `none` there was no iCloud archive to read (iCloud is not
 * connected or its folder is not reachable); `absent` its folder has no marker (not mounted?); `other` it belongs to another
 * account; `unreadable` its index files were damaged or over the cap; `no_index` iCloud has not written its index files yet;
 * `empty` the archive holds no photo yet; `incomplete` it was read, but many entries are damaged or have no original on the
 * share, so "only in Google" would list photos that are in iCloud. Only `ok` and `incomplete` give the cross lists.
 */
export const TakeoutIcloudStatus = z.enum([
	"ok",
	"incomplete",
	"empty",
	"none",
	"absent",
	"other",
	"unreadable",
	"no_index",
]);
export type TakeoutIcloudStatus = z.infer<typeof TakeoutIcloudStatus>;

/** What the audit leaves in neo's own state: counts and states only. */
export const TakeoutAuditSummary = z.strictObject({
	at: EpochMs,
	icloud: TakeoutIcloudStatus,
	/** The iCloud archive was being copied while the audit read it (one run of `icloud.sync` overlapped). */
	copying: z.boolean(),
	/** The host zone is not in the worker image: dates without an offset were read as UTC. */
	zoneFallback: z.boolean(),
});
export type TakeoutAuditSummary = z.infer<typeof TakeoutAuditSummary>;

// ---- the report (spec 8.3) ----

/** The lists of the report; each is a tile. */
export const TAKEOUT_REPORT_CATEGORIES = [
	"both",
	"only_google",
	"variant",
	"only_icloud",
	"ambiguous",
	"date_differs",
	"icloud_cluster",
	"google_no_date",
	"conflict",
	"json_unmatched",
] as const;
export const TakeoutReportCategory = z.enum(TAKEOUT_REPORT_CATEGORIES);
export type TakeoutReportCategory = z.infer<typeof TakeoutReportCategory>;

/** The lists that exist only when the iCloud archive was read. */
export const TAKEOUT_CROSS_CATEGORIES: readonly TakeoutReportCategory[] = [
	"both",
	"only_google",
	"variant",
	"only_icloud",
	"ambiguous",
	"date_differs",
	"icloud_cluster",
];

export const TakeoutConfidence = z.enum(["high", "medium", "low"]);
export type TakeoutConfidence = z.infer<typeof TakeoutConfidence>;

export const TAKEOUT_REPORT_PAGE = 50;
/** A CSV never has more rows than this. */
export const TAKEOUT_CSV_ROWS = 1_000_000;

/** Narrows a list; every field is optional. */
export const TakeoutReportFilter = z.strictObject({
	confidence: TakeoutConfidence.optional(),
	year: z.number().int().min(1900).max(2200).optional(),
	kind: z.enum(["photo", "video"]).optional(),
});
export type TakeoutReportFilter = z.infer<typeof TakeoutReportFilter>;

/** Where the next page starts: the last row's sort key and id (keyset paging, so a page does not move while the list is read). */
export const TakeoutReportCursor = z.strictObject({
	sort: z.number().int(),
	id: z.number().int().nonnegative(),
});
export type TakeoutReportCursor = z.infer<typeof TakeoutReportCursor>;

export const TakeoutReportRowsInput = z.strictObject({
	category: TakeoutReportCategory,
	filter: TakeoutReportFilter.default({}),
	after: TakeoutReportCursor.nullable().default(null),
	limit: z
		.number()
		.int()
		.min(1)
		.max(TAKEOUT_REPORT_PAGE)
		.default(TAKEOUT_REPORT_PAGE),
});
export type TakeoutReportRowsInput = z.input<typeof TakeoutReportRowsInput>;

/** One line of a list. Names are the owner's, cut and cleaned by the worker; the page shows them as text. */
export const TakeoutReportRow = z.strictObject({
	id: z.number().int().nonnegative(),
	name: z.string().max(400),
	folder: z.string().max(400).nullable(),
	icloudDate: EpochMs.nullable(),
	bestDate: EpochMs.nullable(),
	source: z.string().max(40).nullable(),
	confidence: TakeoutConfidence.nullable(),
	rule: z.number().int().min(1).max(5).nullable(),
	kind: z.enum(["photo", "video", "json"]).nullable(),
	year: z.number().int().nullable(),
	/**
	 * What the list adds: the gap in seconds (`date_differs`, `conflict`), the number of assets (`icloud_cluster`), the number of
	 * edited copies and Live videos that belong to it (`only_google`), or which one it is (`variant`: 1 an edited copy, 2 a Live video).
	 */
	extra: z.number().int().nullable(),
});
export type TakeoutReportRow = z.infer<typeof TakeoutReportRow>;

export const TakeoutReportPage = z.strictObject({
	rows: z.array(TakeoutReportRow).max(TAKEOUT_REPORT_PAGE),
	/** Null: the last page. */
	next: TakeoutReportCursor.nullable(),
	/** All rows of the list under this filter; only the first page says (counting a million rows takes a second), later ones say null. */
	total: Count.nullable(),
});
export type TakeoutReportPage = z.infer<typeof TakeoutReportPage>;

/** The counts of the page's tiles, from the audit's last run. Counts only: an API token may read them. */
export const TakeoutReportTiles = z.strictObject({
	at: EpochMs,
	icloud: TakeoutIcloudStatus,
	copying: z.boolean(),
	zoneFallback: z.boolean(),
	zone: z.string().max(80),
	/** The Takeout alone. */
	takeout: z.strictObject({
		files: Count,
		occurrences: Count,
		photos: Count,
		videos: Count,
		withDate: Count,
		withoutDate: Count,
		sidecarMatched: Count,
		sidecarUnmatched: Count,
		ambiguous: Count,
		albums: Count,
		livePairs: Count,
		motion: Count,
		edited: Count,
		favorited: Count,
		archived: Count,
		trashed: Count,
		place: Count,
		description: Count,
		noJson: Count,
		undated: Count,
		conflicts: Count,
		/** Files whose dates could not be read (the read was too slow); the next run tries again. */
		unread: Count,
	}),
	/** What was read of the iCloud archive (also when it could not be relied on); null when none was read. */
	icloudRead: z
		.strictObject({
			assets: Count,
			assetsDamaged: Count,
			filesDamaged: Count,
			noFile: Count,
			xmpUnreadable: Count,
			/** Characters of library.json that were walked past after a damaged entry, and its length. */
			skippedChars: Count,
			libraryChars: Count,
			/** Damaged entries whose end was a guess: the walk may have swallowed more than that entry. */
			uncertain: Count,
			/** Originals under Photos, Hidden and Shared Albums that no entry of the library points at (deleted or moved photos too). */
			orphans: Count,
			/** Why the archive is `incomplete`, decided by the worker; the screen never recomputes thresholds. Empty when it is not. */
			reasons: z.array(z.enum(["damaged", "skipped", "uncertain", "orphans"])),
		})
		.nullable(),
	/** Against the iCloud archive; null unless its status is `ok` or `incomplete`. */
	icloudCounts: z
		.strictObject({
			assets: Count,
			noFile: Count,
			noDate: Count,
			clusters: Count,
			inClusters: Count,
			clusterThreshold: Count,
			both: Count,
			byRule: z.array(Count).length(5),
			ambiguous: Count,
			onlyGoogle: Count,
			/** Edited copies and Live videos of a match. */
			variants: Count,
			/** Edited copies and Live videos whose original is not in iCloud (counted under it in "only in Google"). */
			onlyVariants: Count,
			onlyIcloud: Count,
			differs: z.strictObject({ high: Count, medium: Count, low: Count }),
		})
		.nullable(),
	/** Rows per list. */
	lists: z.partialRecord(TakeoutReportCategory, Count),
	/** Items per year of the best date. */
	years: z
		.array(z.strictObject({ year: z.number().int(), count: Count }))
		.max(300),
	/** Photos and videos only in iCloud per year of their iCloud date. */
	icloudYears: z
		.array(z.strictObject({ year: z.number().int(), count: Count }))
		.max(300),
});
export type TakeoutReportTiles = z.infer<typeof TakeoutReportTiles>;

// ---- the repair (spec 9) ----

/** What the preview offers (D6): the defaults are the ticks the page starts with. */
export const TakeoutPlanOptions = z.strictObject({
	dates: z.boolean(),
	places: z.boolean(),
	descriptions: z.boolean(),
	favourites: z.boolean(),
	albums: z.boolean(),
	/** Dates of low confidence too (listed in the preview, off by default). */
	lowConfidence: z.boolean(),
	/** Google's date wins over iCloud's embedded one where they differ (off: iCloud's stays). */
	preferGoogle: z.boolean(),
	/** Photos only Google has are added to Immich (D7). */
	googleOnly: z.boolean(),
});
export type TakeoutPlanOptions = z.infer<typeof TakeoutPlanOptions>;

export const DEFAULT_PLAN_OPTIONS: TakeoutPlanOptions = {
	dates: true,
	places: true,
	descriptions: true,
	favourites: true,
	albums: true,
	lowConfidence: false,
	preferGoogle: false,
	googleOnly: false,
};

export const TakeoutPlanCounts = z.strictObject({
	dates: z.strictObject({ high: Count, medium: Count, low: Count }),
	places: Count,
	descriptions: Count,
	favourites: Count,
	albums: Count,
	memberships: Count,
	googleOnly: z.strictObject({ items: Count, bytes: Count, archived: Count }),
	skipped: z.strictObject({
		xmp: Count,
		trashed: Count,
		undated: Count,
		lowDate: Count,
	}),
});
export type TakeoutPlanCounts = z.infer<typeof TakeoutPlanCounts>;

/** A preview: what the repair would do, frozen. Counts only (the rows have names and are the panel's). */
export const TakeoutPlanSummary = z.strictObject({
	id: z.string().regex(FOLDER_ID),
	at: EpochMs,
	/** The audit the preview was made from. */
	auditAt: EpochMs,
	options: TakeoutPlanOptions,
	/** Rows to do (one per photo). */
	rows: Count,
	/** What the worker computed over the options, the audit, the zone and every row: the apply checks it again. */
	digest: z.string().regex(/^[0-9a-f]{64}$/),
	counts: TakeoutPlanCounts,
	/** Rows no repair that is not taken back has dealt with yet (a row a repair left alone is dealt with: the same preview would leave it alone again). */
	left: Count,
	/** The same for the first 20 rows (what "Try on 20" would do). */
	leftFirst: Count,
});
export type TakeoutPlanSummary = z.infer<typeof TakeoutPlanSummary>;

export const TakeoutApplyState = z.enum([
	"running",
	"files",
	"stopped",
	"failed",
	"done",
	/** The files are taken back, Immich still holds what neo set there: it can be taken back again. It blocks every new repair. */
	"undoing",
	/** The record of what the repair changed is damaged: what could be read is taken back, the rest cannot be. It can be taken back again or closed; it blocks nothing. */
	"damaged",
	"undone",
	/** A damaged repair the owner gave up on: nothing more is taken back, what it changed stays. It counts as undone for the order of undos. */
	"closed",
]);
export type TakeoutApplyState = z.infer<typeof TakeoutApplyState>;

const Tally = z.record(z.string().max(40), Count);

/** One repair that was applied (or begun). Counts only. */
export const TakeoutApplySummary = z.strictObject({
	id: z.string().regex(FOLDER_ID),
	planId: z.string().regex(FOLDER_ID),
	at: EpochMs,
	finishedAt: EpochMs.nullable(),
	/** It was the first try on 20 items. */
	first20: z.boolean(),
	state: TakeoutApplyState,
	undone: z.boolean(),
	/** Rows this repair did, by what became of them (`files`, `skipped`, `applied`, `pending`, ...). */
	rows: Tally,
	/** What it did to files (`written`, `links`, `copies`, `unchanged`, `bytes`) and in Immich (`favourites`, `albumed`, ...). */
	files: Tally,
	immich: Tally,
	/** Rows it skipped, by reason. */
	skipped: Tally,
	/** Immich has not shown the new dates for these yet (refresh runs in Immich's own time). */
	pending: Count,
	/** More than one apply of this plan exists, and this is the newest that is not undone: only this one can be undone. */
	undoable: z.boolean(),
});
export type TakeoutApplySummary = z.infer<typeof TakeoutApplySummary>;

export const TAKEOUT_PLAN_PAGE = 50;

export const TakeoutPlanRowKind = z.enum(["icloud", "google"]);
export type TakeoutPlanRowKind = z.infer<typeof TakeoutPlanRowKind>;

/** One line of the preview. Names are the owner's, cut and cleaned by the worker: panel only. */
export const TakeoutPlanRow = z.strictObject({
	seq: z.number().int().nonnegative(),
	kind: TakeoutPlanRowKind,
	name: z.string().max(400),
	oldDate: EpochMs.nullable(),
	date: EpochMs.nullable(),
	confidence: TakeoutConfidence.nullable(),
	source: z.string().max(40).nullable(),
	place: z.boolean(),
	description: z.boolean(),
	favorite: z.boolean(),
	archived: z.boolean(),
	albums: z.array(z.string().max(200)).max(20),
});
export type TakeoutPlanRow = z.infer<typeof TakeoutPlanRow>;

export const TakeoutPlanRowsInput = z.strictObject({
	planId: z.string().regex(FOLDER_ID),
	kind: TakeoutPlanRowKind.optional(),
	after: z.number().int().nonnegative().nullable().default(null),
	limit: z
		.number()
		.int()
		.min(1)
		.max(TAKEOUT_PLAN_PAGE)
		.default(TAKEOUT_PLAN_PAGE),
});
export type TakeoutPlanRowsInput = z.input<typeof TakeoutPlanRowsInput>;

export const TakeoutPlanPage = z.strictObject({
	rows: z.array(TakeoutPlanRow).max(TAKEOUT_PLAN_PAGE),
	next: z.number().int().nonnegative().nullable(),
});
export type TakeoutPlanPage = z.infer<typeof TakeoutPlanPage>;

export const TakeoutPlanMakeInput = z.strictObject({
	options: TakeoutPlanOptions.default(DEFAULT_PLAN_OPTIONS),
});
export type TakeoutPlanMakeInput = z.input<typeof TakeoutPlanMakeInput>;

/** The owner confirmed this preview: the digest says which one. `first20`: only the first 20 items (the try). */
export const TakeoutApplyInput = z.strictObject({
	planId: z.string().regex(FOLDER_ID),
	digest: z.string().regex(/^[0-9a-f]{64}$/),
	first20: z.boolean(),
});
export type TakeoutApplyInput = z.infer<typeof TakeoutApplyInput>;

/** Asks Immich again about the photos of a repair it had not shown yet (the repair itself is not applied again). */
export const TakeoutRecheckInput = z.strictObject({
	applyId: z.string().regex(FOLDER_ID),
});
export type TakeoutRecheckInput = z.infer<typeof TakeoutRecheckInput>;

export const TakeoutUndoInput = z.strictObject({
	applyId: z.string().regex(FOLDER_ID),
	/**
	 * Finish a repair that waits for Immich (`undoing`) without it: the files are put back as far as they are not yet, and what neo set
	 * in Immich (favourites, albums, visibility) stays there.
	 */
	withoutImmich: z.boolean().default(false),
	/**
	 * Close a repair whose record is damaged (`damaged`): neo gives up on taking back what the record lost. No file and nothing in
	 * Immich is changed; the repair counts as undone, so older repairs can be taken back and a new one made.
	 */
	close: z.boolean().default(false),
});
export type TakeoutUndoInput = z.infer<typeof TakeoutUndoInput>;

/**
 * Where the repair can reach Immich (D14): the iCloud item's connection when it has one, else the connection made in the Repair
 * tab (`takeout`); null when there is none (the repair is files only). The key is in neither.
 */
export const TakeoutImmichState = z.strictObject({
	connected: z.boolean(),
	container: z.string().max(200).nullable(),
	source: z.enum(["icloud", "takeout"]).nullable(),
	/** A connection made in the Repair tab is stored (its key is in the vault), whichever one the repair uses now. */
	own: z.boolean(),
});
export type TakeoutImmichState = z.infer<typeof TakeoutImmichState>;

/** The Immich of this host the repair talks to when the iCloud item has none (D14): the container, its port and an administrator key. */
export const TakeoutImmichConnectInput = z.strictObject({
	container: ICloudImmich.shape.container,
	port: ICloudImmich.shape.port,
	library: ICloudImmich.shape.library,
	key: z.string().min(1).max(512),
});
export type TakeoutImmichConnectInput = z.infer<
	typeof TakeoutImmichConnectInput
>;

export const TakeoutView = z.strictObject({
	/** False: this host cannot run it; `reason` says why. */
	available: z.boolean(),
	reason: z.string().max(300).nullable(),
	settings: TakeoutSettings.nullable(),
	/** The archive folder on this host. */
	archivePath: z.string().max(600).nullable(),
	/** The disk of the copy when it is on this host (not on a share). */
	disk: ICloudDisk.nullable(),
	survey: TakeoutSurveyCounts.nullable(),
	lastImport: TakeoutLastImport.nullable(),
	active: TakeoutActive.nullable(),
	audit: TakeoutAuditSummary.nullable(),
	/** A run began a report and ended without one: why. The Report tab says it and offers "Look again". */
	auditFailed: z
		.strictObject({ at: EpochMs, detail: z.string().max(400) })
		.nullable(),
	/** iCloud was copied after the report was made: the page says "Look again". */
	auditStale: z.boolean(),
	plan: TakeoutPlanSummary.nullable(),
	/** The newest preview run failed: why. The Repair tab says it. */
	planFailed: z.string().max(400).nullable(),
	applies: z.array(TakeoutApplySummary).max(100),
	/** Why a repair cannot be made now (the report cannot be relied on, iCloud is copying, ...); null when it can. */
	repairBlocked: z.string().max(300).nullable(),
	/** The repair reaches Immich through the iCloud item's connection (D14). */
	immich: TakeoutImmichState,
});
export type TakeoutView = z.infer<typeof TakeoutView>;

// ---- duplicates (spec 10) ----

export const TAKEOUT_DUPLICATE_SCOPES = [
	"takeout",
	"icloud",
	"across",
] as const;
/** `takeout`: one Google file under several names; `icloud`: several assets with one original; `across`: a Google file that is also an iCloud original (expected). */
export const TakeoutDuplicateScope = z.enum(TAKEOUT_DUPLICATE_SCOPES);
export type TakeoutDuplicateScope = z.infer<typeof TakeoutDuplicateScope>;

export const TAKEOUT_DUPLICATE_PAGE = 50;

export const TakeoutDuplicateScopeCounts = z.strictObject({
	/** Groups of files with the same bytes. */
	groups: Count,
	/** The files beyond the first of each group. */
	extra: Count,
});
export type TakeoutDuplicateScopeCounts = z.infer<
	typeof TakeoutDuplicateScopeCounts
>;

/** What Immich said when it was last asked (a count only; nothing in it is a name or an id). */
export const TakeoutDuplicateImmich = z.strictObject({
	checkedAt: EpochMs,
	/** Takeout files neo asked about. */
	files: Count,
	/** Of those, the ones Immich holds already. */
	have: Count,
	/** ... held in neo's own libraries (the iCloud archive, the added Google photos). */
	neo: Count,
	/** ... held from another source (a phone upload): "already in Immich". */
	other: Count,
	/** ... not looked at one by one (there were too many). */
	unclassified: Count,
	/** What Immich itself calls duplicates (near-duplicates included); null when this Immich has no such list. */
	duplicateGroups: Count.nullable(),
	duplicateAssets: Count.nullable(),
});
export type TakeoutDuplicateImmich = z.infer<typeof TakeoutDuplicateImmich>;

export const TakeoutStackRunState = z.enum([
	"running",
	"done",
	"failed",
	"stopped",
	"undone",
	/** Its record was damaged when it was taken apart: what could be found was; neo offers nothing more for it. */
	"damaged",
]);
export type TakeoutStackRunState = z.infer<typeof TakeoutStackRunState>;

/** One run of "Stack exact duplicates in Immich". Counts only. */
export const TakeoutStackRun = z.strictObject({
	id: z.string().regex(FOLDER_ID),
	at: EpochMs,
	finishedAt: EpochMs.nullable(),
	state: TakeoutStackRunState,
	undone: z.boolean(),
	/** `groups`, `stacked`, `assets`, `alreadyStacked`, `notInImmich`, `tooMany`, `refused`. */
	counts: z.record(z.string().max(40), Count),
});
export type TakeoutStackRun = z.infer<typeof TakeoutStackRun>;

export const TakeoutDuplicates = z.strictObject({
	/** When the groups were made (the audit's time); null: there is no report yet. */
	builtAt: EpochMs.nullable(),
	scopes: z.strictObject({
		takeout: TakeoutDuplicateScopeCounts,
		icloud: TakeoutDuplicateScopeCounts,
		across: TakeoutDuplicateScopeCounts,
	}),
	immich: TakeoutDuplicateImmich.nullable(),
	runs: z.array(TakeoutStackRun).max(50),
	/** Whether Immich is connected (the same as the Repair tab's). */
	connected: z.boolean(),
	/** The compose project (stack) of the connected Immich, when it is one: the page opens Immich the way the Stacks list opens it. */
	immichProject: z.string().max(128).nullable(),
});
export type TakeoutDuplicates = z.infer<typeof TakeoutDuplicates>;

export const TakeoutDuplicateItem = z.strictObject({
	side: z.enum(["google", "icloud"]),
	name: z.string().max(400),
	folder: z.string().max(400).nullable(),
});
export type TakeoutDuplicateItem = z.infer<typeof TakeoutDuplicateItem>;

/** One group. Names are the owner's: the panel's only. */
export const TakeoutDuplicateGroup = z.strictObject({
	id: z.number().int().nonnegative(),
	size: Count.nullable(),
	/** How many files the group has (the list shows the first 50). */
	members: Count,
	items: z.array(TakeoutDuplicateItem).max(50),
});
export type TakeoutDuplicateGroup = z.infer<typeof TakeoutDuplicateGroup>;

export const TakeoutDuplicateGroupsInput = z.strictObject({
	scope: TakeoutDuplicateScope,
	/** The id of the last group of the page before. */
	after: z.number().int().nonnegative().nullable().default(null),
	limit: z
		.number()
		.int()
		.min(1)
		.max(TAKEOUT_DUPLICATE_PAGE)
		.default(TAKEOUT_DUPLICATE_PAGE),
});
export type TakeoutDuplicateGroupsInput = z.input<
	typeof TakeoutDuplicateGroupsInput
>;

export const TakeoutDuplicatePage = z.strictObject({
	groups: z.array(TakeoutDuplicateGroup).max(TAKEOUT_DUPLICATE_PAGE),
	next: z.number().int().nonnegative().nullable(),
	/** All groups of the scope; only the first page says. */
	total: Count.nullable(),
});
export type TakeoutDuplicatePage = z.infer<typeof TakeoutDuplicatePage>;

/** The owner confirmed these groups: `builtAt` says which (the run refuses when the report was made again since). */
export const TakeoutStackInput = z.strictObject({
	builtAt: EpochMs,
});
export type TakeoutStackInput = z.infer<typeof TakeoutStackInput>;

export const TakeoutUnstackInput = z.strictObject({
	runId: z.string().regex(FOLDER_ID),
});
export type TakeoutUnstackInput = z.infer<typeof TakeoutUnstackInput>;

// ---- procedure inputs ----

/** `folder` empty: the root of the share, of the home folder (`place: "home"`) or of `/srv/takeout`. */
export const TakeoutFoldersInput = z
	.strictObject({
		place: z.enum(["home", "share"]).optional(),
		share: MountName.nullable(),
		folder: z.union([z.literal(""), ICloudFolder]),
	})
	.refine(
		(l) => l.place === undefined || (l.place === "home") === (l.share === null),
		{
			message:
				"A folder in the home folder has no share; a NAS folder needs one.",
			path: ["share"],
		},
	);

/** What the page offers a new import (`suggestTakeout`). */
export const TakeoutSuggestions = z.strictObject({
	source: TakeoutLocation,
	archive: TakeoutLocation,
});
export type TakeoutSuggestions = z.infer<typeof TakeoutSuggestions>;

export const TakeoutFolderList = z.strictObject({
	/** The folder on this host that was listed. */
	path: z.string().max(600),
	folders: z.array(z.string().max(255)).max(1000),
	/** The disk of `/srv/takeout`; null for a share. */
	disk: ICloudDisk.nullable(),
});
export type TakeoutFolderList = z.infer<typeof TakeoutFolderList>;

export const TakeoutCreateFolderInput = TakeoutLocation;

export const TakeoutSetFoldersInput = z.strictObject({
	source: TakeoutLocation,
	archive: TakeoutLocation,
});
export type TakeoutSetFoldersInput = z.infer<typeof TakeoutSetFoldersInput>;

// ---- Move... for the copy ----

/**
 * Where neod's copy goes. The Takeout folder is the owner's own raw material and is never moved here. Not the legacy
 * `/srv/takeout`: that is for rows stored before the storage order.
 */
export const TakeoutMoveInput = z.strictObject({
	archive: TakeoutLocation.refine((l) => takeoutPlace(l) !== "local", {
		message: "Choose a folder in the home folder or on a NAS share.",
	}),
});
export type TakeoutMoveInput = z.infer<typeof TakeoutMoveInput>;

export const TakeoutMovePreview = z.strictObject({
	from: z.string().max(600),
	to: z.string().max(600),
	files: z.number().int().nonnegative(),
	bytes: z.number().int().nonnegative(),
	freeBytes: z.number().int().nonnegative(),
	/** One rename on one file system: no copy, no old folder to keep. */
	sameFs: z.boolean(),
	/** A stopped move of these two folders is there: it goes on where it was. */
	resume: z.boolean(),
	notes: z.array(z.string().max(300)).max(10),
});
export type TakeoutMovePreview = z.infer<typeof TakeoutMovePreview>;

export const TakeoutMoveState = z.strictObject({
	jobId: z.string().nullable(),
	/** The step the move is on, in words; null when none runs. */
	phase: z.string().max(200).nullable(),
	error: z.string().max(900).nullable(),
	undo: z
		.strictObject({
			at: EpochMs,
			/** The old folder that was kept (named `_old-...`); null for a rename. */
			kept: z.string().max(600).nullable(),
		})
		.nullable(),
});
export type TakeoutMoveState = z.infer<typeof TakeoutMoveState>;
