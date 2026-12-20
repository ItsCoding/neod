import { z } from "zod";
import { Sha256Hex } from "./stacks.js";
import { EpochMs } from "./terminal.js";

/**
 * neo's self-update (spec 4.7, wave 2): the owner uploads a release tarball and its SHA-256, neo checks it, a root helper
 * stages it, and the release's own `install.sh` runs as a transient systemd unit. Everything below is wire shape and bounds;
 * the code that enforces them is in `apps/server/src/updates` and `apps/server/src/helper/neo-update.ts`.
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
	/** The SHA-256 text the owner pastes or uploads. */
	MAX_SUMS_BYTES: 16 * 1024,
	/** A run that shows no result for this long is called failed. */
	RUN_TIMEOUT_MS: 20 * 60_000,
} as const;

/** The same shape the installer accepts for `VERSION` (stage 10): `<package version>-<short sha>`, maybe `-dirty`. */
export const ReleaseVersion = z
	.string()
	.regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$/);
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

/**
 * The expected SHA-256 of the file `fileName` from what the owner gave: the text of a `SHA256SUMS` file (`<hash>  <name>`,
 * `<hash> *<name>`; the build writes one line for the tarball) or a bare hash. Null when there is no unambiguous answer: no
 * line for this file, two different hashes for it, or a text that is neither.
 */
export function parseSha256Sums(text: string, fileName: string): string | null {
	if (text.length > NEO_UPDATE.MAX_SUMS_BYTES) return null;
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l !== "");
	if (lines.length === 0) return null;
	if (lines.length === 1) {
		const bare = lines[0]?.toLowerCase() ?? "";
		if (/^[a-f0-9]{64}$/.test(bare)) return bare;
	}
	const found = new Set<string>();
	for (const line of lines) {
		const match = /^([A-Fa-f0-9]{64})[ \t]+\*?(.+)$/.exec(line);
		if (!match) continue;
		const name = (match[2] ?? "").trim().replace(/^\.\//, "");
		if (name === fileName) found.add((match[1] ?? "").toLowerCase());
	}
	if (found.size !== 1) return null;
	return [...found][0] ?? null;
}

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
export const NeoUploadFinishInput = z.object({
	uploadId: UploadId,
	/** The text of a SHA256SUMS file or the bare hash, as the owner pasted or uploaded it. */
	sums: z.string().max(NEO_UPDATE.MAX_SUMS_BYTES),
});
export type NeoUploadFinishInput = z.infer<typeof NeoUploadFinishInput>;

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
		})
		.nullable(),
	/** A finished upload that waits for the owner's go. */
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
});
export type NeoUpdateState = z.infer<typeof NeoUpdateState>;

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

export const NeoUpdateStageArgs = z.strictObject({ sha256: Sha256Hex });
export const NeoUpdateStageResult = ReleaseScan;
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
	/** neo-owned, next to `pending.tar.gz`: the signed manifest and its signature of the finished download. */
	pendingManifest: "/var/lib/neo/updates/pending.manifest.json",
	pendingSignature: "/var/lib/neo/updates/pending.manifest.json.minisig2",
} as const;

/** `pre-update-<version>.db`. */
export const dbCopyName = (version: string): string =>
	`pre-update-${version}.db`;

// ---------------------------------------------------------------------------------------------------------------------
// Signed releases (spec 3.6, 3.7). Everything below sits next to the unsigned shapes above, which the self-update still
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
} as const;

export const tarballName = (version: string, arch: string): string =>
	`neo-${version}-linux-${arch}.tar.gz`;
export const manifestName = (version: string, arch: string): string =>
	`neo-${version}-linux-${arch}.manifest.json`;
export const signatureName = (version: string, arch: string): string =>
	`${manifestName(version, arch)}.minisig2`;

// ---- versions and channels (semver 2.0 without build metadata) ----

const NUM = "(?:0|[1-9][0-9]*)";
const CORE = `${NUM}\\.${NUM}\\.${NUM}`;
const SHORT_SHA = "g[0-9a-f]{7,40}";
const VERSION_FORMS: readonly [ReleaseChannel, RegExp][] = [
	["release", new RegExp(`^${CORE}$`)],
	["beta", new RegExp(`^${CORE}-(?:alpha|beta|rc)\\.${NUM}$`)],
	["nightly", new RegExp(`^${CORE}-nightly\\.[1-9][0-9]{11}\\.${SHORT_SHA}$`)],
	["local", new RegExp(`^${CORE}-local\\.[1-9][0-9]{13}\\.${SHORT_SHA}$`)],
];
const MAX_VERSION_CHARS = 80;
const PLAIN_VERSION = new RegExp(`^${CORE}$`);

/** The channel a version belongs to by its form, or null when it has none of the four forms. */
export function channelOf(version: string): ReleaseChannel | null {
	if (version.length > MAX_VERSION_CHARS) return null;
	for (const [channel, form] of VERSION_FORMS) {
		if (form.test(version)) return channel;
	}
	return null;
}

/** What a host on `host` installs from the feed: its own channel and every more stable one; never `local`. */
export function channelTakes(
	host: UpdateChannel,
	build: ReleaseChannel,
): boolean {
	if (build === "local") return false;
	if (host === "nightly") return true;
	if (host === "beta") return build === "release" || build === "beta";
	return build === "release";
}

type Pre = string[] | null | "legacy";

const LEADING_CORE = new RegExp(`^(${NUM})\\.(${NUM})\\.(${NUM})(?=$|[-+])`);
/** What builds made before signed releases had after their X.Y.Z: `-<short sha>` and maybe `-dirty`. */
const LEGACY_REST = /^-[0-9a-f]{7,40}(?:-dirty)?$/;

function validIdentifier(id: string): boolean {
	if (/^[0-9]+$/.test(id)) return /^(?:0|[1-9][0-9]*)$/.test(id);
	return /^[0-9A-Za-z-]+$/.test(id);
}

function parseForCompare(version: string): {
	core: [string, string, string];
	pre: Pre;
} {
	if (version.length > 200) throw new Error("Not a release version");
	const m = LEADING_CORE.exec(version);
	if (!m) throw new Error("Not a release version");
	const core: [string, string, string] = [m[1] ?? "", m[2] ?? "", m[3] ?? ""];
	const rest = version.slice(m[0].length);
	if (rest === "") return { core, pre: null };
	// Builds from before signed releases, and anything else that is not valid semver, sort lowest among the
	// pre-releases of their X.Y.Z.
	if (!rest.startsWith("-") || LEGACY_REST.test(rest)) {
		return { core, pre: "legacy" };
	}
	const ids = rest.slice(1).split(".");
	return { core, pre: ids.every(validIdentifier) ? ids : "legacy" };
}

/** Compares two digit strings without turning them into numbers (no overflow). */
function compareDigits(a: string, b: string): -1 | 0 | 1 {
	if (a.length !== b.length) return a.length < b.length ? -1 : 1;
	return a < b ? -1 : a > b ? 1 : 0;
}

function compareIdentifier(a: string, b: string): -1 | 0 | 1 {
	const aNum = /^[0-9]+$/.test(a);
	const bNum = /^[0-9]+$/.test(b);
	if (aNum && bNum) return compareDigits(a, b);
	if (aNum) return -1;
	if (bNum) return 1;
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Semver 2.0 precedence, including pre-release identifiers. A version that has a leading `X.Y.Z` but is not valid semver
 * (builds from before signed releases: `0.0.0-abc1234-dirty`) counts as the lowest pre-release of its `X.Y.Z`.
 * Throws when there is no leading `X.Y.Z` at all.
 */
export function compareRelease(a: string, b: string): -1 | 0 | 1 {
	const pa = parseForCompare(a);
	const pb = parseForCompare(b);
	for (let i = 0; i < 3; i++) {
		const c = compareDigits(pa.core[i] ?? "", pb.core[i] ?? "");
		if (c !== 0) return c;
	}
	if (pa.pre === pb.pre) return 0;
	if (pa.pre === null) return 1;
	if (pb.pre === null) return -1;
	if (pa.pre === "legacy") return pb.pre === "legacy" ? 0 : -1;
	if (pb.pre === "legacy") return 1;
	const n = Math.min(pa.pre.length, pb.pre.length);
	for (let i = 0; i < n; i++) {
		const c = compareIdentifier(pa.pre[i] ?? "", pb.pre[i] ?? "");
		if (c !== 0) return c;
	}
	return pa.pre.length === pb.pre.length
		? 0
		: pa.pre.length < pb.pre.length
			? -1
			: 1;
}

function nextPatch(base: string): string {
	if (!PLAIN_VERSION.test(base)) throw new Error("Not a plain X.Y.Z version");
	const parts = base.split(".");
	return `${parts[0]}.${parts[1]}.${(BigInt(parts[2] ?? "0") + 1n).toString()}`;
}

function shortSha(sha: string): string {
	if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error("Not a commit hash");
	return sha.slice(0, 7);
}

/** `YYYYMMDDHHMM[SS]` of `at` in UTC. */
function utcStamp(at: Date, digits: 12 | 14): string {
	if (Number.isNaN(at.getTime())) throw new Error("Not a time");
	const iso = at.toISOString();
	if (!/^[0-9]{4}-/.test(iso)) throw new Error("Not a time");
	return iso.slice(0, 19).replace(/[-:T]/g, "").slice(0, digits);
}

/**
 * The version of the nightly build made at `at` from commit `sha`: one patch above the newest release, so it sorts above
 * that release and below the next one.
 */
export function nightlyVersion(
	newestRelease: string,
	at: Date,
	sha: string,
): string {
	const version = `${nextPatch(newestRelease)}-nightly.${utcStamp(at, 12)}.g${shortSha(sha)}`;
	if (channelOf(version) !== "nightly")
		throw new Error("Not a nightly version");
	return version;
}

/** The version of a build made on the owner's machine: one patch above the `package.json` version. */
export function localVersion(pkg: string, at: Date, sha: string): string {
	const version = `${nextPatch(pkg)}-local.${utcStamp(at, 14)}.g${shortSha(sha)}`;
	if (channelOf(version) !== "local") throw new Error("Not a local version");
	return version;
}

// ---- the trusted comment and the manifest ----

/** The trusted comment of a signature: exactly this text, compared byte for byte with the manifest's own fields. */
export function releaseComment(m: {
	channel: ReleaseChannel;
	version: string;
	arch: ReleaseArch;
	file: string;
}): string {
	return `neo-release format=1 channel=${m.channel} version=${m.version} arch=${m.arch} file=${m.file}`;
}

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

// ---- what may be installed over what ----

export type CandidateVerdict =
	"ok" | "lower" | "below-highest" | "min-from" | "migrations";

/**
 * The version and migration rules of spec 3.7, in one place for the feed, the upload and the helper (which counts the
 * running release's migrations itself). `highest` is the highest version ever installed through the helper, null when
 * none. Order: not above the running version, below the highest ever installed, running below `minFrom`, fewer migrations.
 * Installing the highest again after a rollback away from it is allowed: it is above the running version and not below
 * the highest.
 */
export function candidateVerdict(input: {
	running: string;
	runningMigrations: number;
	highest: string | null;
	candidate: string;
	minFrom: string;
	migrations: number;
}): CandidateVerdict {
	if (compareRelease(input.candidate, input.running) <= 0) return "lower";
	if (
		input.highest !== null &&
		compareRelease(input.candidate, input.highest) < 0
	) {
		return "below-highest";
	}
	// `0.0.0` is the default and means "no floor": builds from before signed releases (`0.0.0-<sha>`) sort below it.
	if (
		input.minFrom !== "0.0.0" &&
		compareRelease(input.running, input.minFrom) < 0
	) {
		return "min-from";
	}
	if (input.migrations < input.runningMigrations) return "migrations";
	return "ok";
}

/** The new `highest.json` version after `version` was installed: the greater of the two. */
export function highestAfter(highest: string | null, version: string): string {
	if (highest === null) return version;
	return compareRelease(version, highest) >= 0 ? version : highest;
}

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

export const NeoUpdateRunV2 = NeoUpdateRun.extend({
	source: z.enum(["upload", "feed"]),
	/** Null for a rollback, which installs nothing new. */
	channel: ReleaseChannel.nullable(),
	/** The key id the root check accepted, null for a rollback. */
	signedBy: KeyId.nullable(),
	/** Why a run ended as `failed` or `rolled-back`. */
	reason: z.string().max(300).nullable(),
});
export type NeoUpdateRunV2 = z.infer<typeof NeoUpdateRunV2>;

export const NeoUpdateStateV2 = NeoUpdateState.extend({
	active: NeoUpdateRunV2.nullable(),
	last: NeoUpdateRunV2.nullable(),
	feed: NeoUpdateFeed,
});
export type NeoUpdateStateV2 = z.infer<typeof NeoUpdateStateV2>;

// ---- inputs ----

/** The signed manifest and its signature, as text, with the finished upload of the tarball. */
export const NeoUploadFinishInputV2 = z.strictObject({
	uploadId: UploadId,
	manifest: z.string().min(1).max(NEO_RELEASE.MANIFEST_MAX_BYTES),
	signature: z.string().min(1).max(NEO_RELEASE.SIGNATURE_MAX_BYTES),
});
export type NeoUploadFinishInputV2 = z.infer<typeof NeoUploadFinishInputV2>;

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
export const NeoUpdateStageArgsV2 = z.strictObject({});
export const NeoUpdateStageResultV2 = ReleaseScan.extend({
	channel: ReleaseChannel,
	keyId: KeyId,
});
export type NeoUpdateStageResultV2 = z.infer<typeof NeoUpdateStageResultV2>;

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
