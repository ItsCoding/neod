import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { NeoReleaseManifest } from "../../packages/shared/src/neo-update.js";
import {
	makeReleaseTestKey,
	minisign2Available,
} from "../support/release-test-key.js";

// install/release/sign.sh on a temp copy of the tree, with a fake git and a throwaway key made with minisign -G -W in a temp
// folder. The owner's key is never used: the script has no default key and every call here passes a generated one.
const REPO = join(import.meta.dirname, "..", "..");
const HAVE_MINISIGN = minisign2Available();

let work = "";
let fakeBin = "";
let keyDir = "";
const generatedKey = makeReleaseTestKey("node");

const COMMIT = `abc1234${"0".repeat(33)}`;
const LOCAL = "1.2.4-local.20261220120000.gabc1234";

beforeAll(() => {
	work = mkdtempSync(join(tmpdir(), "neo-release-sign-"));
	fakeBin = join(work, "bin");
	mkdirSync(fakeBin);
	writeFileSync(
		join(fakeBin, "git"),
		[
			"#!/bin/sh",
			'case "$*" in',
			`  *"rev-parse HEAD"*) echo ${COMMIT} ;;`,
			'  *"status --porcelain"*) ;;',
			"esac",
			"exit 0",
		].join("\n"),
	);
	chmodSync(join(fakeBin, "git"), 0o755);
	keyDir = join(work, "gen");
	mkdirSync(keyDir);
	if (HAVE_MINISIGN) {
		const r = spawnSync(
			"minisign",
			[
				"-G",
				"-W",
				"-f",
				"-p",
				join(keyDir, "k.pub"),
				"-s",
				join(keyDir, "k.key"),
			],
			{ encoding: "utf8" },
		);
		if (r.status !== 0) throw new Error("minisign could not make a test key");
	}
});
afterAll(() => {
	rmSync(work, { recursive: true, force: true });
	generatedKey.dispose();
});

/** A copy of the files sign.sh needs, in a temp tree of its own (sign.sh finds its root from its own place). */
function tree(): string {
	const root = mkdtempSync(join(work, "tree-"));
	const copy = (rel: string) => {
		mkdirSync(join(root, rel, ".."), { recursive: true });
		cpSync(join(REPO, rel), join(root, rel), { recursive: true });
	};
	for (const f of [
		"sign.sh",
		"version.sh",
		"check-shipped-keys.mts",
		"manifest.mjs",
		"trusted-keys.txt",
	]) {
		copy(`install/release/${f}`);
	}
	copy("install/update/keys");
	copy("scripts/verify-release.mts");
	copy("scripts/release-tools.mts");
	copy("apps/server/src/updates/signature.ts");
	copy("packages/shared/src/release-version.ts");
	copy("apps/server/drizzle/meta/_journal.json");
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ name: "x", version: "1.2.3", type: "module" }),
	);
	mkdirSync(join(root, "dist-release"));
	return root;
}

function tarball(root: string, version: string, arch = "amd64"): string {
	const file = join(
		root,
		"dist-release",
		`neo-${version}-linux-${arch}.tar.gz`,
	);
	writeFileSync(file, gzipSync(Buffer.alloc(4096, 5)));
	return file;
}

function sign(
	root: string,
	args: string[],
	extraPath = "",
): { status: number | null; out: string; err: string } {
	const r = spawnSync(
		"bash",
		[join(root, "install", "release", "sign.sh"), ...args],
		{
			encoding: "utf8",
			env: { PATH: `${extraPath}${fakeBin}:${process.env.PATH ?? ""}` },
		},
	);
	return { status: r.status, out: r.stdout, err: r.stderr };
}
const keyArgs = (): string[] => [
	"--key",
	join(keyDir, "k.key"),
	"--pub",
	join(keyDir, "k.pub"),
];

describe("sign.sh", () => {
	test.skipIf(!HAVE_MINISIGN)(
		"signs a local build; manifest and signature pass the verifier",
		() => {
			const root = tree();
			const file = tarball(root, LOCAL);
			const r = sign(root, keyArgs());
			expect(r.status, r.err).toBe(0);
			const manifestPath = join(
				root,
				"dist-release",
				`neo-${LOCAL}-linux-amd64.manifest.json`,
			);
			expect(existsSync(`${manifestPath}.minisig2`)).toBe(true);
			for (const path of [file, manifestPath, `${manifestPath}.minisig2`])
				expect(r.out).toContain(path);
			const manifest = NeoReleaseManifest.parse(
				JSON.parse(readFileSync(manifestPath, "utf8")),
			);
			expect(manifest.channel).toBe("local");
			expect(manifest.version).toBe(LOCAL);
			expect(manifest.commit).toBe(COMMIT);

			// independently: neod's verifier with the public key, and the real minisign
			const keys = join(work, "verify-keys");
			mkdirSync(keys, { recursive: true });
			cpSync(join(keyDir, "k.pub"), join(keys, "k.pub"));
			const v = spawnSync(
				process.execPath,
				[
					join(REPO, "scripts", "verify-release.mts"),
					"--keys",
					keys,
					manifestPath,
					`${manifestPath}.minisig2`,
					file,
				],
				{ encoding: "utf8" },
			);
			expect(v.status, v.stderr).toBe(0);
			expect(v.stdout).toMatch(
				/^verified local 1\.2\.4-local\.20261220120000\.gabc1234 amd64 by [0-9A-F]{16}/,
			);
		},
	);

	test.skipIf(!HAVE_MINISIGN)(
		"only the newest tarball of an architecture counts",
		() => {
			const root = tree();
			const old = tarball(root, "1.2.3-local.20261219120000.gabc1234.dirty");
			utimesSync(
				old,
				new Date("2026-12-19T12:00:00Z"),
				new Date("2026-12-19T12:00:00Z"),
			);
			tarball(root, LOCAL);
			const r = sign(root, keyArgs());
			expect(r.status, r.err).toBe(0);
		},
	);

	test.skipIf(!HAVE_MINISIGN)(
		"a dirty build is refused, and nothing is written",
		() => {
			const root = tree();
			tarball(root, `${LOCAL}.dirty`);
			const r = sign(root, keyArgs());
			expect(r.status).not.toBe(0);
			expect(r.err).toContain("dirty");
			expect(
				existsSync(
					join(
						root,
						"dist-release",
						`neo-${LOCAL}.dirty-linux-amd64.manifest.json`,
					),
				),
			).toBe(false);
		},
	);

	test.skipIf(!HAVE_MINISIGN)(
		"a build that is not of the local form is refused: beta, release, nightly",
		() => {
			for (const version of [
				"1.2.3-beta.1",
				"1.2.3",
				"1.2.4-nightly.202612200300.gabc1234",
				"0.0.0-abc1234",
			]) {
				const root = tree();
				tarball(root, version);
				const r = sign(root, keyArgs());
				expect(r.status, version).not.toBe(0);
				expect(r.err, version).toContain("not a local build");
			}
		},
	);

	test.skipIf(!HAVE_MINISIGN)(
		"a build of another commit than HEAD is refused",
		() => {
			const root = tree();
			tarball(root, "1.2.4-local.20261220120000.gdeadbee");
			const r = sign(root, keyArgs());
			expect(r.status).not.toBe(0);
			expect(r.err).toContain("another commit");
		},
	);

	test("--key is required: there is no default key", () => {
		const root = tree();
		tarball(root, LOCAL);
		for (const args of [[], ["--pub", join(keyDir, "k.pub")]]) {
			const r = sign(root, args);
			expect(r.status).not.toBe(0);
			expect(r.err).toContain("--key");
		}
		expect(sign(root, ["--key", join(work, "nothing.key")]).status).not.toBe(0);
	});

	test.skipIf(!HAVE_MINISIGN)(
		"a key folder that differs from trusted-keys.txt stops it",
		() => {
			const root = tree();
			tarball(root, LOCAL);
			writeFileSync(
				join(root, "install", "update", "keys", "test.pub"),
				generatedKey.pubText,
			);
			const r = sign(root, keyArgs());
			expect(r.status).not.toBe(0);
			expect(r.err).toContain("trusted-keys.txt");
			expect(
				existsSync(
					join(root, "dist-release", `neo-${LOCAL}-linux-amd64.manifest.json`),
				),
			).toBe(false);
		},
	);

	test("an older minisign is refused", () => {
		const root = tree();
		tarball(root, LOCAL);
		const old = join(work, "old-minisign");
		mkdirSync(old, { recursive: true });
		writeFileSync(join(old, "minisign"), "#!/bin/sh\necho 'minisign 0.12'\n");
		chmodSync(join(old, "minisign"), 0o755);
		writeFileSync(join(work, "k"), "x");
		writeFileSync(join(work, "p"), "x");
		const r = sign(
			root,
			["--key", join(work, "k"), "--pub", join(work, "p")],
			`${old}:`,
		);
		expect(r.status).not.toBe(0);
		expect(r.err).toContain("minisign 2.0 or newer");
	});

	test.skipIf(!HAVE_MINISIGN)("an empty folder says what to do", () => {
		const root = tree();
		const r = sign(root, keyArgs());
		// without minisign 2 it stops earlier, with the version message
		expect(r.status).not.toBe(0);
		expect(r.err).toMatch(
			/no neo-\*-linux-<arch>\.tar\.gz|minisign 2\.0 or newer/,
		);
	});

	test.skipIf(!HAVE_MINISIGN)(
		"a pnpm style `--` before the options is ignored",
		() => {
			const root = tree();
			tarball(root, `${LOCAL}.dirty`);
			const r = sign(root, ["--", ...keyArgs()]);
			// it got as far as judging the build
			expect(r.err).toMatch(/dirty|minisign 2\.0 or newer/);
		},
	);
});
