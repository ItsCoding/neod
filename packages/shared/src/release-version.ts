// The pure version logic of neod releases (spec 3.6, 3.7): channels and their version forms, semver 2.0 precedence, the
// nightly and local version, and the rules for what may be installed over what. No imports and erasable TypeScript only, so
// scripts (scripts/release-tools.mts, run by the release workflows under Node's type stripping) use the same code as the helper
// and the web app. neo-update.ts re-exports all of it; the zod schemas that name the channels live there.

export type ReleaseChannelName = "release" | "beta" | "nightly" | "local";
export type UpdateChannelName = "release" | "beta" | "nightly";

// ---- versions and channels (semver 2.0 without build metadata) ----

const NUM = "(?:0|[1-9][0-9]*)";
const CORE = `${NUM}\\.${NUM}\\.${NUM}`;
const SHORT_SHA = "g[0-9a-f]{7,40}";
const VERSION_FORMS: readonly [ReleaseChannelName, RegExp][] = [
	["release", new RegExp(`^${CORE}$`)],
	["beta", new RegExp(`^${CORE}-(?:alpha|beta|rc)\\.${NUM}$`)],
	["nightly", new RegExp(`^${CORE}-nightly\\.[1-9][0-9]{11}\\.${SHORT_SHA}$`)],
	["local", new RegExp(`^${CORE}-local\\.[1-9][0-9]{13}\\.${SHORT_SHA}$`)],
];
export const MAX_VERSION_CHARS = 80;
/** What the installer accepts for `VERSION` (stage 10): `<package version>-<short sha>`, maybe `-dirty`. */
export const RELEASE_VERSION_SHAPE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$/;
export const PLAIN_VERSION = new RegExp(`^${CORE}$`);

/** The channel a version belongs to by its form, or null when it has none of the four forms. */
export function channelOf(version: string): ReleaseChannelName | null {
	if (version.length > MAX_VERSION_CHARS) return null;
	for (const [channel, form] of VERSION_FORMS) {
		if (form.test(version)) return channel;
	}
	return null;
}

/** What a host on `host` installs from the feed: its own channel and every more stable one; never `local`. */
export function channelTakes(
	host: UpdateChannelName,
	build: ReleaseChannelName,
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

// ---- asset names and the trusted comment ----

export const tarballName = (version: string, arch: string): string =>
	`neo-${version}-linux-${arch}.tar.gz`;
export const manifestName = (version: string, arch: string): string =>
	`neo-${version}-linux-${arch}.manifest.json`;
export const signatureName = (version: string, arch: string): string =>
	`${manifestName(version, arch)}.minisig2`;

/** The trusted comment of a signature: exactly this text, compared byte for byte with the manifest's own fields. */
export function releaseComment(m: {
	channel: ReleaseChannelName;
	version: string;
	arch: "amd64" | "arm64";
	file: string;
}): string {
	return `neo-release format=1 channel=${m.channel} version=${m.version} arch=${m.arch} file=${m.file}`;
}
