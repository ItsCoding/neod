import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// install/tools/data-disk-folders.sh, run for real. mount, umount, lsattr and chattr are stand-ins in PATH: the "bind" is a link
// to the slot root, and the flags are a list in a file. That the bind leaves mounted disks out needs root and a real disk.

const INSTALL = join(import.meta.dirname, "../../install");
const SCRIPT = join(INSTALL, "tools", "data-disk-folders.sh");
const SLOTS = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `disk${n}`);

let base = "";
let root = "";
let units = "";
let bin = "";
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-folders-"));
	root = join(base, "disks");
	units = join(base, "units");
	bin = join(base, "bin");
	for (const dir of [root, units, bin]) mkdirSync(dir);
	stub(
		"mount",
		`printf '%s\\n' "$*" >> ${base}/mount; rmdir "$4"; ln -s "$3" "$4"`,
	);
	stub("umount", `rm "$1"; mkdir "$1"`);
	stub(
		"lsattr",
		`name="\${3##*/}"; if grep -qx "$name" ${base}/flags 2>/dev/null; then echo "----i----- $3"; else echo "---------- $3"; fi`,
	);
	stub(
		"chattr",
		`printf '%s %s\\n' "$1" "$3" >> ${base}/chattr
[ ! -e ${base}/noflags ] || exit 1
if [ "$1" = +i ]; then echo "\${3##*/}" >> ${base}/flags; fi`,
	);
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

function stub(name: string, body: string) {
	writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

const lines = (name: string): string[] =>
	existsSync(join(base, name))
		? readFileSync(join(base, name), "utf8").split("\n").filter(Boolean)
		: [];

function run(mode: "make" | "remove", mounted: string[] = []) {
	writeFileSync(
		join(base, "mountinfo"),
		mounted
			.map((slot) => `40 1 8:17 / ${root}/${slot} rw - ext4 /dev/sdb1 rw\n`)
			.join(""),
	);
	const r = spawnSync(TEST_BASH, [SCRIPT, mode, root, units], {
		encoding: "utf8",
		env: {
			PATH: `${bin}:${process.env.PATH}`,
			NEO_MOUNTINFO: join(base, "mountinfo"),
			TMPDIR: base,
		},
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

describe("the slot folders of data disks", () => {
	test("are made once, root's and immutable, through a view that leaves the mounts out", () => {
		const first = run("make");
		expect(first.err).toBe("");
		expect(first.status).toBe(0);
		expect(readdirSync(root).sort()).toEqual(SLOTS);
		expect(statSync(join(root, "disk1")).mode & 0o777).toBe(0o755);
		expect(lines("mount")[0]).toMatch(`--bind -- ${root} `);
		// Every flag is set on the view, never on the path a disk is mounted at.
		const changed = lines("chattr");
		expect(changed).toHaveLength(8);
		for (const line of changed) {
			expect(line.startsWith("+i ")).toBe(true);
			expect(line).not.toContain(`${root}/`);
		}
		expect(first.out).toContain(`made ${root}/disk1`);

		rmSync(join(base, "chattr"));
		const second = run("make");
		expect(second.status).toBe(0);
		expect(second.out).toBe("");
		expect(lines("chattr")).toEqual([]);
	});

	test("leave a folder that holds something or is a link, and say so", () => {
		mkdirSync(join(root, "disk2"));
		writeFileSync(join(root, "disk2", "mine.txt"), "mine");
		symlinkSync(base, join(root, "disk3"));
		const r = run("make");
		expect(r.status).toBe(0);
		expect(r.out).toContain(`${root}/disk2 holds something`);
		expect(r.out).toContain(`${root}/disk3 is not a folder`);
		expect(lines("chattr")).toHaveLength(6);
	});

	test("end in failure where the file system cannot hold the flag", () => {
		writeFileSync(join(base, "noflags"), "");
		const r = run("make");
		expect(r.status).toBe(3);
		expect(readdirSync(root).sort()).toEqual(SLOTS);
	});

	test("are removed with their flag when empty, without a unit and with nothing mounted", () => {
		run("make");
		rmSync(join(base, "chattr"));
		writeFileSync(join(units, "srv-disks-disk1.mount"), "");
		writeFileSync(join(root, "disk3", "stray.txt"), "mine");
		const r = run("remove", ["disk2"]);
		expect(r.err).toBe("");
		expect(r.status).toBe(0);
		expect(readdirSync(root).sort()).toEqual(["disk1", "disk2", "disk3"]);
		// disk3 gives its flag back so that its owner can empty it.
		expect(lines("chattr").map((l) => l.split("/").at(-1))).toEqual([
			"disk3",
			"disk4",
			"disk5",
			"disk6",
			"disk7",
			"disk8",
		]);
		for (const line of lines("chattr")) expect(line).not.toContain(`${root}/`);
		expect(r.out).toContain(`${root}/disk3 is not empty and stays`);
		expect(readFileSync(join(root, "disk3", "stray.txt"), "utf8")).toBe("mine");
	});

	test("are left alone when the mount table cannot be read", () => {
		run("make");
		const r = spawnSync(TEST_BASH, [SCRIPT, "remove", root, units], {
			encoding: "utf8",
			env: {
				PATH: `${bin}:${process.env.PATH}`,
				NEO_MOUNTINFO: join(base, "no-such-table"),
				TMPDIR: base,
			},
		});
		expect(r.status).toBe(0);
		expect(readdirSync(root).sort()).toEqual(SLOTS);
	});
});

describe("stage 63: the slot folders", () => {
	const stage = readFileSync(join(INSTALL, "stages", "63-drives.sh"), "utf8");
	const from = stage.indexOf("# Data disks:");
	const to = stage.indexOf('# "<program> <package>"');

	function block(answer: string) {
		expect(from).toBeGreaterThan(0);
		const script = [
			"set -euo pipefail",
			`HERE=${INSTALL}; drives_changed=0`,
			`stat() { echo "755 root:root"; }`,
			"install() { :; }",
			// the root is there already
			`log() { printf 'log: %s\\n' "$*"; }`,
			`unshare() { printf '%s\\n' "$*" >> ${base}/unshare; ${answer}; }`,
			stage.slice(from, to).replaceAll("/srv/disks", join(base, "disks")),
			'echo "changed=$drives_changed"',
		].join("\n");
		const r = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
		expect(r.status, r.stderr).toBe(0);
		return r.stdout;
	}

	test("runs the script in a mount namespace of its own", () => {
		const out = block(`echo "made ${root}/disk1"`);
		expect(lines("unshare")).toEqual([
			`--mount --propagation private -- bash ${SCRIPT} make ${root}`,
		]);
		expect(out).toContain(`log: drives: made ${root}/disk1`);
		expect(out).toContain("changed=1");
	});

	test("says nothing when there was nothing to do", () => {
		expect(block("return 0")).toBe("changed=0\n");
	});

	test("goes on with a sentence when the folders cannot be protected", () => {
		expect(block("return 3")).toMatch(
			/could not be protected on this system disk/,
		);
	});
});
