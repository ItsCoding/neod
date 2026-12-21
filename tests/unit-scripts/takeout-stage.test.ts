import { spawnSync } from "node:child_process";
import {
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
import { TEST_BASH } from "./test-bash.js";

// Stage 72 makes the folder of the Google Photos import (Takeout files and neo's copy) with the rules of the iCloud folder. The
// block runs here with stand-ins that record what they would do; `-e`, `-L`, `-d` and `find` are real.

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const read = (path: string) => readFileSync(`${INSTALL}${path}`, "utf8");
const base = mkdtempSync(join(tmpdir(), "neo-takeout-stage-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const stage = read("stages/72-docker.sh");
const between = (from: string, to: string) =>
	stage.slice(stage.indexOf(from), stage.indexOf(to, stage.indexOf(from)));
const FOLDER = "# ---- the Google Photos import folder";
const ICLOUD = "# ---- the iCloud archive folder";

describe("stage 72: the folder of the Google Photos import", () => {
	function folderBlock(dir: string, ids = "0:0", owner = "root:root 755") {
		const script = [
			"set -euo pipefail",
			"NEO_USER=neo NEO_STACKS_GROUP=neo-stacks",
			`NEO_TAKEOUT_DIR='${dir}'`,
			'for name in install chown chmod warn; do eval "$name() { echo $name \\"\\$@\\"; }"; done',
			`stat() { case "$*" in *%u:%g*) echo '${ids}' ;; *) echo '${owner}' ;; esac; }`,
			between(FOLDER, ICLOUD),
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

	// a fresh install: the files live in the home folder or on the Home share (docs/storage-order.md)
	test("does not make it when there is none", () => {
		expect(folderBlock(join(base, "absent"))).toEqual([]);
	});

	test("hands over an empty folder of root's (the state lock makes one first)", () => {
		const dir = folder("empty");
		expect(folderBlock(dir)).toEqual([
			`chown neo:neo-stacks ${dir}`,
			`chmod 2750 ${dir}`,
		]);
	});

	test.each([
		["has something in it", () => folder("full", "takeout-1.zip"), "0:0"],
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
		const dir = folder("ours", "takeout-1.zip");
		expect(folderBlock(dir, "999:998", "neo:neo-stacks 2750")).toEqual([]);
	});

	test("is its own section: neither the iCloud folder block nor the App Store's folders section includes it", () => {
		expect(between(ICLOUD, "# ---- the iCloud worker")).not.toContain(
			"NEO_TAKEOUT_DIR",
		);
		expect(
			between("# ---- folders ----", "# ---- neo-proxy ----"),
		).not.toContain("NEO_TAKEOUT_DIR");
	});

	test("lib.sh names the folder", () => {
		expect(read("lib.sh")).toMatch(/^NEO_TAKEOUT_DIR=\/srv\/takeout$/m);
	});
});
