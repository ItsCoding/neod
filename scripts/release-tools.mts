// Small decisions of the release workflows, kept out of YAML so they are tested (tests/unit-scripts/release-tools.test.ts).
// Runs under Node's type stripping and imports only the pure version logic of the shared package, never a dependency.
//
//   node scripts/release-tools.mts tag-check --tag <tag> --package-json <file> --releases <file>
//       The tag must be v<release or beta version>, agree with package.json and be greater than every published release and
//       beta. Prints `version=<v>` and `channel=<c>` (ready for $GITHUB_OUTPUT), or fails with one sentence.
//   node scripts/release-tools.mts newest-release --package-json <file> --releases <file>
//       The newest published release (not a pre-release) as X.Y.Z; the package.json version while there is none.
//   node scripts/release-tools.mts newest-nightly --releases <file>
//       The version of the newest published nightly, or nothing.
//   node scripts/release-tools.mts nightly-version --base <X.Y.Z> --sha <commit> [--at <ISO time>]
//       The version of a nightly made now (or at --at) from commit <sha>, one patch above the base.
//   node scripts/release-tools.mts nightly-cleanup --keep <N> --releases <file>
//       The tags of the nightlies older than the newest N. Only pre-releases whose tag is exactly v<nightly version> count, so a
//       release or a beta is never listed.
//   node scripts/release-tools.mts comment --manifest <file>
//       The trusted comment to sign for a manifest (channel, version, arch, file; the same text the verifiers compare with).
//   node scripts/release-tools.mts field --manifest <file> --field <channel|version|arch|file|sha256|size|notes>
//       One field of a manifest, as text.
//
// <releases file> is the output of `gh release list --json tagName,isDraft,isPrerelease`.
import { readFileSync } from "node:fs";
import {
	channelOf,
	compareRelease,
	nightlyVersion,
	releaseComment,
	tarballName,
} from "../packages/shared/src/release-version.ts";

interface ReleaseEntry {
	tag: string;
	version: string;
	channel: "release" | "beta" | "nightly" | "local";
	isDraft: boolean;
	isPrerelease: boolean;
}

function fail(message: string): never {
	console.error(`release-tools: ${message}`);
	process.exit(1);
}

function options(argv: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < argv.length; i += 2) {
		const name = argv[i] ?? "";
		const value = argv[i + 1];
		if (!name.startsWith("--") || value === undefined)
			fail(`bad arguments near ${name}`);
		out[name.slice(2)] = value;
	}
	return out;
}

function need(opts: Record<string, string>, name: string): string {
	const value = opts[name];
	if (value === undefined) fail(`--${name} is required`);
	return value;
}

function packageVersion(file: string): string {
	try {
		const version = JSON.parse(readFileSync(file, "utf8")).version;
		if (typeof version !== "string") throw new Error("no version");
		return version;
	} catch {
		return fail("cannot read the version of package.json");
	}
}

/** The releases whose tag is `v<version>` with a version of one of the four forms; anything else is ignored. */
function readReleases(file: string): ReleaseEntry[] {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return fail("cannot read the list of releases");
	}
	if (!Array.isArray(raw)) return fail("the list of releases is not a list");
	const out: ReleaseEntry[] = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null) continue;
		const tag: unknown = (item as Record<string, unknown>).tagName;
		if (typeof tag !== "string" || !tag.startsWith("v")) continue;
		const version = tag.slice(1);
		const channel = channelOf(version);
		if (channel === null) continue;
		out.push({
			tag,
			version,
			channel,
			isDraft: (item as Record<string, unknown>).isDraft === true,
			isPrerelease: (item as Record<string, unknown>).isPrerelease === true,
		});
	}
	return out;
}

const newestFirst = (a: ReleaseEntry, b: ReleaseEntry): number =>
	compareRelease(b.version, a.version);

const [command, ...rest] = process.argv.slice(2);
const opts = options(rest);

switch (command) {
	case "tag-check": {
		const tag = need(opts, "tag");
		const pkg = packageVersion(need(opts, "package-json"));
		const version = tag.startsWith("v") ? tag.slice(1) : "";
		const channel = channelOf(version);
		if (channel !== "release" && channel !== "beta") {
			fail("the tag is not v<X.Y.Z> or v<X.Y.Z>-(alpha|beta|rc).N");
		}
		const core = version.split("-")[0];
		if (channel === "release" ? version !== pkg : core !== pkg) {
			fail("the tag does not agree with the version of package.json");
		}
		for (const other of readReleases(need(opts, "releases"))) {
			if (other.isDraft) continue;
			if (other.channel !== "release" && other.channel !== "beta") continue;
			if (compareRelease(version, other.version) <= 0) {
				fail(
					"the version is not greater than every published release and beta",
				);
			}
		}
		console.log(`version=${version}`);
		console.log(`channel=${channel}`);
		break;
	}
	case "newest-release": {
		const pkg = packageVersion(need(opts, "package-json"));
		const releases = readReleases(need(opts, "releases"))
			.filter((r) => !r.isDraft && !r.isPrerelease && r.channel === "release")
			.sort(newestFirst);
		console.log(releases[0]?.version ?? pkg);
		break;
	}
	case "newest-nightly": {
		const nightlies = readReleases(need(opts, "releases"))
			.filter((r) => !r.isDraft && r.isPrerelease && r.channel === "nightly")
			.sort(newestFirst);
		if (nightlies[0]) console.log(nightlies[0].version);
		break;
	}
	case "nightly-version": {
		const at = opts.at === undefined ? new Date() : new Date(opts.at);
		try {
			console.log(nightlyVersion(need(opts, "base"), at, need(opts, "sha")));
		} catch {
			fail("cannot make a nightly version from that base, time and commit");
		}
		break;
	}
	case "nightly-cleanup": {
		const keepText = need(opts, "keep");
		const keep = Number(keepText);
		if (!/^[0-9]+$/.test(keepText) || keep < 1)
			fail("--keep must be a whole number of at least 1");
		const nightlies = readReleases(need(opts, "releases"))
			.filter((r) => !r.isDraft && r.isPrerelease && r.channel === "nightly")
			.sort(newestFirst);
		for (const old of nightlies.slice(keep)) console.log(old.tag);
		break;
	}
	case "comment":
	case "field": {
		let m: Record<string, unknown>;
		try {
			m = JSON.parse(readFileSync(need(opts, "manifest"), "utf8"));
		} catch {
			fail("cannot read the manifest");
		}
		const { channel, version, arch, file } = m;
		if (
			typeof version !== "string" ||
			typeof channel !== "string" ||
			channelOf(version) !== channel ||
			(arch !== "amd64" && arch !== "arm64") ||
			file !== tarballName(version, arch)
		) {
			fail(
				"the manifest does not name a channel, version, arch and file that agree",
			);
		}
		if (command === "comment") {
			console.log(
				releaseComment({ channel: channel as "release", version, arch, file }),
			);
			break;
		}
		const name = need(opts, "field");
		if (
			![
				"channel",
				"version",
				"arch",
				"file",
				"sha256",
				"size",
				"notes",
			].includes(name)
		) {
			fail("unknown manifest field");
		}
		const value = m[name];
		if (typeof value !== "string" && typeof value !== "number")
			fail("the manifest field is missing");
		process.stdout.write(`${value}${name === "notes" ? "" : "\n"}`);
		break;
	}
	default:
		fail("unknown command");
}
