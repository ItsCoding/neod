// Makes the PUBLIC test vectors of this folder with the real minisign 2.0.x. Run once, from anywhere:
//   node apps/server/src/updates/fixtures/minisign2/make-vectors.mjs
// Every secret key is made with `minisign -G -W` in dist-release/vectors-tmp/ (git-ignored) and the folder is deleted at the end,
// also when something fails. The keys are trusted nowhere. Every minisign call passes explicit -p/-s/-x paths, so nothing under
// ~/.minisign is read or written. The vectors are signed with minisign 2.0.1; re-running makes new keys and new vectors.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../../../../..");
const tmp = join(repo, "dist-release", "vectors-tmp");

function minisign(args) {
	const r = spawnSync("minisign", args, { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`minisign ${args[0]} failed: ${r.stderr}`);
	return r.stdout;
}

const version = minisign(["-v"]).trim();
if (!/^minisign 2\./.test(version)) throw new Error(`need minisign 2.x, got ${version}`);

const builds = [
	["release", "9.9.9"],
	["beta", "9.9.10-rc.1"],
	["nightly", "9.9.11-nightly.202612200300.gabc1234"],
	["local", "9.9.11-local.20261220120000.gabc1234"],
];
const comment = (channel, v, arch) =>
	`neo-release format=1 channel=${channel} version=${v} arch=${arch} file=neo-${v}-linux-${arch}.tar.gz`;

try {
	rmSync(tmp, { recursive: true, force: true });
	mkdirSync(tmp, { recursive: true });
	for (const [name, flags] of [
		["vec-1", []],
		["other", []],
		["ed", ["-E"]],
	]) {
		minisign(["-G", "-W", "-f", ...flags, "-p", join(here, `${name}.pub`), "-s", join(tmp, `${name}.key`)]);
	}
	const sign = (key, file, out, trusted) =>
		minisign([
			"-S",
			"-s",
			join(tmp, `${key}.key`),
			"-m",
			file,
			"-x",
			out,
			...(trusted === undefined ? [] : ["-t", trusted]),
		]);

	for (const [channel, v] of builds) {
		const tarball = join(here, `neo-${v}-linux-amd64.tar.gz`);
		const body = Buffer.from(`neod test vector, not an archive: ${v}\n`);
		writeFileSync(tarball, body);
		const manifest = {
			format: "neo-release",
			v: 1,
			channel,
			version: v,
			arch: "amd64",
			file: `neo-${v}-linux-amd64.tar.gz`,
			sha256: createHash("sha256").update(body).digest("hex"),
			size: body.length,
			unpackedBytes: 4096,
			published: "2026-12-20T03:00:00Z",
			commit: "0123456789abcdef0123456789abcdef01234567",
			security: false,
			minFrom: "0.0.0",
			migrations: 1,
			notes: `Test vector for the ${channel} channel.\n`,
		};
		const file = join(here, `neo-${v}-linux-amd64.manifest.json`);
		writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
		sign("vec-1", file, `${file}.minisig2`, comment(channel, v, "amd64"));
	}

	// Variants of the release manifest: the same bytes, other signatures.
	const releaseManifest = join(here, "neo-9.9.9-linux-amd64.manifest.json");
	const variants = [
		["default-comment", "vec-1", undefined, ".minisig2"],
		["other-arch", "vec-1", comment("release", "9.9.9", "arm64"), ".minisig2"],
		["other-key", "other", comment("release", "9.9.9", "amd64"), ".minisig2"],
		["ed25519", "ed", comment("release", "9.9.9", "amd64"), ".minisig"],
	];
	for (const [name, key, trusted, ext] of variants) {
		const file = join(here, `variant-${name}.manifest.json`);
		copyFileSync(releaseManifest, file);
		sign(key, file, `${file}${ext}`, trusted);
	}
	console.log(`made the vectors with ${version}; checking them`);
	for (const [, v] of builds) {
		const file = join(here, `neo-${v}-linux-amd64.manifest.json`);
		minisign(["-V", "-q", "-p", join(here, "vec-1.pub"), "-m", file, "-x", `${file}.minisig2`]);
	}
	console.log(`${readFileSync(join(here, "vec-1.pub"), "utf8").split("\n")[0]}`);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
