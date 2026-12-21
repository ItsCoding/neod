// Checks a signed release the way a host does (spec 3.6 `sign-release`, 3.7 "Verifier"), with the same code:
//
//   node scripts/verify-release.mts --keys <dir>[,<dir>] <manifest> <signature> [<tarball>]
//
// Each key folder <dir> is loaded like on a host: its *.pub files are keys for any channel, those in <dir>/nightly/ only for
// channel=nightly. The signature must verify, the key's scope must allow the manifest's channel, the trusted comment must equal
// the one built from the manifest's channel, version, arch and file, and, when a tarball is given, its size and SHA-256 must be
// those of the manifest. Exit 0 prints `verified <channel> <version> <arch> by <key id>`; exit 1 prints one fixed sentence; exit
// 2 is a wrong call. It imports the verifier of the server and the pure version logic of the shared package, nothing else,
// so it runs under Node's type stripping on a CI runner without `pnpm install`.
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	checkComment,
	checkScope,
	type KeySource,
	loadReleaseKeys,
	SignatureError,
	verifySigned,
} from "../apps/server/src/updates/signature.ts";
import {
	channelOf,
	MAX_VERSION_CHARS,
	PLAIN_VERSION,
	releaseComment,
	tarballName,
} from "../packages/shared/src/release-version.ts";

const MANIFEST_MAX_BYTES = 65_536;
/** The limits of NeoReleaseManifest; tests/unit-scripts/verify-release.test.ts holds them to the schema. */
const LIMITS = {
	maxBytes: 1_073_741_824,
	maxUnpackedBytes: 3 * 1_073_741_824,
	notesBytes: 16_384,
	commentBytes: 192,
};
const SIGNATURE_MAX_BYTES = 16_384;
const FIELDS = [
	"format",
	"v",
	"channel",
	"version",
	"arch",
	"file",
	"sha256",
	"size",
	"unpackedBytes",
	"published",
	"commit",
	"security",
	"minFrom",
	"migrations",
	"notes",
];

function fail(sentence: string, code = 1): never {
	console.error(`verify-release: ${sentence}`);
	process.exit(code);
}

const args = process.argv.slice(2);
if (args[0] !== "--keys" || args.length < 4 || args.length > 5) {
	fail(
		"usage: verify-release.mts --keys <dir>[,<dir>] <manifest> <signature> [<tarball>]",
		2,
	);
}
const keyDirs = (args[1] ?? "").split(",").filter((d) => d !== "");
const [manifestPath, signaturePath, tarballPath] = args.slice(2) as [
	string,
	string,
	string | undefined,
];

function readCapped(path: string, cap: number): Buffer {
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		return fail("a file cannot be read");
	}
	if (size > cap) fail("a file is larger than allowed");
	try {
		return readFileSync(path);
	} catch {
		return fail("a file cannot be read");
	}
}

const manifestBytes = readCapped(manifestPath, MANIFEST_MAX_BYTES);
const signatureBytes = readCapped(signaturePath, SIGNATURE_MAX_BYTES);

const sources: KeySource[] = keyDirs.flatMap((dir) => [
	{ dir, scope: "any" as const },
	{ dir: join(dir, "nightly"), scope: "nightly" as const },
]);
let keys: Awaited<ReturnType<typeof loadReleaseKeys>>;
try {
	keys = await loadReleaseKeys(sources, null);
} catch {
	fail("the key folders are not usable");
}
if (keys.length === 0) fail("no release key found");

let verified: ReturnType<typeof verifySigned>;
try {
	verified = verifySigned(manifestBytes, signatureBytes, keys);
} catch (error) {
	if (error instanceof SignatureError) fail(error.message);
	throw error;
}

// The manifest is parsed only after its signature held.
let manifest: Record<string, unknown>;
try {
	const parsed: unknown = JSON.parse(manifestBytes.toString("utf8"));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("not an object");
	}
	manifest = parsed as Record<string, unknown>;
} catch {
	fail("the manifest is not valid JSON");
}
const names = Object.keys(manifest).sort();
if (names.join() !== [...FIELDS].sort().join())
	fail("the manifest has other fields than expected");

const { channel, version, arch, file, sha256, size } = manifest;
if (
	manifest.format !== "neo-release" ||
	manifest.v !== 1 ||
	typeof version !== "string" ||
	typeof channel !== "string" ||
	channelOf(version) !== channel ||
	(arch !== "amd64" && arch !== "arm64") ||
	typeof file !== "string" ||
	file !== tarballName(version, arch) ||
	typeof sha256 !== "string" ||
	!/^[a-f0-9]{64}$/.test(sha256) ||
	typeof size !== "number" ||
	!Number.isInteger(size) ||
	size <= 0 ||
	size > LIMITS.maxBytes
) {
	fail("the manifest is not a valid release manifest");
}
// The rest of what the host's schema (NeoReleaseManifest in packages/shared) demands: a manifest the hosts would refuse must not
// be signed. This file cannot import that schema (it needs zod, and the publish job installs nothing); a test holds the limits
// and this check to the schema.
const {
	unpackedBytes,
	published,
	commit,
	security,
	minFrom,
	migrations,
	notes,
} = manifest;
if (
	typeof unpackedBytes !== "number" ||
	!Number.isInteger(unpackedBytes) ||
	unpackedBytes <= 0 ||
	unpackedBytes > LIMITS.maxUnpackedBytes ||
	typeof published !== "string" ||
	!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(published) ||
	Number.isNaN(Date.parse(published)) ||
	typeof commit !== "string" ||
	!/^[a-f0-9]{40}$/.test(commit) ||
	typeof security !== "boolean" ||
	typeof minFrom !== "string" ||
	!PLAIN_VERSION.test(minFrom) ||
	typeof migrations !== "number" ||
	!Number.isInteger(migrations) ||
	migrations < 0 ||
	typeof notes !== "string" ||
	Buffer.byteLength(notes, "utf8") > LIMITS.notesBytes ||
	version.length > MAX_VERSION_CHARS ||
	Buffer.byteLength(
		releaseComment({ channel: channel as "release", version, arch, file }),
		"utf8",
	) > LIMITS.commentBytes
) {
	fail("the manifest is not a valid release manifest");
}

try {
	checkComment(
		verified.trustedComment,
		releaseComment({ channel: channel as "release", version, arch, file }),
	);
	checkScope(verified.key, channel);
} catch (error) {
	if (error instanceof SignatureError) fail(error.message);
	throw error;
}

if (tarballPath !== undefined) {
	let actualSize: number;
	try {
		actualSize = statSync(tarballPath).size;
	} catch {
		fail("the tarball cannot be read");
	}
	if (actualSize !== size) fail("the tarball does not match the manifest");
	const hash = createHash("sha256");
	try {
		await new Promise<void>((resolve, reject) => {
			createReadStream(tarballPath)
				.on("data", (chunk) => hash.update(chunk))
				.on("error", reject)
				.on("end", () => resolve());
		});
	} catch {
		fail("the tarball cannot be read");
	}
	if (hash.digest("hex") !== sha256)
		fail("the tarball does not match the manifest");
}

console.log(`verified ${channel} ${version} ${arch} by ${verified.key.id}`);
