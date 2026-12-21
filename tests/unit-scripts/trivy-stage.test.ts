import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Stage 71 installs the pinned Trivy. The download is a trust boundary: the tarball is checked against install/trivy.sha256
// before anything is unpacked, a wrong digest stops the installer, and a failed download only warns.

const here = (path: string) =>
	fileURLToPath(new URL(`../../install/${path}`, import.meta.url));
const read = (path: string) => readFileSync(here(path), "utf8");

const sha256 = (data: Buffer | string) =>
	createHash("sha256").update(data).digest("hex");

const HAS_SHA256SUM =
	spawnSync("bash", ["-c", "command -v sha256sum"]).status === 0;

let root: string;
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "neo-trivy-stage-"));
});
afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

// Runs trivy_fetch_verified from the real stage file with a stand-in curl that copies `payload` (or fails when it is null).
function fetchVerified(opts: {
	digestFile: string;
	payload: Buffer | null;
	asset?: string;
}) {
	const dir = mkdtempSync(join(root, "case-"));
	const bin = join(dir, "bin");
	const work = join(dir, "work");
	const stageHere = join(dir, "install");
	mkdirSync(bin);
	mkdirSync(work);
	mkdirSync(stageHere);
	writeFileSync(join(stageHere, "trivy.sha256"), opts.digestFile);
	if (opts.payload) writeFileSync(join(dir, "payload"), opts.payload);
	// curl -fsSL --proto =https --tlsv1.2 --retry 3 --max-time 900 -o <file> <url>: the file is the argument after -o
	writeFileSync(
		join(bin, "curl"),
		[
			"#!/bin/bash",
			"out=''",
			'while [ $# -gt 0 ]; do if [ "$1" = -o ]; then out="$2"; shift; fi; shift; done',
			opts.payload ? `cp ${join(dir, "payload")} "$out"` : "exit 22",
			"",
		].join("\n"),
	);
	chmodSync(join(bin, "curl"), 0o755);
	// The stage calls GNU `sha256sum -c --status`. macOS has it only in /sbin (since macOS 15), which a shell's PATH may not
	// list; there the stand-in is the real check through `shasum -a 256`, so the digest comparison is still the one tested.
	if (!HAS_SHA256SUM) {
		writeFileSync(
			join(bin, "sha256sum"),
			'#!/bin/bash\nexec shasum -a 256 "$@"\n',
		);
		chmodSync(join(bin, "sha256sum"), 0o755);
	}
	const asset = opts.asset ?? "trivy_9.9.9_Linux-64bit.tar.gz";
	const script = [
		"set -eu",
		'die() { echo "DIE: $*" >&2; exit 99; }',
		"log() { :; }",
		"warn() { :; }",
		`HERE=${stageHere}`,
		"NEO_TRIVY_STAGE_FUNCTIONS_ONLY=1",
		`. ${here("stages/71-trivy.sh")}`,
		`if trivy_fetch_verified 9.9.9 ${asset} ${work}; then echo FETCHED; else echo FETCH_FAILED; fi`,
	].join("\n");
	const res = spawnSync("bash", ["-c", script], {
		encoding: "utf8",
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	});
	return { ...res, work };
}

describe("install/trivy.sha256", () => {
	const text = read("trivy.sha256");

	test("names a version and one 64-hex digest per architecture, for tarballs of that version", () => {
		const version = text.match(/^# version (\d+\.\d+\.\d+)$/m)?.[1];
		expect(version).toMatch(/^\d+\.\d+\.\d+$/);
		const lines = text
			.split("\n")
			.filter((l) => l !== "" && !l.startsWith("#"));
		expect(lines).toHaveLength(2);
		const names = lines.map((l) => {
			const m = l.match(/^([0-9a-f]{64}) {2}(\S+)$/);
			expect(m, l).not.toBeNull();
			return m?.[2];
		});
		expect(names.sort()).toEqual([
			`trivy_${version}_Linux-64bit.tar.gz`,
			`trivy_${version}_Linux-ARM64.tar.gz`,
		]);
	});
});

describe("stage 71", () => {
	test("a tarball that matches its pinned digest is accepted", () => {
		const payload = Buffer.from("pretend tarball");
		const res = fetchVerified({
			digestFile: `# version 9.9.9\n${sha256(payload)}  trivy_9.9.9_Linux-64bit.tar.gz\n`,
			payload,
		});
		expect(res.stdout).toContain("FETCHED");
		expect(res.status).toBe(0);
	});

	test("a tarball with another digest stops the installer and is not left to be used", () => {
		const res = fetchVerified({
			digestFile: `# version 9.9.9\n${sha256("something else")}  trivy_9.9.9_Linux-64bit.tar.gz\n`,
			payload: Buffer.from("pretend tarball"),
		});
		expect(res.status).toBe(99);
		expect(res.stderr).toContain("does not match its pinned SHA-256");
		expect(res.stdout).not.toContain("FETCHED");
	});

	test("an asset without a digest line stops the installer before any download", () => {
		const res = fetchVerified({
			digestFile: `# version 9.9.9\n${sha256("x")}  trivy_9.9.9_Linux-ARM64.tar.gz\n`,
			payload: Buffer.from("x"),
		});
		expect(res.status).toBe(99);
		expect(res.stderr).toContain("has no digest for");
	});

	test("a malformed digest is refused", () => {
		const res = fetchVerified({
			digestFile:
				"# version 9.9.9\nnot-a-digest  trivy_9.9.9_Linux-64bit.tar.gz\n",
			payload: Buffer.from("x"),
		});
		expect(res.status).toBe(99);
	});

	test("a failed download is reported to the caller, not fatal", () => {
		const res = fetchVerified({
			digestFile: `# version 9.9.9\n${sha256("x")}  trivy_9.9.9_Linux-64bit.tar.gz\n`,
			payload: null,
		});
		expect(res.stdout).toContain("FETCH_FAILED");
		expect(res.status).toBe(0);
	});

	test("the asset names follow the release for both architectures, nothing else", () => {
		const script = [
			"set -u",
			"die() { exit 99; }; log() { :; }; warn() { :; }",
			`HERE=${here("")}`,
			"NEO_TRIVY_STAGE_FUNCTIONS_ONLY=1",
			`. ${here("stages/71-trivy.sh")}`,
			"trivy_asset_name 1.2.3 amd64; echo",
			"trivy_asset_name 1.2.3 arm64; echo",
			"trivy_asset_name 1.2.3 riscv64 || echo none",
		].join("\n");
		const res = spawnSync("bash", ["-c", script], { encoding: "utf8" });
		expect(res.stdout.split("\n")).toEqual([
			"trivy_1.2.3_Linux-64bit.tar.gz",
			"trivy_1.2.3_Linux-ARM64.tar.gz",
			"none",
			"",
		]);
	});

	test("the stage checks the digest before it unpacks, and installs one file with fixed owner and modes", () => {
		const stage = read("stages/71-trivy.sh");
		expect(stage.indexOf("trivy_fetch_verified")).toBeLessThan(
			stage.indexOf("tar -xzf"),
		);
		expect(stage).toContain("sha256sum -c");
		expect(stage).toContain('tar -xzf "$tmpdir/$asset" -C "$tmpdir" trivy');
		expect(stage).toContain(
			'install -m 0755 -o root -g root "$tmpdir/trivy" "$NEO_TRIVY_BIN.new"',
		);
		expect(stage).toContain("cmp -s");
		expect(stage).toContain(
			'install -d -m 0750 -o "$NEO_USER" -g "$NEO_USER" "$NEO_TRIVY_CACHE"',
		);
		expect(stage).toContain(
			'install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_TMP"',
		);
	});

	test("lib.sh, the uninstaller and verify.sh know the binary, the cache and the scratch folder", () => {
		const lib = read("lib.sh");
		expect(lib).toContain("NEO_TRIVY_BIN=/usr/local/lib/neo/trivy");
		expect(lib).toContain("NEO_TRIVY_CACHE=$NEO_STATE/trivy");
		expect(lib).toContain("NEO_TMP=$NEO_STATE/tmp");
		expect(read("uninstall.sh")).toContain("/usr/local/lib/neo/trivy");
		const verify = read("verify.sh");
		expect(verify).toContain("NEO_TRIVY_BIN");
		expect(verify).toContain("NEO_TRIVY_CACHE");
		expect(verify).toContain('mode_is "$NEO_TMP" 700');
		expect(read("README.md")).toContain("## Trivy (stage 71)");
	});
});
