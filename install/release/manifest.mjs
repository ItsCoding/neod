// Writes the unsigned release manifest of each tarball (spec 3.7 "Manifest"); `sign-release` or `sign.sh` signs it afterwards.
//
//   node install/release/manifest.mjs --channel <release|beta|nightly|local> --version <v> --commit <40 hex> \
//     --published <YYYY-MM-DDTHH:MM:SSZ> [--notes <markdown file> [--notes-base <markdown file>] | --notes-text <plain text file>] \
//     --journal <apps/server/drizzle/meta/_journal.json> --out-dir <dir> <tarball>...
//
// One neo-<version>-linux-<arch>.manifest.json per tarball in <dir>; arch and file come from the tarball's name, which must be
// neo-<version>-linux-<arch>.tar.gz. The notes file is Markdown with an optional front matter that may hold only `security:
// true|false` and `minFrom: X.Y.Z` (defaults false and 0.0.0); a key the notes file does not hold is taken from the front
// matter of --notes-base (a beta's base is the file of its X.Y.Z; its text is not used), and which file gave each value is
// printed. --notes-text is a generated plain text taken as it is. The output is stable: fixed key order, two-space indent, a
// final newline. node: imports only (CI runs it without pnpm install).
import { createHash } from "node:crypto";
import {
	createReadStream,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

// The same bounds as NEO_UPDATE and NEO_RELEASE in packages/shared/src/neo-update.ts; a unit test compares the forms.
const MAX_BYTES = 1_073_741_824;
const MAX_UNPACKED_BYTES = 3 * 1_073_741_824;
const NOTES_MAX_BYTES = 16_384;
const NUM = "(?:0|[1-9][0-9]*)";
const CORE = `${NUM}\\.${NUM}\\.${NUM}`;
const FORMS = {
	release: new RegExp(`^${CORE}$`),
	beta: new RegExp(`^${CORE}-(?:alpha|beta|rc)\\.${NUM}$`),
	nightly: new RegExp(`^${CORE}-nightly\\.[1-9][0-9]{11}\\.g[0-9a-f]{7,40}$`),
	local: new RegExp(`^${CORE}-local\\.[1-9][0-9]{13}\\.g[0-9a-f]{7,40}$`),
};
const PLAIN = new RegExp(`^${CORE}$`);

function die(message) {
	console.error(`manifest.mjs: ${message}`);
	process.exit(1);
}

function parseArgs(argv) {
	const opts = { tarballs: [] };
	const values = new Set([
		"channel",
		"version",
		"commit",
		"published",
		"notes",
		"notes-base",
		"notes-text",
		"journal",
		"out-dir",
	]);
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (arg.startsWith("--")) {
			const name = arg.slice(2);
			if (!values.has(name)) die(`unknown option ${arg}`);
			const value = argv[++i];
			if (value === undefined) die(`${arg} needs a value`);
			if (name in opts) die(`${arg} given twice`);
			opts[name] = value;
		} else {
			opts.tarballs.push(arg);
		}
	}
	return opts;
}

/** The notes of a Markdown file: the keys its front matter holds (`security`, `minFrom` only) and the body. */
function readNotesFile(path) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		die(`cannot read the notes file ${path}`);
	}
	const meta = {};
	if (!text.startsWith("---\n")) return { notes: text, meta };
	const end = text.indexOf("\n---\n", 3);
	if (end === -1) die("the front matter of the notes file is never closed");
	for (const line of text.slice(4, end).split("\n")) {
		if (line.trim() === "") continue;
		const colon = line.indexOf(":");
		if (colon === -1) die("a front matter line is not 'key: value'");
		const key = line.slice(0, colon).trim();
		const value = line.slice(colon + 1).trim();
		if (key !== "security" && key !== "minFrom")
			die(`the front matter may hold only security and minFrom, not ${key}`);
		if (key in meta) die(`${key} is given twice in the front matter`);
		if (key === "security") {
			if (value !== "true" && value !== "false")
				die("security must be true or false");
			meta.security = value === "true";
		} else {
			if (!PLAIN.test(value)) die("minFrom must be a plain X.Y.Z version");
			meta.minFrom = value;
		}
	}
	// The body starts after the closing line and the blank line that usually follows it.
	return { notes: text.slice(end + 5).replace(/^\n/, ""), meta };
}

async function inspectTarball(path) {
	const hash = createHash("sha256");
	let unpacked = 0;
	const size = statSync(path).size;
	await pipeline(
		createReadStream(path),
		async function* (source) {
			for await (const chunk of source) {
				hash.update(chunk);
				yield chunk;
			}
		},
		createGunzip(),
		async (source) => {
			for await (const chunk of source) unpacked += chunk.length;
		},
	);
	return { sha256: hash.digest("hex"), size, unpackedBytes: unpacked };
}

const opts = parseArgs(process.argv.slice(2));
for (const required of [
	"channel",
	"version",
	"commit",
	"published",
	"journal",
	"out-dir",
]) {
	if (opts[required] === undefined) die(`--${required} is required`);
}
if (opts.tarballs.length === 0) die("no tarball given");
if (!(opts.channel in FORMS))
	die("--channel must be release, beta, nightly or local");
if (!FORMS[opts.channel].test(opts.version) || opts.version.length > 80) {
	die(`the version does not have the form of the ${opts.channel} channel`);
}
if (!/^[a-f0-9]{40}$/.test(opts.commit))
	die("--commit must be 40 lower-case hex characters");
if (
	!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(
		opts.published,
	) ||
	Number.isNaN(Date.parse(opts.published))
) {
	die("--published must be a UTC time like 2026-12-20T03:00:00Z");
}
if ((opts.notes === undefined) === (opts["notes-text"] === undefined))
	die("give exactly one of --notes and --notes-text");

let migrations;
try {
	const journal = JSON.parse(readFileSync(opts.journal, "utf8"));
	if (!Array.isArray(journal.entries)) throw new Error("no entries");
	migrations = journal.entries.length;
} catch {
	die("cannot read the migration journal");
}

if (opts["notes-base"] !== undefined && opts.notes === undefined)
	die("--notes-base goes with --notes");

let notes;
let security = false;
let minFrom = "0.0.0";
if (opts.notes !== undefined) {
	const own = readNotesFile(opts.notes);
	notes = own.notes;
	const files = [[opts.notes, own.meta]];
	if (opts["notes-base"] !== undefined)
		files.push([opts["notes-base"], readNotesFile(opts["notes-base"]).meta]);
	const pick = (key, fallback) => {
		const found = files.find(([, meta]) => key in meta);
		const value = found ? found[1][key] : fallback;
		// stderr: stdout lists the manifests that were written
		console.error(
			`${key}: ${value}, ${found ? `from ${found[0]}` : "the default"}`,
		);
		return value;
	};
	security = pick("security", false);
	minFrom = pick("minFrom", "0.0.0");
} else {
	try {
		notes = readFileSync(opts["notes-text"], "utf8");
	} catch {
		die(`cannot read the notes file ${opts["notes-text"]}`);
	}
}
if (Buffer.byteLength(notes) > NOTES_MAX_BYTES)
	die("the notes are longer than 16 KiB");

mkdirSync(opts["out-dir"], { recursive: true });
for (const tarball of opts.tarballs) {
	const match = /^neo-(.+)-linux-(amd64|arm64)\.tar\.gz$/.exec(
		basename(tarball),
	);
	if (!match)
		die(
			`${basename(tarball)} is not named neo-<version>-linux-<amd64|arm64>.tar.gz`,
		);
	const [, version, arch] = match;
	if (version !== opts.version)
		die(`${basename(tarball)} is not a tarball of version ${opts.version}`);
	let info;
	try {
		info = await inspectTarball(tarball);
	} catch {
		die(`${basename(tarball)} cannot be read as a gzip file`);
	}
	if (info.size > MAX_BYTES)
		die(`${basename(tarball)} is larger than ${MAX_BYTES} bytes`);
	if (info.unpackedBytes > MAX_UNPACKED_BYTES)
		die(
			`${basename(tarball)} unpacks to more than ${MAX_UNPACKED_BYTES} bytes`,
		);
	if (info.size === 0 || info.unpackedBytes === 0)
		die(`${basename(tarball)} is empty`);
	const manifest = {
		format: "neo-release",
		v: 1,
		channel: opts.channel,
		version: opts.version,
		arch,
		file: basename(tarball),
		sha256: info.sha256,
		size: info.size,
		unpackedBytes: info.unpackedBytes,
		published: opts.published,
		commit: opts.commit,
		security,
		minFrom,
		migrations,
		notes,
	};
	const out = join(
		opts["out-dir"],
		`neo-${opts.version}-linux-${arch}.manifest.json`,
	);
	writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
	console.log(out);
}
