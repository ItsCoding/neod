import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parsePublicKey } from "../../apps/server/src/updates/signature.js";
import {
	channelOf,
	NeoReleaseManifest,
} from "../../packages/shared/src/neo-update.js";
import { makeReleaseTestKey } from "../support/release-test-key.js";
import { TEST_BASH } from "./test-bash.js";

// install/release/version.sh (release_version, check_shipped_keys), manifest.mjs, check-shipped-keys.mts and the first lines of
// build.sh, against a temp tree with a fake git, date and docker. Nothing is built and no Docker is started.
const REPO = join(import.meta.dirname, "..", "..");
const REL = join(REPO, "install", "release");

let work = "";
let fakeBin = "";
const testKey = makeReleaseTestKey("node");

beforeAll(() => {
	work = mkdtempSync(join(tmpdir(), "neo-release-build-"));
	fakeBin = join(work, "bin");
	mkdirSync(fakeBin);
	const script = (name: string, body: string) => {
		writeFileSync(join(fakeBin, name), `#!/bin/sh\n${body}\n`);
		chmodSync(join(fakeBin, name), 0o755);
	};
	script(
		"git",
		[
			'case "$*" in',
			'  *"rev-parse --short=7 HEAD"*) echo "$FAKE_GIT_SHA" ;;',
			'  *"status --porcelain"*) [ "$FAKE_GIT_DIRTY" = 1 ] && echo " M file" ;;',
			"esac",
			"exit 0",
		].join("\n"),
	);
	script("date", 'echo "$FAKE_DATE"');
	script("docker", 'echo called > "$FAKE_DOCKER_MARK"; exit 0');
});
afterAll(() => {
	rmSync(work, { recursive: true, force: true });
	testKey.dispose();
});

function treeWithPackage(version: string): string {
	const root = mkdtempSync(join(work, "root-"));
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ name: "x", version }),
	);
	return root;
}

function releaseVersion(
	root: string,
	env: Record<string, string> = {},
): { status: number | null; out: string; err: string } {
	const r = spawnSync(
		TEST_BASH,
		["-c", `ROOT='${root}'; . '${join(REL, "version.sh")}'; release_version`],
		{
			encoding: "utf8",
			env: {
				PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
				TZ: "Asia/Tokyo",
				FAKE_GIT_SHA: "abc1234",
				FAKE_GIT_DIRTY: "0",
				FAKE_DATE: "20261220120000",
				...env,
			},
		},
	);
	return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

describe("release_version", () => {
	test("no environment: a local version, one patch above package.json, UTC, short sha", () => {
		const r = releaseVersion(treeWithPackage("1.2.3"));
		expect(r.status).toBe(0);
		expect(r.out).toBe("1.2.4-local.20261220120000.gabc1234");
		expect(channelOf(r.out)).toBe("local");
	});

	test("the clock is asked in UTC", () => {
		// the fake `date` records its arguments: the real one is called with -u
		const root = treeWithPackage("1.2.3");
		const logging = join(work, "bin-date");
		mkdirSync(logging, { recursive: true });
		writeFileSync(
			join(logging, "date"),
			`#!/bin/sh\necho "$*" > '${join(work, "date-args")}'\necho 20261220120000\n`,
		);
		chmodSync(join(logging, "date"), 0o755);
		const r = spawnSync(
			TEST_BASH,
			["-c", `ROOT='${root}'; . '${join(REL, "version.sh")}'; release_version`],
			{
				encoding: "utf8",
				env: {
					PATH: `${logging}:${fakeBin}:${process.env.PATH ?? ""}`,
					FAKE_GIT_SHA: "abc1234",
					FAKE_GIT_DIRTY: "0",
				},
			},
		);
		expect(r.status).toBe(0);
		expect(readFileSync(join(work, "date-args"), "utf8")).toMatch(/^-u /);
	});

	test("a dirty tree adds .dirty, which is no channel (such a build is never signed)", () => {
		const r = releaseVersion(treeWithPackage("1.2.3"), { FAKE_GIT_DIRTY: "1" });
		expect(r.out).toBe("1.2.4-local.20261220120000.gabc1234.dirty");
		expect(channelOf(r.out)).toBeNull();
	});

	test("package.json must hold a plain X.Y.Z for a local version", () => {
		const r = releaseVersion(treeWithPackage("1.2.3-rc.1"));
		expect(r.status).not.toBe(0);
		expect(r.out).toBe("");
	});

	test.each([
		"1.2.3",
		"1.2.3-beta.1",
		"1.2.3-rc.12",
		"1.2.3-alpha.0",
		"1.2.4-nightly.202612200300.gabc1234",
	])("NEO_RELEASE_VERSION=%s is taken as it is", (version) => {
		const r = releaseVersion(treeWithPackage("1.2.3"), {
			NEO_RELEASE_VERSION: version,
		});
		expect(r.status).toBe(0);
		expect(r.out).toBe(version);
	});

	test.each([
		"1.2",
		"v1.2.3",
		"1.2.3-beta",
		"1.2.3-beta.01",
		"1.2.3-rc",
		"1.2.3+build",
		"1.2.4-nightly.0130.gabc1234",
		"1.2.4-local.20261220120000.gabc1234", // a local version is made by the script, never given
		"0.0.0-abc1234",
		"1.2.3 ",
		"",
	])("NEO_RELEASE_VERSION=%j is refused", (version) => {
		const r = releaseVersion(treeWithPackage("1.2.3"), {
			NEO_RELEASE_VERSION: version,
		});
		if (version === "") {
			// an empty value is the same as unset: a local version
			expect(r.out).toMatch(/-local\./);
			return;
		}
		expect(r.status).not.toBe(0);
		expect(r.out).toBe("");
	});

	test("the forms agree with channelOf of the shared contract", () => {
		const forms = [
			"0.1.0",
			"10.20.30",
			"1.2.3-alpha.1",
			"1.2.3-beta.10",
			"1.2.3-rc.0",
			"1.2.3-gamma.1",
			"1.2.3-beta.00",
			"1.2.3-nightly.202612200300.gabc1234",
			"1.2.3-nightly.202612200300.gABC1234",
			"1.2.3-nightly.202612200300.gabc123",
			"1.2.3-nightly.202612200300.g0123456789abcdef0123456789abcdef01234567",
			"1.2.3-nightly.012612200300.gabc1234",
			"01.2.3",
		];
		for (const version of forms) {
			const r = releaseVersion(treeWithPackage("1.2.3"), {
				NEO_RELEASE_VERSION: version,
			});
			const channel = channelOf(version);
			expect(r.status === 0, version).toBe(
				channel === "release" || channel === "beta" || channel === "nightly",
			);
		}
	});

	describe("NEO_RELEASE_STRICT=1", () => {
		const strict = { NEO_RELEASE_STRICT: "1" };
		test("a dirty tree is refused, only with STRICT", () => {
			const root = treeWithPackage("1.2.3");
			const env = { NEO_RELEASE_VERSION: "1.2.3", FAKE_GIT_DIRTY: "1" };
			expect(releaseVersion(root, env).status).toBe(0);
			expect(releaseVersion(root, { ...env, ...strict }).status).not.toBe(0);
		});
		test("a release must equal package.json", () => {
			const root = treeWithPackage("1.2.3");
			expect(
				releaseVersion(root, { ...strict, NEO_RELEASE_VERSION: "1.2.3" }).out,
			).toBe("1.2.3");
			expect(
				releaseVersion(root, { ...strict, NEO_RELEASE_VERSION: "1.2.4" })
					.status,
			).not.toBe(0);
		});
		test("a beta's X.Y.Z must equal package.json", () => {
			const root = treeWithPackage("1.2.3");
			expect(
				releaseVersion(root, { ...strict, NEO_RELEASE_VERSION: "1.2.3-rc.1" })
					.out,
			).toBe("1.2.3-rc.1");
			expect(
				releaseVersion(root, { ...strict, NEO_RELEASE_VERSION: "1.3.0-beta.1" })
					.status,
			).not.toBe(0);
		});
		test("a nightly's base must be NEO_RELEASE_NIGHTLY_BASE: one patch above it", () => {
			const root = treeWithPackage("1.2.3");
			const nightly = "1.2.4-nightly.202612200300.gabc1234";
			const env = { ...strict, NEO_RELEASE_VERSION: nightly };
			expect(
				releaseVersion(root, { ...env, NEO_RELEASE_NIGHTLY_BASE: "1.2.3" }).out,
			).toBe(nightly);
			expect(
				releaseVersion(root, { ...env, NEO_RELEASE_NIGHTLY_BASE: "1.2.4" })
					.status,
			).not.toBe(0);
			expect(
				releaseVersion(root, { ...env, NEO_RELEASE_NIGHTLY_BASE: "1.2.2" })
					.status,
			).not.toBe(0);
			// no base given, no nightly
			expect(releaseVersion(root, env).status).not.toBe(0);
		});
		test("STRICT without a version is refused: a strict build is a CI build", () => {
			expect(releaseVersion(treeWithPackage("1.2.3"), strict).status).not.toBe(
				0,
			);
		});
	});
});

// ---- manifest.mjs ----

interface Built {
	dir: string;
	tarball: string;
	journal: string;
	raw: Buffer;
}

function makeTarball(version: string, arch = "amd64"): Built {
	const dir = mkdtempSync(join(work, "man-"));
	const raw = Buffer.alloc(4096, 7);
	const tarball = join(dir, `neo-${version}-linux-${arch}.tar.gz`);
	writeFileSync(tarball, gzipSync(raw));
	const journal = join(dir, "_journal.json");
	writeFileSync(
		journal,
		JSON.stringify({
			version: "7",
			dialect: "sqlite",
			entries: [{ idx: 0 }, { idx: 1 }, { idx: 2 }],
		}),
	);
	return { dir, tarball, journal, raw };
}

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

function runManifest(
	built: Built,
	version: string,
	channel: string,
	extra: string[],
	tarball = built.tarball,
): { status: number | null; err: string; out: string; file: string } {
	const outDir = join(built.dir, "out");
	const r = spawnSync(
		process.execPath,
		[
			join(REL, "manifest.mjs"),
			"--channel",
			channel,
			"--version",
			version,
			"--commit",
			COMMIT,
			"--published",
			"2026-12-20T03:00:00Z",
			"--journal",
			built.journal,
			"--out-dir",
			outDir,
			...extra,
			tarball,
		],
		{ encoding: "utf8" },
	);
	return {
		status: r.status,
		err: r.stderr,
		out: r.stdout,
		file: join(outDir, `neo-${version}-linux-amd64.manifest.json`),
	};
}

describe("manifest.mjs", () => {
	const builds = [
		["release", "9.9.9"],
		["beta", "9.9.10-rc.1"],
		["nightly", "9.9.11-nightly.202612200300.gabc1234"],
		["local", "9.9.11-local.20261220120000.gabc1234"],
	] as const;

	test.each(builds)(
		"%s: the output parses as a NeoReleaseManifest",
		(channel, version) => {
			const built = makeTarball(version);
			const notes = join(built.dir, "notes.md");
			writeFileSync(
				notes,
				"---\nsecurity: true\nminFrom: 1.0.0\n---\n\n## Changes\n\n- something\n",
			);
			const r = runManifest(built, version, channel, ["--notes", notes]);
			expect(r.status, r.err).toBe(0);
			const text = readFileSync(r.file, "utf8");
			expect(text.endsWith("\n")).toBe(true);
			const manifest = NeoReleaseManifest.parse(JSON.parse(text));
			expect(manifest.channel).toBe(channel);
			expect(manifest.version).toBe(version);
			expect(manifest.arch).toBe("amd64");
			expect(manifest.file).toBe(`neo-${version}-linux-amd64.tar.gz`);
			expect(manifest.sha256).toBe(
				createHash("sha256").update(readFileSync(built.tarball)).digest("hex"),
			);
			expect(manifest.size).toBe(readFileSync(built.tarball).length);
			expect(manifest.unpackedBytes).toBe(built.raw.length);
			expect(manifest.migrations).toBe(3);
			expect(manifest.commit).toBe(COMMIT);
			expect(manifest.published).toBe("2026-12-20T03:00:00Z");
			expect(manifest.security).toBe(true);
			expect(manifest.minFrom).toBe("1.0.0");
			expect(manifest.notes).toBe("## Changes\n\n- something\n");
		},
	);

	test("the keys come in a fixed order and the output is stable", () => {
		const built = makeTarball("1.0.0");
		const notes = join(built.dir, "n.md");
		writeFileSync(notes, "Plain notes.\n");
		const a = runManifest(built, "1.0.0", "release", ["--notes", notes]);
		const first = readFileSync(a.file, "utf8");
		rmSync(join(built.dir, "out"), { recursive: true });
		runManifest(built, "1.0.0", "release", ["--notes", notes]);
		expect(readFileSync(a.file, "utf8")).toBe(first);
		expect(Object.keys(JSON.parse(first))).toEqual([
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
		]);
		const parsed = JSON.parse(first);
		expect(parsed.security).toBe(false);
		expect(parsed.minFrom).toBe("0.0.0");
	});

	test("generated notes from a plain-text file, front matter is not read", () => {
		const built = makeTarball("1.0.0-beta.1");
		const notes = join(built.dir, "generated.txt");
		writeFileSync(notes, "---\nnot: front matter\n---\nPre-release.\n");
		const r = runManifest(built, "1.0.0-beta.1", "beta", [
			"--notes-text",
			notes,
		]);
		expect(r.status, r.err).toBe(0);
		const manifest = JSON.parse(readFileSync(r.file, "utf8"));
		expect(manifest.notes).toBe("---\nnot: front matter\n---\nPre-release.\n");
		expect(manifest.security).toBe(false);
	});

	test("an arm64 tarball makes an arm64 manifest", () => {
		const built = makeTarball("1.0.0", "arm64");
		const notes = join(built.dir, "n.md");
		writeFileSync(notes, "x\n");
		const r = runManifest(built, "1.0.0", "release", ["--notes", notes]);
		expect(r.status, r.err).toBe(0);
		expect(
			existsSync(join(built.dir, "out", "neo-1.0.0-linux-arm64.manifest.json")),
		).toBe(true);
	});

	describe("refused", () => {
		const notesFile = (built: Built, content: string): string => {
			const file = join(built.dir, "notes.md");
			writeFileSync(file, content);
			return file;
		};
		test.each([
			["an unknown key", "---\nsecurity: false\nextra: 1\n---\nx\n"],
			["a repeated key", "---\nsecurity: false\nsecurity: true\n---\nx\n"],
			["security that is no boolean", "---\nsecurity: yes\n---\nx\n"],
			["minFrom that is not X.Y.Z", "---\nminFrom: 1.0\n---\nx\n"],
			["minFrom of a pre-release", "---\nminFrom: 1.0.0-rc.1\n---\nx\n"],
			["a front matter that is never closed", "---\nsecurity: false\nx\n"],
			["a line without a colon", "---\nsecurity\n---\nx\n"],
		])("front matter with %s", (_name, content) => {
			const built = makeTarball("1.0.0");
			const r = runManifest(built, "1.0.0", "release", [
				"--notes",
				notesFile(built, content),
			]);
			expect(r.status).not.toBe(0);
			expect(existsSync(r.file)).toBe(false);
		});

		test("a tarball name of another version", () => {
			const built = makeTarball("1.0.1");
			const r = runManifest(built, "1.0.0", "release", [
				"--notes",
				notesFile(built, "x\n"),
			]);
			expect(r.status).not.toBe(0);
		});

		test("a channel that does not match the version", () => {
			const built = makeTarball("1.0.0-beta.1");
			const notes = notesFile(built, "x\n");
			expect(
				runManifest(built, "1.0.0-beta.1", "release", ["--notes", notes])
					.status,
			).not.toBe(0);
			expect(
				runManifest(built, "1.0.0-beta.1", "nightly", ["--notes", notes])
					.status,
			).not.toBe(0);
		});

		test("a missing notes file, no notes option, notes that are too long", () => {
			const built = makeTarball("1.0.0");
			expect(
				runManifest(built, "1.0.0", "release", [
					"--notes",
					join(built.dir, "none.md"),
				]).status,
			).not.toBe(0);
			expect(runManifest(built, "1.0.0", "release", []).status).not.toBe(0);
			expect(
				runManifest(built, "1.0.0", "release", [
					"--notes",
					notesFile(built, "a".repeat(16385)),
				]).status,
			).not.toBe(0);
			expect(
				runManifest(built, "1.0.0", "release", [
					"--notes",
					notesFile(built, "a".repeat(16384)),
				]).status,
			).toBe(0);
		});

		test("both notes options, a bad commit, a bad time, a missing journal", () => {
			const built = makeTarball("1.0.0");
			const notes = notesFile(built, "x\n");
			expect(
				runManifest(built, "1.0.0", "release", [
					"--notes",
					notes,
					"--notes-text",
					notes,
				]).status,
			).not.toBe(0);
			const bad = (flag: string, value: string) => {
				const outDir = join(built.dir, "out2");
				const args = [
					join(REL, "manifest.mjs"),
					"--channel",
					"release",
					"--version",
					"1.0.0",
					"--commit",
					COMMIT,
					"--published",
					"2026-12-20T03:00:00Z",
					"--journal",
					built.journal,
					"--out-dir",
					outDir,
					"--notes",
					notes,
					built.tarball,
				];
				args[args.indexOf(flag) + 1] = value;
				return spawnSync(process.execPath, args, { encoding: "utf8" }).status;
			};
			expect(bad("--commit", "abc1234")).not.toBe(0);
			expect(bad("--published", "2026-12-20")).not.toBe(0);
			expect(bad("--journal", join(built.dir, "missing.json"))).not.toBe(0);
		});

		test("a file that is not a gzip stream", () => {
			const built = makeTarball("1.0.0");
			writeFileSync(built.tarball, "not gzip");
			expect(
				runManifest(built, "1.0.0", "release", [
					"--notes",
					notesFile(built, "x\n"),
				]).status,
			).not.toBe(0);
		});
	});

	test("a tarball for another arch than amd64/arm64 is refused", () => {
		const built = makeTarball("1.0.0", "riscv64");
		const notes = join(built.dir, "n.md");
		writeFileSync(notes, "x\n");
		const outDir = join(built.dir, "out");
		const r = spawnSync(
			process.execPath,
			[
				join(REL, "manifest.mjs"),
				"--channel",
				"release",
				"--version",
				"1.0.0",
				"--commit",
				COMMIT,
				"--published",
				"2026-12-20T03:00:00Z",
				"--journal",
				built.journal,
				"--out-dir",
				outDir,
				"--notes",
				notes,
				built.tarball,
			],
			{ encoding: "utf8" },
		);
		expect(r.status).not.toBe(0);
	});
});

// ---- the shipped keys ----

describe("the shipped keys", () => {
	const keysDir = join(REPO, "install", "update", "keys");
	const list = join(REL, "trusted-keys.txt");

	test("release-1.pub and nightly/nightly-1.pub are the owner's public keys", () => {
		const release = parsePublicKey(
			readFileSync(join(keysDir, "release-1.pub"), "utf8"),
			"release-1",
			"any",
		);
		const nightly = parsePublicKey(
			readFileSync(join(keysDir, "nightly", "nightly-1.pub"), "utf8"),
			"nightly-1",
			"nightly",
		);
		expect(release.id).toBe("1EA499032C73CC22");
		expect(nightly.id).toBe("E683D8227164ED83");
	});

	test("the list names exactly those two keys", () => {
		const lines = readFileSync(list, "utf8")
			.split("\n")
			.filter((l) => l.trim() !== "" && !l.startsWith("#"));
		expect(lines).toEqual([
			"1EA499032C73CC22 release-1.pub any",
			"E683D8227164ED83 nightly/nightly-1.pub nightly",
		]);
	});

	function check(
		keys: string,
		trusted = list,
	): { status: number | null; err: string } {
		const r = spawnSync(
			TEST_BASH,
			[
				"-c",
				`ROOT='${REPO}'; . '${join(REL, "version.sh")}'; check_shipped_keys '${keys}' '${trusted}'`,
			],
			{ encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
		);
		return { status: r.status, err: r.stderr };
	}

	function copyKeys(): { keys: string; list: string } {
		const base = mkdtempSync(join(work, "keys-"));
		cpSync(keysDir, join(base, "keys"), { recursive: true });
		cpSync(list, join(base, "trusted-keys.txt"));
		return { keys: join(base, "keys"), list: join(base, "trusted-keys.txt") };
	}

	test("passes on the tree, with the default paths too", () => {
		expect(check(keysDir).status).toBe(0);
		const r = spawnSync(
			TEST_BASH,
			[
				"-c",
				`ROOT='${REPO}'; . '${join(REL, "version.sh")}'; check_shipped_keys`,
			],
			{ encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
		);
		expect(r.status, r.stderr).toBe(0);
	});

	test("fails with a generated test key in the top folder", () => {
		const c = copyKeys();
		writeFileSync(join(c.keys, "test.pub"), testKey.pubText);
		const r = check(c.keys, c.list);
		expect(r.status).not.toBe(0);
		expect(r.err).not.toBe("");
	});

	test("fails with a generated test key in nightly/", () => {
		const c = copyKeys();
		writeFileSync(join(c.keys, "nightly", "test.pub"), testKey.pubText);
		expect(check(c.keys, c.list).status).not.toBe(0);
	});

	test("fails when a listed file holds another key", () => {
		const c = copyKeys();
		writeFileSync(join(c.keys, "release-1.pub"), testKey.pubText);
		expect(check(c.keys, c.list).status).not.toBe(0);
	});

	test("fails with nightly-1.pub moved to the top folder", () => {
		const c = copyKeys();
		renameSync(
			join(c.keys, "nightly", "nightly-1.pub"),
			join(c.keys, "nightly-1.pub"),
		);
		expect(check(c.keys, c.list).status).not.toBe(0);
	});

	test("fails when a listed key is removed", () => {
		const c = copyKeys();
		rmSync(join(c.keys, "release-1.pub"));
		expect(check(c.keys, c.list).status).not.toBe(0);
	});

	test("fails with a stray file, also a hidden one", () => {
		for (const name of ["notes.txt", ".DS_Store"]) {
			const c = copyKeys();
			writeFileSync(join(c.keys, name), "x");
			expect(check(c.keys, c.list).status, name).not.toBe(0);
		}
	});

	test("fails when the list gives a nightly key the scope any, or a top key the scope nightly", () => {
		const c = copyKeys();
		writeFileSync(
			c.list,
			"1EA499032C73CC22 release-1.pub any\nE683D8227164ED83 nightly/nightly-1.pub any\n",
		);
		expect(check(c.keys, c.list).status).not.toBe(0);
		writeFileSync(
			c.list,
			"1EA499032C73CC22 release-1.pub nightly\nE683D8227164ED83 nightly/nightly-1.pub nightly\n",
		);
		expect(check(c.keys, c.list).status).not.toBe(0);
	});

	test("fails when the list names a wrong id, an unknown scope or a duplicate", () => {
		const c = copyKeys();
		writeFileSync(
			c.list,
			"1EA499032C73CC23 release-1.pub any\nE683D8227164ED83 nightly/nightly-1.pub nightly\n",
		);
		expect(check(c.keys, c.list).status).not.toBe(0);
		writeFileSync(
			c.list,
			"1EA499032C73CC22 release-1.pub any\nE683D8227164ED83 nightly/nightly-1.pub nightly\nE683D8227164ED83 nightly/nightly-1.pub nightly\n",
		);
		expect(check(c.keys, c.list).status).not.toBe(0);
		writeFileSync(
			c.list,
			"1EA499032C73CC22 release-1.pub both\nE683D8227164ED83 nightly/nightly-1.pub nightly\n",
		);
		expect(check(c.keys, c.list).status).not.toBe(0);
	});

	test("fails when the key folder or the list is missing", () => {
		const c = copyKeys();
		expect(check(join(c.keys, "nope"), c.list).status).not.toBe(0);
		expect(check(c.keys, join(c.keys, "nope.txt")).status).not.toBe(0);
	});
});

// ---- build.sh ----

describe("build.sh", () => {
	test("stops on the failing key check before any Docker call", () => {
		const root = mkdtempSync(join(work, "build-"));
		mkdirSync(join(root, "install", "release"), { recursive: true });
		mkdirSync(join(root, "install", "update"), { recursive: true });
		mkdirSync(join(root, "apps", "server", "src", "updates"), {
			recursive: true,
		});
		for (const f of [
			"build.sh",
			"version.sh",
			"check-shipped-keys.mts",
			"trusted-keys.txt",
		]) {
			cpSync(join(REL, f), join(root, "install", "release", f));
		}
		cpSync(
			join(REPO, "install", "update", "keys"),
			join(root, "install", "update", "keys"),
			{
				recursive: true,
			},
		);
		cpSync(
			join(REPO, "apps", "server", "src", "updates", "signature.ts"),
			join(root, "apps", "server", "src", "updates", "signature.ts"),
		);
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: "x", version: "1.2.3", type: "module" }),
		);
		writeFileSync(
			join(root, "install", "update", "keys", "test.pub"),
			testKey.pubText,
		);
		const mark = join(root, "docker-called");
		const r = spawnSync(
			"bash",
			[join(root, "install", "release", "build.sh")],
			{
				encoding: "utf8",
				cwd: root,
				env: {
					PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
					FAKE_DOCKER_MARK: mark,
				},
			},
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("test.pub");
		expect(existsSync(mark)).toBe(false);
	});

	test("build.sh takes its version from version.sh and checks the keys first", () => {
		const text = readFileSync(join(REL, "build.sh"), "utf8");
		expect(text).toContain("version.sh");
		expect(text).toContain("release_version");
		const keys = text.indexOf("check_shipped_keys");
		expect(keys).toBeGreaterThan(-1);
		expect(keys).toBeLessThan(text.indexOf("preflight.sh"));
		expect(keys).toBeLessThan(text.indexOf("docker buildx"));
	});
});

describe("verify-tarball.sh --fresh", () => {
	test("is a documented option that uses a throwaway container, not the dev target", () => {
		const text = readFileSync(join(REL, "verify-tarball.sh"), "utf8");
		expect(text).toContain("--fresh");
		expect(text).toMatch(/docker run --rm[^\n]*--platform/);
		const r = spawnSync("bash", [join(REL, "verify-tarball.sh"), "--fresh"], {
			encoding: "utf8",
		});
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("usage");
	});
});
