import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { icloudContextOf } from "../../apps/server/src/backups/icloud/image.js";
import { TEST_BASH } from "./test-bash.js";

// Stage 72 makes the folder of iCloud archives on this host and builds the iCloud worker's image. Both blocks run here with
// stand-ins that record what they would do; `-e`, `-L`, `-d` and `find` are real.

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const read = (path: string) => readFileSync(`${INSTALL}${path}`, "utf8");
const base = mkdtempSync(join(tmpdir(), "neo-icloud-stage-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const stage = read("stages/72-docker.sh");
const between = (from: string, to: string) =>
	stage.slice(stage.indexOf(from), stage.indexOf(to, stage.indexOf(from)));
const FOLDER = "# ---- the iCloud archive folder";
const WORKER = "# ---- the iCloud worker";
const END = 'if [ "$docker_changed" -eq 0 ]';

describe("stage 72: the folder of iCloud archives", () => {
	/** What the block does with `/srv/icloud` at `dir`; `ids` and `owner` are what `stat` would say of it. */
	function folderBlock(dir: string, ids = "0:0", owner = "root:root 755") {
		const script = [
			"set -euo pipefail",
			"NEO_USER=neo NEO_STACKS_GROUP=neo-stacks",
			`NEO_ICLOUD_DIR='${dir}'`,
			'for name in install chown chmod warn; do eval "$name() { echo $name \\"\\$@\\"; }"; done',
			`stat() { case "$*" in *%u:%g*) echo '${ids}' ;; *) echo '${owner}' ;; esac; }`,
			between(FOLDER, WORKER),
		].join("\n");
		const run = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
		expect(run.stderr).toBe("");
		return run.stdout.split("\n").filter(Boolean);
	}
	const folder = (name: string, file?: string) => {
		const path = join(base, name);
		mkdirSync(path);
		if (file) writeFileSync(join(path, file), "x");
		return path;
	};

	// a fresh install: the archive goes to the home folder or the Home share (docs/storage-order.md)
	test("does not make it when there is none", () => {
		expect(folderBlock(join(base, "absent"))).toEqual([]);
	});

	// the state lock's binds make such a folder before this stage, on an encrypted host
	test("hands over an empty folder of root's", () => {
		const dir = folder("empty");
		expect(folderBlock(dir)).toEqual([
			`chown neo:neo-stacks ${dir}`,
			`chmod 2750 ${dir}`,
		]);
	});

	test.each([
		["has something in it", () => folder("full", "photo.jpg"), "0:0"],
		["is somebody else's", () => folder("theirs"), "1000:1000"],
	])(
		"leaves a folder that %s as it is, and says what neod needs",
		(_, make, ids) => {
			const done = folderBlock(make(), ids, "user:user 750");
			expect(done).toHaveLength(1);
			expect(done[0]).toMatch(/^warn .*left as it is.*chown neo:neo-stacks/);
		},
	);

	test("leaves a link as it is and never follows it", () => {
		const link = join(base, "link");
		symlinkSync(folder("target"), link);
		const done = folderBlock(link);
		expect(done).toHaveLength(1);
		expect(done[0]).toMatch(/^warn .*symbolic link/);
	});

	test("says nothing of a folder that is already as neod makes it", () => {
		const dir = folder("ours", "photo.jpg");
		expect(folderBlock(dir, "999:998", "neo:neo-stacks 2750")).toEqual([]);
	});

	// the App Store's test runs the folders section of this stage with its own stand-ins and only its own variables
	test("is not in the section that the App Store's folders test runs", () => {
		expect(
			between("# ---- folders ----", "# ---- neo-proxy ----"),
		).not.toContain("NEO_ICLOUD_DIR");
	});
});

describe("stage 72: the iCloud worker's image", () => {
	const ID = `sha256:${"ab".repeat(32)}`;

	/** Runs the block on a fake install under `root`; `docker build` writes the ID to the `--iidfile` it is given. */
	function build(root: string, buildOk = true, away = "") {
		const release = join(root, "opt/releases/7.7.7/app/icloud");
		mkdirSync(release, { recursive: true });
		writeFileSync(join(release, "IMAGE_TAG"), "0123456789ab\n");
		// the unpacked tarball the installer runs from: its copy of the folder is not where the server looks
		const tarball = join(root, "tarball/app/icloud");
		mkdirSync(tarball, { recursive: true });
		writeFileSync(join(tarball, "IMAGE_TAG"), "0123456789ab\n");
		mkdirSync(join(root, "tarball/install"));
		const bin = join(root, "bin");
		mkdirSync(bin);
		const docker = [
			"#!/bin/sh",
			`echo "$@" >>'${root}/docker.log'`,
			'if [ "$1" = build ]; then',
			buildOk ? "" : "  exit 1",
			'  while [ $# -gt 0 ]; do if [ "$1" = --iidfile ]; then printf "%s" "' +
				ID +
				'" >"$2"; fi; shift; done',
			"fi",
		].join("\n");
		writeFileSync(join(bin, "docker"), docker);
		chmodSync(join(bin, "docker"), 0o755);
		const script = [
			"set -euo pipefail",
			`PATH='${bin}':$PATH`,
			`NEO_OPT='${root}/opt' VERSION=7.7.7 HERE='${root}/tarball/install'`,
			`docker_changed=0 docker_away=${away}`,
			'log() { echo "log $*"; }; warn() { echo "warn $*"; }; die() { echo "die $*"; exit 1; }',
			between(WORKER, END),
			'echo "changed=$docker_changed"',
		].join("\n");
		const run = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
		return { run, release, tarball };
	}

	test("is built from the installed release, and its ID is written there", () => {
		const root = mkdtempSync(join(base, "ok-"));
		const { run, release, tarball } = build(root);
		expect(run.stderr).toBe("");
		expect(readFileSync(join(release, "IMAGE_ID"), "utf8").trim()).toBe(ID);
		expect(existsSync(join(tarball, "IMAGE_ID"))).toBe(false);
		const log = readFileSync(join(root, "docker.log"), "utf8");
		expect(log).toContain("--iidfile");
		expect(log).toContain(release);
		expect(log).not.toContain(tarball);
		expect(run.stdout).toContain("changed=1");
	});

	// the self-update deletes the unpacked tarball: the ID has to be where the running server reads it
	test("is written where the server of that installed release reads it", () => {
		const root = mkdtempSync(join(base, "path-"));
		const { release } = build(root);
		const module = `file://${root}/opt/releases/7.7.7/app/dist/backups/icloud/image.js`;
		expect(icloudContextOf(module)).toBe(`${release}/`);
		expect(existsSync(join(icloudContextOf(module), "IMAGE_ID"))).toBe(true);
	});

	// Docker's images are on a data disk that is not there: nothing answers, and the update goes on
	test("is left alone while Docker waits for its disk", () => {
		const root = mkdtempSync(join(base, "away-"));
		const { run, release } = build(root, true, "disk1");
		expect(run.stderr).toBe("");
		expect(run.status).toBe(0);
		expect(existsSync(join(root, "docker.log"))).toBe(false);
		expect(existsSync(join(release, "IMAGE_ID"))).toBe(false);
	});

	test("says so when the build fails, and writes no ID", () => {
		const root = mkdtempSync(join(base, "fail-"));
		const { run, release } = build(root, false);
		expect(run.stdout).toMatch(/warn could not build the iCloud worker/);
		expect(existsSync(join(release, "IMAGE_ID"))).toBe(false);
	});
});
