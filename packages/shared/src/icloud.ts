import { z } from "zod";
import { MountName } from "./storage.js";
import type { StorageLayout } from "./storage-layout.js";
import { EpochMs } from "./terminal.js";

// The iCloud archive: one Apple ID, copied one way into a folder of a NAS share or of this host. It is a backup item of
// the kind `icloud` (one row, fixed id); the worker in `apps/server/icloud` speaks the codes below.

export const ICLOUD_ITEM_ID = "icloud";
/** Where an archive on this host lives; the installer makes it, owned by neo. */
export const ICLOUD_LOCAL_ROOT = "/srv/icloud";

const FOLDER_PART = /^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]*$/u;

/** A folder below a share's root or below `/srv/icloud`: 1 to 8 plain names, none hidden. */
export const ICloudFolder = z
	.string()
	.max(400)
	.refine(
		(folder) => {
			const parts = folder.split("/");
			return (
				parts.length <= 8 &&
				parts.every(
					(part) =>
						part.length <= 100 &&
						part.trim() === part &&
						FOLDER_PART.test(part),
				)
			);
		},
		{ message: "Use plain folder names (letters, digits, spaces, - _ .)." },
	);

export const ICloudDestination = z.strictObject({
	/** A NAS share mounted by neo; null: this host, below `/srv/icloud`. */
	share: MountName.nullable(),
	folder: ICloudFolder,
});
export type ICloudDestination = z.infer<typeof ICloudDestination>;

/**
 * Where one part of the archive (Drive, or Photos) lives: a folder below the login user's home folder, or one below a NAS share.
 * Drive and Photos each have their own (the storage rule, docs/storage-order.md); an account made before that has one folder for
 * both, the "legacy" `destination`, until the owner moves it.
 */
export const ICloudTarget = z
	.strictObject({
		place: z.enum(["home", "share"]),
		/** The NAS share's mount name for `share`; null for `home`. */
		share: MountName.nullable(),
		folder: ICloudFolder,
	})
	.refine((t) => (t.place === "home") === (t.share === null), {
		message:
			"A folder in the home folder has no share; a NAS folder needs one.",
		path: ["share"],
	});
export type ICloudTarget = z.infer<typeof ICloudTarget>;

/** The two parts that have a folder of their own. */
export type ICloudPart = "drive" | "photos";

/**
 * Folders of one place that lie in one another (or are the same). Without regard to case, as the server's `overlaps` does: a share
 * (SMB, NFS from a Mac) can be case-insensitive, and refusing `Pictures` next to `pictures/iCloud` on one that is not is the safe side.
 */
export function targetsOverlap(a: ICloudTarget, b: ICloudTarget): boolean {
	if (a.place !== b.place || a.share !== b.share) return false;
	const x = a.folder.toLowerCase();
	const y = b.folder.toLowerCase();
	return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

export const ICloudContent = z
	.strictObject({
		photos: z.boolean(),
		/** The iCloud Shared Photo Library, next to the personal one. */
		sharedLibrary: z.boolean(),
		hidden: z.boolean(),
		sharedAlbums: z.boolean(),
		/** The edited rendering of a picture next to its original. */
		edited: z.boolean(),
		drive: z.boolean(),
		/** Top-level Drive folders; empty: everything. */
		driveFolders: z
			.array(
				z
					.string()
					.min(1)
					.max(255)
					// biome-ignore lint/suspicious/noControlCharactersInRegex: a NUL must be refused
					.regex(/^[^/\\\u0000]+$/),
			)
			.max(200),
	})
	.refine((c) => c.photos || c.drive, { message: "Choose Photos or Drive." });
export type ICloudContent = z.infer<typeof ICloudContent>;

/** An Immich server running in a container on this host. */
export const ICloudImmich = z.strictObject({
	container: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
	/**
	 * The compose project and service the container belongs to, noted by neo when the container is chosen (null: not a compose
	 * service). A name can be given to another container later; these are what says it is still the same Immich.
	 */
	project: z.string().max(128).nullable().default(null),
	service: z.string().max(128).nullable().default(null),
	port: z.number().int().min(1).max(65535),
	/** Empty: the library over the archive is found or made. */
	library: z.union([z.literal(""), z.uuid()]),
});
export type ICloudImmich = z.infer<typeof ICloudImmich>;

const Email = z.string().trim().toLowerCase().pipe(z.email().max(254));

/**
 * Stored in `backup_item.config`. No secret is ever in here.
 *
 * An account made before Drive and Photos had folders of their own is stored as it always was: one `destination` (the "legacy"
 * folder, which holds `Drive/`, `Photos/`, `Hidden/`, `Shared Albums/` and `.neo/`). It is never rewritten, so a release before
 * this one still reads it. A new account has `drive` and/or `photos` instead (see `resolveICloudSettings`).
 */
export const ICloudSettings = z.strictObject({
	email: Email,
	destination: ICloudDestination.optional(),
	drive: ICloudTarget.nullable().optional(),
	photos: ICloudTarget.nullable().optional(),
	content: ICloudContent,
	immich: ICloudImmich.nullable(),
});
export type ICloudSettings = z.infer<typeof ICloudSettings>;

/** What an account is, whatever way it is stored: either one legacy folder, or a folder for each part that is chosen. */
export interface ICloudAccountConfig {
	email: string;
	/** The folder for Drive; null when Drive is not chosen or the account is legacy. */
	drive: ICloudTarget | null;
	photos: ICloudTarget | null;
	/** One folder for everything, as before; set exactly when `drive` and `photos` are both null. */
	legacy: ICloudDestination | null;
	content: ICloudContent;
	immich: ICloudImmich | null;
}

/** The problem of a choice of folders, or null when it is fine. Used by the inputs and when a stored row is read. */
export function targetsProblem(v: {
	destination?: ICloudDestination | null | undefined;
	drive?: ICloudTarget | null | undefined;
	photos?: ICloudTarget | null | undefined;
	content: { drive: boolean; photos: boolean };
}): string | null {
	const drive = v.drive ?? null;
	const photos = v.photos ?? null;
	if (v.destination) {
		return drive || photos
			? "Choose one folder for everything, or a folder for Drive and one for Photos, not both."
			: null;
	}
	if (v.content.drive && !drive) return "Choose a folder for Drive.";
	if (v.content.photos && !photos) return "Choose a folder for Photos.";
	if (!v.content.drive && drive)
		return "A folder for Drive needs Drive to be chosen.";
	if (!v.content.photos && photos)
		return "A folder for Photos needs Photos to be chosen.";
	if (drive && photos && targetsOverlap(drive, photos))
		return "The folder for Drive and the folder for Photos must be two different folders, neither inside the other.";
	return null;
}

/** The account as it is, or null when the stored row is not a consistent choice (it then reads as not connected). */
export function resolveICloudSettings(
	s: ICloudSettings,
): ICloudAccountConfig | null {
	if (targetsProblem(s) !== null) return null;
	return {
		email: s.email,
		drive: s.drive ?? null,
		photos: s.photos ?? null,
		legacy: s.destination ?? null,
		content: s.content,
		immich: s.immich,
	};
}

/** The row to store: a legacy account in the shape it always had, a new one with its folders. */
export function storedICloudSettings(c: ICloudAccountConfig): ICloudSettings {
	if (c.legacy)
		return {
			email: c.email,
			destination: c.legacy,
			content: c.content,
			immich: c.immich,
		};
	return {
		email: c.email,
		drive: c.drive,
		photos: c.photos,
		content: c.content,
		immich: c.immich,
	};
}

/** The folders offered to a new connection: Drive in the home folder, Photos on the Home share (else in the home folder). */
export function suggestTargets(l: StorageLayout): {
	drive: ICloudTarget;
	photos: ICloudTarget;
} {
	return {
		drive: { place: "home", share: null, folder: "iCloud Drive" },
		photos:
			l.homeShare !== null
				? { place: "share", share: l.homeShare, folder: "Pictures/iCloud" }
				: { place: "home", share: null, folder: "Pictures/iCloud" },
	};
}

/** Whether a folder is the login user's (the home folder, or a folder on the Home share): then the worker is the login user. */
export function runsAsLogin(
	t: { drive: ICloudTarget | null; photos: ICloudTarget | null },
	l: StorageLayout,
): boolean {
	return [t.drive, t.photos].some(
		(x) =>
			x !== null &&
			(x.place === "home" || (x.share !== null && x.share === l.homeShare)),
	);
}

/**
 * Who the worker's container runs as. Files in the login user's home folder (and on the Home share) must belong to the login user,
 * so the container is that user, plus the group `neo-stacks` so that it can write its sign-in into the job folder, which stays neo's
 * (mode 2770, group `neo-stacks`). Every other target is written as neo. Never root.
 */
export function workerUser(
	t: { drive: ICloudTarget | null; photos: ICloudTarget | null },
	l: StorageLayout,
	ids: {
		neo: string;
		login: { uid: number; gid: number };
		stacksGid: number;
	},
): { user: string; groupAdd: number[] } {
	if (!runsAsLogin(t, l)) return { user: ids.neo, groupAdd: [] };
	const ok = (n: number) => Number.isInteger(n) && n > 0 && n < 2 ** 31;
	if (!ok(ids.login.uid) || !ok(ids.login.gid) || !ok(ids.stacksGid))
		throw new RangeError("The worker never runs as root or as an unknown id");
	return {
		user: `${ids.login.uid}:${ids.login.gid}`,
		groupAdd: [ids.stacksGid],
	};
}

const immichNeedsPhotos = (v: {
	content: { photos: boolean };
	immich: unknown;
}) => v.immich === null || v.content.photos;
const IMMICH_MESSAGE = { message: "Immich needs Photos." };
/** Adds the problem of a choice of folders to the input. */
const checkTargets = (
	v: Parameters<typeof targetsProblem>[0],
	ctx: z.core.$RefinementCtx,
) => {
	const problem = targetsProblem(v);
	if (problem)
		ctx.addIssue({ code: "custom", message: problem, path: ["drive"] });
};

// ---- errors ----

export const ICloudErrorCode = z.enum([
	"invalid_credentials",
	"account_locked",
	"terms_required",
	"mfa_required",
	"mfa_rejected",
	"mfa_timeout",
	"mfa_unsupported",
	"network",
	"apple_unavailable",
	"web_access_disabled",
	"adp_approval",
	"photos_indexing",
	"apple_changed",
	"apple_error",
	"storage_full",
	"storage_unavailable",
	"archive_changed",
	"archive_missing",
	"archive_not_empty",
	"archive_account",
	"busy",
	"filesystem",
	"user_file",
	"incomplete",
	"missing_file",
	"unknown_type",
	"too_deep",
	"missing",
	"immich_unreachable",
	"immich_auth",
	"immich_path",
	"immich_failed",
	"worker_start",
	"stopped",
	"internal",
]);
export type ICloudErrorCode = z.infer<typeof ICloudErrorCode>;

/** Only these pause the schedule: the owner has to do something about the sign-in. */
export const ICLOUD_SIGN_IN_CODES: ReadonlySet<ICloudErrorCode> = new Set([
	"invalid_credentials",
	"account_locked",
	"terms_required",
	"mfa_required",
	"mfa_rejected",
	"mfa_timeout",
	"mfa_unsupported",
]);

/** What happened and what to do about it, for the owner. */
export const ICLOUD_ERROR_TEXT: Record<ICloudErrorCode, string> = {
	invalid_credentials:
		"Apple did not accept the Apple ID and password. Enter the password again.",
	account_locked:
		"Apple has locked this account. Unlock it at iforgot.apple.com, then sign in again.",
	terms_required:
		"Apple wants new terms accepted. Sign in at icloud.com, accept them, then try again.",
	mfa_required:
		"Apple asks for a new verification code. Sign in again and enter it.",
	mfa_rejected: "The verification code was not accepted. Sign in again.",
	mfa_timeout:
		"No verification code was entered within five minutes. Sign in again.",
	mfa_unsupported:
		"This account asks for a security key or an older two-step check, which neod cannot do.",
	network:
		"Apple could not be reached. Check this host's internet connection; the next run tries again.",
	apple_unavailable:
		"Apple's service did not answer or asks to wait. The next run tries again.",
	web_access_disabled:
		"Web access to iCloud data is off for this account. On the iPhone, turn on Settings › Apple ID › iCloud › Access iCloud Data on the Web.",
	adp_approval:
		"Advanced Data Protection is on and Apple did not get approval. Turn on “Access iCloud Data on the Web” and approve the request on a trusted device while neod signs in, or turn Advanced Data Protection off.",
	photos_indexing:
		"iCloud Photos is still preparing the library. The next run tries again.",
	apple_changed:
		"Apple changed its sign-in service. neod needs an update before this works again.",
	apple_error: "Apple answered with an error neod does not know.",
	storage_full: "There is not enough free space where the archive is.",
	storage_unavailable:
		"The archive's share or disk is not available. Check Disk › NAS shares.",
	archive_changed: "The archive folder was replaced while the run started.",
	archive_missing:
		"The archive is not in its folder any more. Its disk or share may not be mounted; neod does not start a second copy.",
	archive_not_empty: "Choose an empty folder for the archive.",
	archive_account: "That folder holds the archive of another Apple ID.",
	busy: "Another run is writing this archive.",
	filesystem: "A file or folder could not be written.",
	user_file:
		"A file that is not from iCloud is in the way. It was left as it is.",
	incomplete: "A download ended early.",
	missing_file: "iCloud does not offer this file (yet).",
	unknown_type: "A kind of item neod does not know.",
	too_deep: "Folders are nested too deeply.",
	missing: "The chosen folder is not in iCloud Drive.",
	immich_unreachable: "Immich did not answer. Is it running on this host?",
	immich_auth:
		"Immich refused the API key. It needs a key of an administrator.",
	immich_path:
		"Immich does not import the archive's Photos folder. Check the library's import path and the volume of the Immich container.",
	immich_failed: "Immich answered with an error.",
	worker_start: "The iCloud worker could not be started.",
	stopped: "Stopped.",
	internal: "Something unexpected went wrong. The job's log has the detail.",
};

// ---- what the UI reads ----

const Count = z.number().int().nonnegative();

export const ICloudProblem = z.strictObject({
	code: ICloudErrorCode,
	/** Redacted technical detail. */
	detail: z.string().max(400),
});
export type ICloudProblem = z.infer<typeof ICloudProblem>;

export const ICloudTestResult = z.strictObject({
	at: EpochMs,
	/** Null: the sign-in and what was chosen work. */
	error: ICloudProblem.nullable(),
	/** Top-level Drive folders to choose from; null: Drive was not looked at. */
	driveFolders: z.array(z.string().max(255)).max(1000).nullable(),
	sharedLibrary: z.boolean().nullable(),
	sharedAlbums: Count.nullable(),
	/** Null: no Immich chosen, or not reached because the sign-in failed. */
	immich: z.strictObject({ error: ICloudProblem.nullable() }).nullable(),
});
export type ICloudTestResult = z.infer<typeof ICloudTestResult>;

export const ICloudSkip = z.strictObject({
	path: z.string().max(1000),
	reason: ICloudErrorCode,
});
export type ICloudSkip = z.infer<typeof ICloudSkip>;

export const ICloudNote = z.enum([
	"no_shared_library",
	"no_hidden_album",
	"no_shared_albums",
]);
export type ICloudNote = z.infer<typeof ICloudNote>;

/** A name from the owner's own iCloud (an album, a Drive folder): untrusted text, shown as plain text. */
const Label = z.string().max(100);
/** The personal library, the Shared Photo Library or the Hidden album, as the archive holds it. */
const PhotoPart = z.object({
	/** Pictures and videos in the archive (a Live Photo is one). */
	items: Count,
	/** Of those, saved (or changed) by this run. */
	fresh: Count,
	/** What their files take, the edited renderings included. */
	bytes: Count,
});

/**
 * What the archive holds after a run, counted by the worker from its own list of copied files (never read in neo). Every part is
 * optional: a part that was not chosen is absent, and a run of an older worker has no summary at all.
 */
export const ICloudSummary = z.object({
	photos: PhotoPart.optional(),
	sharedLibrary: PhotoPart.optional(),
	hidden: PhotoPart.optional(),
	sharedAlbums: PhotoPart.extend({ albums: Count }).optional(),
	albums: z
		.object({
			count: Count,
			/** The first 20 by name; `count` says how many there are. */
			names: z.array(Label).max(20),
		})
		.optional(),
	favorites: Count.optional(),
	drive: z
		.object({
			folders: Count,
			files: Count,
			fresh: Count,
			bytes: Count,
			/** The biggest top-level folders (the name is empty for files at the top); `topCount` says how many there are. */
			top: z
				.array(z.object({ name: Label, files: Count, bytes: Count }))
				.max(20),
			topCount: Count,
		})
		.optional(),
});
export type ICloudSummary = z.infer<typeof ICloudSummary>;

export const ICloudLastRun = z.strictObject({
	at: EpochMs,
	checked: Count,
	downloaded: Count,
	bytes: Count,
	skippedCount: Count,
	/** The first of them; all are in `.neo/skipped.json` of the archive. */
	skipped: z.array(ICloudSkip).max(100),
	/** What the earlier versions of changed Drive files take. */
	versionsBytes: Count.nullable(),
	notes: z.array(ICloudNote).max(10),
	immich: z
		.strictObject({
			/** Pictures Immich has not imported yet. */
			pending: Count.nullable(),
			error: ICloudProblem.nullable(),
		})
		.nullable(),
});
export type ICloudLastRun = z.infer<typeof ICloudLastRun>;

/**
 * What the page shows of the last run: the stored run and, next to it, what only this release knows (how long the copy itself took,
 * what the archive holds). Those two are kept under a key of their own and never inside `ICloudLastRun`, which the release before
 * this one parses strictly; absent for a run saved before, or when what is stored is not in this shape.
 */
export const ICloudLastRunView = ICloudLastRun.extend({
	durationMs: Count.optional(),
	summary: ICloudSummary.optional(),
});
export type ICloudLastRunView = z.infer<typeof ICloudLastRunView>;

/** Whether a heads-up before a scheduled run could reach the owner now (only meaningful while the setting is on). */
export const ICloudHeadsUp = z.enum(["ready", "kind-off", "no-device"]);
export type ICloudHeadsUp = z.infer<typeof ICloudHeadsUp>;

/** One named step of a running iCloud job: the container starting, the sign-in, the code, then what is copied. */
export const ICloudStep = z.strictObject({
	id: z.string().max(40),
	label: z.string().max(100),
	state: z.enum(["pending", "running", "done", "failed"]),
});
export type ICloudStep = z.infer<typeof ICloudStep>;

export const ICloudActive = z.strictObject({
	jobId: z.string().max(100),
	kind: z.enum(["sync", "test"]),
	/** The named steps so far; the one that is running is the current one, a failed one is where it stopped. */
	steps: z.array(ICloudStep).max(30),
	/** The worker's stage now (`signin`, `drive`, `library`, ...); null before the first one. */
	phase: z.string().max(40).nullable(),
	/** How far along, only where the total is known (the photo library); null: the bar is indeterminate. */
	percent: z.number().min(0).max(100).nullable(),
	/** The last things the worker said, cleaned: no control characters, secrets or addresses. */
	lines: z.array(z.string().max(300)).max(12),
	/** While a scheduled run waits to try again: when. */
	retryAt: EpochMs.nullable(),
	/** Set while the job waits for a verification code. */
	code: z
		.strictObject({
			method: z.string().max(40),
			left: Count,
			/** The last code was wrong; `resent`: Apple sent a new one. */
			rejected: z.boolean(),
			resent: z.boolean(),
		})
		.nullable(),
	progress: z
		.strictObject({
			checked: Count,
			downloaded: Count,
			bytes: Count,
			skipped: Count,
			items: Count,
			total: Count.nullable(),
			/** Where the worker is: a Drive folder, or the month of the photos it is on. */
			where: z.string().max(200).nullable(),
		})
		.nullable(),
});
export type ICloudActive = z.infer<typeof ICloudActive>;

/**
 * What a run leaves free on the disk of the archive. Where neo itself lives too (its database, Docker, the machines) the
 * copy stops early: 10 GiB or a tenth of the disk, whichever is more. On a share or a disk of its own the reserve is small.
 */
export const icloudReserve = (totalBytes: number, withNeo: boolean): number =>
	withNeo ? Math.max(10 * 2 ** 30, Math.ceil(totalBytes / 10)) : 256 * 2 ** 20;

/** The disk of an archive on this host. */
export const ICloudDisk = z.strictObject({
	freeBytes: z.number().int().nonnegative(),
	totalBytes: z.number().int().nonnegative(),
	/** The copy stops when this much is left. */
	reserveBytes: z.number().int().nonnegative(),
	/** The disk also holds neo itself: a full disk would stop it. */
	withNeo: z.boolean(),
});
export type ICloudDisk = z.infer<typeof ICloudDisk>;

/** A folder of Drive or Photos as the page shows it. */
export const ICloudTargetView = z.strictObject({
	target: ICloudTarget,
	/** The folder on this host. */
	path: z.string().max(600),
	/** Its disk, when it is on this host (the home folder, not a share). */
	disk: ICloudDisk.nullable(),
});
export type ICloudTargetView = z.infer<typeof ICloudTargetView>;

export const ICloudView = z.strictObject({
	/** False: this host cannot run it; `reason` says why. */
	available: z.boolean(),
	reason: z.string().max(300).nullable(),
	account: z
		.strictObject({
			email: Email,
			content: ICloudContent,
			immich: ICloudImmich.nullable(),
			/**
			 * The one folder of an account that has not been split yet; the folder for each part otherwise. Exactly one of `legacy`
			 * and (`drive` or `photos`) is set.
			 */
			legacy: ICloudDestination.nullable(),
			drive: ICloudTargetView.nullable(),
			photos: ICloudTargetView.nullable(),
			/** `legacy`, or a placeholder (this host, no folder) for an account with folders of its own; only for pages that know no better. */
			destination: z.strictObject({
				share: MountName.nullable(),
				folder: z.string().max(400),
			}),
			/**
			 * A scheduled run is announced by a push message one minute before it signs in (and before each try again): Apple asks
			 * the owner to confirm every sign-in, and the message says that request is neo's. On unless the owner turns it off; a run
			 * the owner starts is never announced. Not part of `backup_item.config` (see `ICloudLastRunView`).
			 */
			notifyBefore: z.boolean(),
			headsUp: ICloudHeadsUp,
			/** The archive folder on this host (for an account with folders of its own: the one for Photos, else the one for Drive). */
			path: z.string().max(600),
			/** The disk of that folder when it is on this host (not on a share). */
			disk: ICloudDisk.nullable(),
			/** False: the sealed password cannot be read (the key changed); enter it again, or disconnect. */
			secretsReadable: z.boolean(),
			/** The schedule is paused until the owner signs in again. */
			signIn: z.strictObject({ code: ICloudErrorCode, at: EpochMs }).nullable(),
			lastTest: ICloudTestResult.nullable(),
			lastRun: ICloudLastRunView.nullable(),
		})
		.nullable(),
	active: ICloudActive.nullable(),
});
export type ICloudView = z.infer<typeof ICloudView>;

// ---- procedure inputs ----

const ImmichWithKey = ICloudImmich.extend({ key: z.string().max(512) });

/**
 * Where the archive goes: a folder for Drive and one for Photos (as far as they are chosen), or the one `destination` of an account
 * that keeps everything in one folder (what the page offers until it knows folders of their own).
 */
const ChosenFolders = {
	destination: ICloudDestination.optional(),
	drive: ICloudTarget.nullable().optional(),
	photos: ICloudTarget.nullable().optional(),
};

export const ICloudConnectInput = z
	.strictObject({
		email: Email,
		password: z.string().min(1).max(1024),
		...ChosenFolders,
		content: ICloudContent,
		immich: ImmichWithKey.nullable(),
		/** Absent: on. */
		notifyBefore: z.boolean().optional(),
	})
	.superRefine(checkTargets)
	.refine(immichNeedsPhotos, IMMICH_MESSAGE)
	.refine((v) => v.immich === null || v.immich.key !== "", {
		message: "Enter the Immich API key.",
	});
export type ICloudConnectInput = z.input<typeof ICloudConnectInput>;

/** The Apple ID itself changes only by disconnecting. */
export const ICloudUpdateInput = z
	.strictObject({
		...ChosenFolders,
		content: ICloudContent,
		/** An empty key keeps the stored one, for the same container. */
		immich: ImmichWithKey.nullable(),
		/** Absent: as it was. */
		notifyBefore: z.boolean().optional(),
	})
	.superRefine(checkTargets)
	.refine(immichNeedsPhotos, IMMICH_MESSAGE);
export type ICloudUpdateInput = z.input<typeof ICloudUpdateInput>;

export const ICloudPasswordInput = z.strictObject({
	password: z.string().min(1).max(1024),
});

export const ICloudCodeInput = z.strictObject({
	jobId: z.string().max(100),
	code: z.string().regex(/^[0-9]{6}$/),
});

/** `folder` empty: the root of the share or of `/srv/icloud`. */
export const ICloudFoldersInput = z.strictObject({
	share: MountName.nullable(),
	folder: z.union([z.literal(""), ICloudFolder]),
});

export const ICloudFolderList = z.strictObject({
	/** The folder on this host that was listed. */
	path: z.string().max(600),
	folders: z.array(z.string().max(255)).max(1000),
	/** The disk of `/srv/icloud`; null for a share. */
	disk: ICloudDisk.nullable(),
});
export type ICloudFolderList = z.infer<typeof ICloudFolderList>;

export const ICloudImmichTarget = z.strictObject({
	container: z.string().max(128),
	image: z.string().max(300),
	/** Where Immich would see the archive's `Photos`; null: the container has no volume for it yet. */
	importPath: z.string().max(600).nullable(),
	/** What to add to the compose file when `importPath` is null. */
	volumeLine: z.string().max(700),
});
export type ICloudImmichTarget = z.infer<typeof ICloudImmichTarget>;

/** Where the archive's Photos are: the folder for Photos, or the legacy folder (Immich then sees its `Photos` folder). */
export const ICloudImmichTargetsInput = z
	.strictObject({
		destination: ICloudDestination.optional(),
		photos: ICloudTarget.optional(),
	})
	.refine((v) => (v.destination === undefined) !== (v.photos === undefined), {
		message: "Give the folder for Photos, or the one folder of the archive.",
	});

/** The folders offered to a new connection. */
export const ICloudSuggestions = z.strictObject({
	drive: ICloudTarget,
	photos: ICloudTarget,
});
export type ICloudSuggestions = z.infer<typeof ICloudSuggestions>;
