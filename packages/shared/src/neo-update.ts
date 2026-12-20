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
	state: z.enum(["starting", "running", "succeeded", "failed"]),
	exitCode: z.number().int().nullable(),
	/** Version of the release being installed (update) or restored (rollback). */
	version: z.string().max(80),
	message: z.string().max(300).nullable(),
	at: z.number().int().nonnegative(),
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
} as const;

/** `pre-update-<version>.db`. */
export const dbCopyName = (version: string): string =>
	`pre-update-${version}.db`;
