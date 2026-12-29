import { z } from "zod";
import {
	channelOf,
	MAX_VERSION_CHARS,
	PLAIN_VERSION,
	RELEASE_VERSION_SHAPE,
	releaseComment,
	tarballName,
} from "./release-version.js";
import { Sha256Hex } from "./stacks.js";
import { EpochMs } from "./terminal.js";

/**
 * neo's self-update (spec 3.7): a signed build (a tarball, its manifest and the manifest's minisign 2 signature) comes from the
 * release feed on GitHub or from a manual upload; neo checks it as a convenience, a root helper checks it again with the keys
 * root owns and stages it, and the release's own `install.sh` runs as a transient systemd unit. There is no unsigned path.
 * Everything below is wire shape and bounds; the code that enforces them is in `apps/server/src/updates` and
 * `apps/server/src/helper/neo-update.ts`.
 */

/** Wire constants of the chunked upload (`PUT /upload/neo-update/<uploadId>`) and the bounds of a release. */
export const NEO_UPDATE = {
	PATH: "/upload/neo-update/",
	OFFSET_HEADER: "x-neo-offset",
	CHUNK_BYTES: 8_388_608,
	/** A release tarball is about 250 MB (bundled Node, Caddy, cloudflared, node_modules). */
	MAX_BYTES: 1_073_741_824,
	/** The real release has about 11 000 entries. */
	MAX_ENTRIES: 60_000,
	MAX_UNPACKED_BYTES: 3 * 1_073_741_824,
	MAX_NAME_BYTES: 4096,
	MAX_DEPTH: 40,
	/** The newest copies of the database that are kept (`pre-update-<version>.db`). */
	KEEP_DB_COPIES: 3,
	/** A run that shows no result for this long is called failed. */
	RUN_TIMEOUT_MS: 20 * 60_000,
} as const;

/** The same shape the installer accepts for `VERSION` (stage 10): `<package version>-<short sha>`, maybe `-dirty`. */
export const ReleaseVersion = z.string().regex(RELEASE_VERSION_SHAPE);
export type ReleaseVersion = z.infer<typeof ReleaseVersion>;

export const ReleaseArch = z.enum(["amd64", "arm64"]);
export type ReleaseArch = z.infer<typeof ReleaseArch>;

/** What a build is: `local` is signed on the owner's machine and installed only by a manual upload, never from the feed. */
export const ReleaseChannel = z.enum(["release", "beta", "nightly", "local"]);
export type ReleaseChannel = z.infer<typeof ReleaseChannel>;
/** What a host may choose in Settings > Updates. */
export const UpdateChannel = z.enum(["release", "beta", "nightly"]);
export type UpdateChannel = z.infer<typeof UpdateChannel>;
/** A minisign key id as it is shown: the eight bytes reversed, 16 upper-case hex characters. */
export const KeyId = z.string().regex(/^[0-9A-F]{16}$/);

/** `process.arch` as the release names it. */
export const releaseArchOf = (nodeArch: string): ReleaseArch | null =>
	nodeArch === "x64" ? "amd64" : nodeArch === "arm64" ? "arm64" : null;

// ---- what a scan of a release tells (server preview and helper stage use the same shape) ----

export const ReleaseScan = z.object({
	version: ReleaseVersion,
	arch: ReleaseArch,
	/** Entries of `app/drizzle/meta/_journal.json`. */
	migrations: z.number().int().nonnegative(),
	entries: z.number().int().nonnegative(),
	unpackedBytes: z.number().int().nonnegative(),
});
export type ReleaseScan = z.infer<typeof ReleaseScan>;

/** What the owner is shown before applying. */
export const NeoUpdateSummary = ReleaseScan.extend({
	fileName: z.string().max(200),
	sizeBytes: z.number().int().nonnegative(),
	sha256: Sha256Hex,
	runningVersion: z.string().max(80),
	runningMigrations: z.number().int().nonnegative(),
	// From the signed manifest the root check will look at again: what kind of build it is and who signed it.
	channel: ReleaseChannel,
	keyId: KeyId,
	security: z.boolean(),
	published: z.string().max(40),
	notes: z.string().max(16_384),
	/** A build the feed found (`feed`: its download is kept for "Try again") or one the owner uploaded. */
	source: z.enum(["upload", "feed"]),
});
export type NeoUpdateSummary = z.infer<typeof NeoUpdateSummary>;

// ---- upload ----

const UploadId = z.string().regex(/^[a-f0-9]{32}$/);

export const NeoUploadBeginInput = z.object({
	fileName: z
		.string()
		.min(1)
		.max(200)
		.regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, "Not a plain file name"),
	sizeBytes: z.number().int().min(1).max(NEO_UPDATE.MAX_BYTES),
});
export type NeoUploadBeginInput = z.infer<typeof NeoUploadBeginInput>;
export const NeoUploadBeginResult = z.object({
	uploadId: UploadId,
	chunkBytes: z.number().int().positive(),
});
export type NeoUploadBeginResult = z.infer<typeof NeoUploadBeginResult>;
export const NeoUploadIdInput = z.object({ uploadId: UploadId });
export const NeoUploadStatus = z.object({
	receivedBytes: z.number().int().nonnegative(),
	sizeBytes: z.number().int().nonnegative(),
});
export type NeoUploadStatus = z.infer<typeof NeoUploadStatus>;

// ---- state, history ----

export const NeoRunKind = z.enum(["update", "rollback"]);
export type NeoRunKind = z.infer<typeof NeoRunKind>;
export const NeoRunState = z.enum([
	"preparing",
	"running",
	"succeeded",
	"failed",
	/** The update did not pass its health check and the old release came back by itself (signed releases). */
	"rolled-back",
]);
export type NeoRunState = z.infer<typeof NeoRunState>;

export const NeoUpdateRun = z.object({
	id: z.string().regex(/^[a-f0-9]{16}$/),
	kind: NeoRunKind,
	fromVersion: z.string().max(80),
	toVersion: z.string().max(80),
	state: NeoRunState,
	/** Name of the database copy made before the run (`pre-update-<version>.db`), null when none was made. */
	dbCopy: z.string().max(120).nullable(),
	fromMigrations: z.number().int().nonnegative(),
	toMigrations: z.number().int().nonnegative(),
	message: z.string().max(500).nullable(),
	startedAt: EpochMs,
	finishedAt: EpochMs.nullable(),
	/** Where the build came from: the update feed or a manual upload (a rollback installs nothing new: `upload`). */
	source: z.enum(["upload", "feed"]),
	/** Null for a rollback, which installs nothing new. */
	channel: ReleaseChannel.nullable(),
	/** The key id the root check accepted, null for a rollback. */
	signedBy: KeyId.nullable(),
	/** Why a run ended as `failed` or `rolled-back`. */
	reason: z.string().max(300).nullable(),
});
export type NeoUpdateRun = z.infer<typeof NeoUpdateRun>;

export const NeoReleaseInfo = z.object({
	version: z.string().max(80),
	active: z.boolean(),
	migrations: z.number().int().nonnegative().nullable(),
	/** Epoch ms of the directory (when it was last activated). */
	activatedAt: EpochMs,
});
export type NeoReleaseInfo = z.infer<typeof NeoReleaseInfo>;

export const NeoApplyInput = z.object({
	/** The owner types the version that will be installed. */
	confirm: z.string().min(1).max(80),
});
export const NeoRollbackInput = z.object({
	/** The owner types the version that will be restored. */
	confirm: z.string().min(1).max(80),
	restoreDatabase: z.boolean(),
});
export const NeoRunLogInput = z.object({
	id: z.string().regex(/^[a-f0-9]{16}$/),
});
export const NeoRunLog = z.object({
	lines: z.array(z.string().max(2000)).max(2000),
	truncated: z.boolean(),
});
export type NeoRunLog = z.infer<typeof NeoRunLog>;

// ---- helper operations ----

/** `neo.update.apply` takes nothing: the staged release is at one fixed place. */
export const NeoUpdateApplyArgs = z.strictObject({});
export const NeoUpdateRunResult = z.object({
	runId: z.string().regex(/^[a-f0-9]{16}$/),
});
export const NeoUpdateRollbackArgs = z.strictObject({
	release: ReleaseVersion,
	restoreDatabase: z.boolean(),
});

/** The file `run.sh` and `rollback.sh` keep up to date; root writes it, neo reads it. */
export const NeoRunStatusFile = z.object({
	runId: z.string().regex(/^[a-f0-9]{16}$/),
	kind: NeoRunKind,
	state: z.enum(["starting", "running", "succeeded", "failed", "rolled-back"]),
	exitCode: z.number().int().nullable(),
	/** Version of the release being installed (update) or restored (rollback). */
	version: z.string().max(80),
	message: z.string().max(300).nullable(),
	at: z.number().int().nonnegative(),
	// Signed releases: what `apply` hands to `run.sh` and what the run ended with. Old files lack all of these.
	from: z.string().max(80).optional(),
	fromMigrations: z.number().int().nonnegative().optional(),
	toMigrations: z.number().int().nonnegative().optional(),
	channel: ReleaseChannel.optional(),
	keyId: KeyId.optional(),
	reason: z.string().max(300).optional(),
	/** A rollback: whether it puts the database copy back (a boot-time rerun does the same). */
	restoreDatabase: z.boolean().optional(),
});
export type NeoRunStatusFile = z.infer<typeof NeoRunStatusFile>;

/** The one fixed place of everything the update touches on the host. */
export const NEO_UPDATE_PATHS = {
	/** neo-owned: the upload and the finished tarball (`pending.tar.gz`). */
	uploads: "/var/lib/neo/updates",
	pending: "/var/lib/neo/updates/pending.tar.gz",
	/** neo-owned copies of the database. */
	backups: "/var/lib/neo/backups",
	/** root-owned: the staged release, the status file and the installer log. */
	root: "/var/lib/neo-update",
	staged: "/var/lib/neo-update/staged",
	status: "/var/lib/neo-update/status.json",
	log: "/var/lib/neo-update/install.log",
	releases: "/opt/neo/releases",
	scripts: "/usr/local/lib/neo/update",
	unit: "neo-update",
	// Signed releases. Keys come with a release (stage 78); `hostKeys` exists only on the dev target.
	keys: "/usr/local/lib/neo/update/keys",
	hostKeys: "/etc/neo/update-keys.d",
	highest: "/var/lib/neo-update/highest.json",
	stagedInfo: "/var/lib/neo-update/staged.json",
	/** root-owned: the root copy of the tarball with the manifest and signature `stage` verified, until a run moves them to `kept/`. */
	stagedFiles: "/var/lib/neo-update/staged-files",
	/** root-owned, 0755: `kept/<version>/` holds the three signed files of the newest 2 installed builds. */
	kept: "/var/lib/neo-update/kept",
	/** neo-owned, next to `pending.tar.gz`: the signed manifest and its signature of the finished download. */
	pendingManifest: "/var/lib/neo/updates/pending.manifest.json",
	pendingSignature: "/var/lib/neo/updates/pending.manifest.json.minisig2",
} as const;

/** `pre-update-<version>.db`. */
export const dbCopyName = (version: string): string =>
	`pre-update-${version}.db`;

// ---------------------------------------------------------------------------------------------------------------------
// Signed releases (spec 3.6, 3.7): the manifest, the feed state and what the update carries.
// uses; the "V2" names are the signed ones. The self-update milestone switches the consumers, drops the old shapes and
// drops the suffix.
// ---------------------------------------------------------------------------------------------------------------------

/** Wire bounds of the signed release files and of the feed. */
export const NEO_RELEASE = {
	MANIFEST_MAX_BYTES: 65_536,
	/** A real SLH-DSA signature file is about 10.6 kB. */
	SIGNATURE_MAX_BYTES: 16_384,
	/** A public key file. */
	KEY_MAX_BYTES: 1_024,
	NOTES_MAX_BYTES: 16_384,
	/** The trusted comment. */
	COMMENT_MAX_BYTES: 192,
	/** The GitHub releases list. */
	FEED_LIST_MAX_BYTES: 1_048_576,
	/** The releases an update skips whose notes are shown (`candidate.skipped`): how many, and how many of them nightlies. */
	SKIPPED_MAX_VERSIONS: 20,
	SKIPPED_MAX_NIGHTLIES: 3,
	/** The notes of one skipped release, and of all of them together. */
	SKIPPED_NOTE_MAX_BYTES: 8_192,
	SKIPPED_NOTES_MAX_BYTES: 49_152,
} as const;

export {
	type CandidateVerdict,
	candidateVerdict,
	channelOf,
	channelTakes,
	compareRelease,
	highestAfter,
	localVersion,
	manifestName,
	nightlyVersion,
	releaseComment,
	signatureName,
	tarballName,
} from "./release-version.js";

// ---- the trusted comment and the manifest ----

const ReleaseTime = z
	.string()
	.regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/)
	.refine((value) => !Number.isNaN(Date.parse(value)), "Not a time");

const utf8Length = (value: string): number =>
	new TextEncoder().encode(value).length;

/** The signed manifest, one per tarball: `neo-<version>-linux-<arch>.manifest.json`. */
export const NeoReleaseManifest = z
	.strictObject({
		format: z.literal("neo-release"),
		v: z.literal(1),
		channel: ReleaseChannel,
		version: z.string().max(MAX_VERSION_CHARS),
		arch: ReleaseArch,
		file: z.string().max(200),
		sha256: Sha256Hex,
		size: z.number().int().positive().max(NEO_UPDATE.MAX_BYTES),
		unpackedBytes: z
			.number()
			.int()
			.positive()
			.max(NEO_UPDATE.MAX_UNPACKED_BYTES),
		published: ReleaseTime,
		commit: z.string().regex(/^[a-f0-9]{40}$/),
		security: z.boolean(),
		/** The lowest version that may update straight to this one; a plain `X.Y.Z`. */
		minFrom: z.string().regex(PLAIN_VERSION),
		/** Entries of the release's migration journal. */
		migrations: z.number().int().nonnegative(),
		notes: z
			.string()
			.refine((value) => utf8Length(value) <= NEO_RELEASE.NOTES_MAX_BYTES, {
				message: "Notes are too long",
			}),
	})
	.superRefine((m, ctx) => {
		if (channelOf(m.version) !== m.channel) {
			ctx.addIssue({
				code: "custom",
				path: ["version"],
				message: "The version does not have the form of the channel",
			});
		}
		if (m.file !== tarballName(m.version, m.arch)) {
			ctx.addIssue({
				code: "custom",
				path: ["file"],
				message: "The file name does not match version and arch",
			});
		}
		if (utf8Length(releaseComment(m)) > NEO_RELEASE.COMMENT_MAX_BYTES) {
			ctx.addIssue({
				code: "custom",
				path: ["version"],
				message: "The trusted comment would be too long",
			});
		}
	});
export type NeoReleaseManifest = z.infer<typeof NeoReleaseManifest>;

// ---- feed state ----

export const NeoUpdateBlocked = z.enum([
	"two-steps",
	"unknown-key",
	"signature-invalid",
	"min-from",
	"migrations",
	"no-key",
]);
export type NeoUpdateBlocked = z.infer<typeof NeoUpdateBlocked>;

/**
 * One release between the running version and the offered one. `published`, `security` and `notes` come only from a manifest
 * that passed the same checks as the offer's: `checked` (all of the notes), `cut` (too long, the start of them), `left-out`
 * (no room left in the whole list), `unchecked` (no manifest that could be proven) or `loading` (not looked at yet).
 */
export const NeoSkippedRelease = z.object({
	version: z.string().max(MAX_VERSION_CHARS),
	channel: ReleaseChannel,
	published: ReleaseTime.optional(),
	security: z.boolean(),
	state: z.enum(["checked", "cut", "left-out", "unchecked", "loading"]),
	notes: z.string().max(NEO_RELEASE.SKIPPED_NOTE_MAX_BYTES),
});
export type NeoSkippedRelease = z.infer<typeof NeoSkippedRelease>;

export const NeoSkippedReleases = z.object({
	/** Newest first. */
	releases: z.array(NeoSkippedRelease).max(NEO_RELEASE.SKIPPED_MAX_VERSIONS),
	/** Skipped releases that are not listed: over the limit, and nightly builds beyond the newest few. */
	more: z.number().int().nonnegative(),
	moreNightly: z.number().int().nonnegative(),
	/** GitHub's list did not reach back to the running version: there may be older ones. */
	older: z.boolean(),
});
export type NeoSkippedReleases = z.infer<typeof NeoSkippedReleases>;

/** The result of the last look at the feed (setting `neoUpdate.check`). */
export const NeoUpdateCheck = z.object({
	checkedAt: EpochMs,
	ok: z.boolean(),
	error: z.string().max(300).optional(),
	channel: UpdateChannel,
	/** The newest build that exists at all among the channels this host takes. */
	latestSeen: z
		.object({
			version: z.string().max(MAX_VERSION_CHARS),
			channel: ReleaseChannel,
			published: ReleaseTime,
		})
		.optional(),
	/** The newest build that passed the signature and the rules. */
	candidate: z
		.object({
			version: z.string().max(MAX_VERSION_CHARS),
			channel: ReleaseChannel,
			published: ReleaseTime,
			security: z.boolean(),
			notes: z.string().max(NEO_RELEASE.NOTES_MAX_BYTES),
			size: z.number().int().positive(),
			keyId: KeyId,
			manifest: z.string().max(NEO_RELEASE.MANIFEST_MAX_BYTES),
			signature: z.string().max(NEO_RELEASE.SIGNATURE_MAX_BYTES),
			/** Absent when the update skips no release. */
			skipped: NeoSkippedReleases.optional(),
		})
		.optional(),
	blocked: NeoUpdateBlocked.optional(),
	/** The chosen channel's newest is older than the running version: neod stays where it is. */
	behind: z
		.object({
			channel: UpdateChannel,
			newest: z.string().max(MAX_VERSION_CHARS),
		})
		.optional(),
});
export type NeoUpdateCheck = z.infer<typeof NeoUpdateCheck>;

export const NeoUpdateKeyInfo = z.object({
	id: KeyId,
	name: z.string().max(80),
	scope: z.enum(["any", "nightly"]),
	where: z.enum(["shipped", "host"]),
});
export type NeoUpdateKeyInfo = z.infer<typeof NeoUpdateKeyInfo>;

export const NeoUpdateFeed = z.object({
	channel: UpdateChannel,
	autoCheck: z.boolean(),
	check: NeoUpdateCheck.nullable(),
	keys: z.array(NeoUpdateKeyInfo).max(32),
});
export type NeoUpdateFeed = z.infer<typeof NeoUpdateFeed>;

export const NeoUpdateState = z.object({
	runningVersion: z.string().max(80),
	runningMigrations: z.number().int().nonnegative(),
	/** Releases kept on disk, newest first. */
	releases: z.array(NeoReleaseInfo).max(20),
	/** The release a rollback would switch to, and whether it needs the database copy. Null: no rollback possible. */
	rollback: z
		.object({
			version: z.string().max(80),
			migrations: z.number().int().nonnegative(),
			/** The older release has fewer migrations than the running one: only with the database copy. */
			needsDatabaseCopy: z.boolean(),
			dbCopy: z.string().max(120).nullable(),
			/** Why neod does not go back to it now: things on data disks its database would not know. Absent when it may. */
			refused: z.string().max(4000).optional(),
		})
		.nullable(),
	/** After an update that was undone: what the owner is not to do until neod is up to date again. Absent when there is nothing. */
	careful: z.string().max(500).optional(),
	/** A finished download or upload that waits for the owner's go. */
	pending: NeoUpdateSummary.nullable(),
	/** An upload in progress. */
	upload: z
		.object({
			uploadId: UploadId,
			fileName: z.string().max(200),
			receivedBytes: z.number().int().nonnegative(),
			sizeBytes: z.number().int().nonnegative(),
		})
		.nullable(),
	/** The run that has not ended, if any. */
	active: NeoUpdateRun.nullable(),
	last: NeoUpdateRun.nullable(),
	/** The installer can only run on a host with its helper; false on the mock host. */
	available: z.boolean(),
	/** The update feed: channel, automatic check, the last look and the keys this host trusts. */
	feed: NeoUpdateFeed,
});
export type NeoUpdateState = z.infer<typeof NeoUpdateState>;

// ---- inputs ----

/** The signed manifest and its signature, as text, with the finished upload of the tarball. Both are required: there is no unsigned upload. */
export const NeoUploadFinishInput = z.strictObject({
	uploadId: UploadId,
	manifest: z.string().min(1).max(NEO_RELEASE.MANIFEST_MAX_BYTES),
	signature: z.string().min(1).max(NEO_RELEASE.SIGNATURE_MAX_BYTES),
});
export type NeoUploadFinishInput = z.infer<typeof NeoUploadFinishInput>;

/** Update to a build the feed found; never `local` (those come by upload only). */
export const NeoUpdateInput = z.strictObject({
	version: z
		.string()
		.max(MAX_VERSION_CHARS)
		.refine((v) => {
			const channel = channelOf(v);
			return channel !== null && channel !== "local";
		}, "Not a version of the feed"),
});
export type NeoUpdateInput = z.infer<typeof NeoUpdateInput>;
export const NeoAutoCheckInput = z.strictObject({ autoCheck: z.boolean() });
export type NeoAutoCheckInput = z.infer<typeof NeoAutoCheckInput>;
export const NeoChannelInput = z.strictObject({ channel: UpdateChannel });
export type NeoChannelInput = z.infer<typeof NeoChannelInput>;

// ---- helper operations and root files ----

/** `neo.update.stage` takes nothing: the files have fixed names. The `{ sha256 }` shape of the unsigned update is refused. */
export const NeoUpdateStageArgs = z.strictObject({});
export const NeoUpdateStageResult = ReleaseScan.extend({
	channel: ReleaseChannel,
	keyId: KeyId,
});
export type NeoUpdateStageResult = z.infer<typeof NeoUpdateStageResult>;

/** `neo.update.kept` (read only, takes nothing): the signed builds of the releases this host installed (second box, spec 3.7). */
export const NeoUpdateKeptArgs = z.strictObject({});
const KeptFileName = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/);
export const NeoKeptBuild = z.object({
	version: z.string().max(MAX_VERSION_CHARS),
	/** File names inside `/var/lib/neo-update/kept/<version>/` (root 0755, files 0644), never paths. */
	files: z.object({
		tarball: KeptFileName,
		manifest: KeptFileName,
		signature: KeptFileName,
	}),
	sizes: z.object({
		tarball: z.number().int().nonnegative(),
		manifest: z.number().int().nonnegative(),
		signature: z.number().int().nonnegative(),
	}),
});
export type NeoKeptBuild = z.infer<typeof NeoKeptBuild>;
export const NeoUpdateKeptResult = z.array(NeoKeptBuild).max(8);
export type NeoUpdateKeptResult = z.infer<typeof NeoUpdateKeptResult>;

/** `/var/lib/neo-update/staged.json`, written by `stage` as root after the check. */
export const NeoStagedFile = z.object({
	channel: ReleaseChannel,
	version: z.string().max(MAX_VERSION_CHARS),
	keyId: KeyId,
	manifestSha256: Sha256Hex,
	sha256: Sha256Hex,
	/** The greater of `highest.json` and `version`, which `run.sh` copies into `highest.json` after a healthy run. */
	highestAfter: z.string().max(MAX_VERSION_CHARS),
	stagedAt: EpochMs,
});
export type NeoStagedFile = z.infer<typeof NeoStagedFile>;

/** `/var/lib/neo-update/highest.json`: the highest version ever installed through the helper. */
export const NeoHighestFile = z.object({
	version: z.string().max(MAX_VERSION_CHARS),
});
export type NeoHighestFile = z.infer<typeof NeoHighestFile>;
