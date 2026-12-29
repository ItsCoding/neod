import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// verify.sh: the empty folders of data disks have to be immutable. `data_disk_places_open` is cut out of verify.sh and run on a
// temporary folder, with a fake `lsattr` (the flag needs root) and a fake list of what is mounted.
const install = join(import.meta.dirname, "..", "..", "install");
const verify = readFileSync(join(install, "verify.sh"), "utf8");
const lib = readFileSync(join(install, "lib.sh"), "utf8");
function fn(text: string, name: string): string {
	const m = new RegExp(
		`^${name}\\(\\) \\{[^\\n]*\\n[\\s\\S]*?\\n\\}\\n`,
		"m",
	).exec(text);
	if (!m) throw new Error(`${name} is not there`);
	return m[0];
}

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-verify-disks-"));
	for (let n = 1; n <= 8; n += 1) mkdirSync(join(dir, `disk${n}`));
	writeFileSync(join(dir, "mountinfo"), "");
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** `open`: the folders without the flag. */
function said(open: number[] = []): string {
	const script = [
		`NEO_MOUNTINFO='${dir}/mountinfo'`,
		`lsattr() { case "$3" in ${open.map((n) => `*/disk${n}`).join("|") || "none"}) echo "-------------- $3" ;; *) echo "----i--------- $3" ;; esac; }`,
		fn(lib, "data_disk_mounted"),
		fn(verify, "data_disk_places_open"),
		`data_disk_places_open '${dir}'`,
	].join("\n");
	const r = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
	expect(r.status, r.stderr).toBe(0);
	return r.stdout.replaceAll(`${dir}/`, "");
}

describe("verify.sh and the places of data disks", () => {
	test("says nothing when each is empty and protected", () => {
		expect(said()).toBe("");
	});
	test("names one that is missing, holds something or is not protected", () => {
		rmSync(join(dir, "disk2"), { recursive: true });
		writeFileSync(join(dir, "disk3", "stray"), "");
		expect(said([5])).toBe(
			"disk2 is missing\ndisk3 holds something on the system disk: move it away\ndisk5 is not protected\n",
		);
	});
	test("leaves a place alone while a disk is connected there", () => {
		writeFileSync(join(dir, "disk1", "photos"), "");
		writeFileSync(
			join(dir, "mountinfo"),
			`36 35 8:17 / ${dir}/disk1 rw,noatime - ext4 /dev/sdb1 rw\n`,
		);
		expect(said([1])).toBe("");
	});
	test("is a warning, never a failure that would undo an update", () => {
		expect(verify).toMatch(/warn_check "data disks: \$data_disks_line/);
	});
});
