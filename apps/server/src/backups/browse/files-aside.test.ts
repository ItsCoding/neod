import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FILES_ASIDE_SCRIPT } from "./files-aside.js";

// The script that moves picked files aside, run for real on a folder that stands for the volume at /v.

let root = "";
let v = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-aside-test-"));
	v = join(root, "v");
	mkdirSync(v);
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function run(rels: string[], mounts: string[] = ["/v"], extraPath?: string) {
	const table = join(root, "mountinfo");
	writeFileSync(
		table,
		`${mounts
			.map(
				(mp, i) =>
					`${i + 30} 1 8:1 / ${mp.replaceAll(" ", "\\040")} rw - ext4 /dev/x rw`,
			)
			.join("\n")}\n`,
	);
	const done = spawnSync(
		"sh",
		["-c", FILES_ASIDE_SCRIPT, "sh", "20261215-0900", ...rels],
		{
			env: {
				PATH: extraPath ?? "/usr/bin:/bin",
				TMPDIR: root,
				NEO_ROOT: root,
				NEO_MOUNTINFO: table,
			},
			encoding: "utf8",
		},
	);
	return { code: done.status, out: `${done.stdout}${done.stderr}`.trim() };
}

const put = (rel: string, text: string) => {
	mkdirSync(join(v, rel, ".."), { recursive: true });
	writeFileSync(join(v, rel), text);
};
const aside = join(".neo-before-restore-20261215-0900");

describe("the script that moves picked files aside", () => {
	test("moves each picked path that exists to the same path inside the hidden folder", () => {
		put("a.txt", "A");
		put("dir/b.txt", "B");
		put("dir/c.txt", "C");
		put("untouched.txt", "U");
		const r = run(["a.txt", "dir/b.txt", "missing.txt"]);
		expect(r.code).toBe(0);
		expect(existsSync(join(v, "a.txt"))).toBe(false);
		expect(readFileSync(join(v, aside, "a.txt"), "utf8")).toBe("A");
		expect(readFileSync(join(v, aside, "dir/b.txt"), "utf8")).toBe("B");
		expect(readFileSync(join(v, "dir/c.txt"), "utf8")).toBe("C");
		expect(readFileSync(join(v, "untouched.txt"), "utf8")).toBe("U");
		expect(existsSync(join(v, aside, "missing.txt"))).toBe(false);
	});

	test("a whole folder moves as one rename", () => {
		put("dir/deep/x.txt", "X");
		expect(run(["dir"]).code).toBe(0);
		expect(readFileSync(join(v, aside, "dir/deep/x.txt"), "utf8")).toBe("X");
		expect(existsSync(join(v, "dir"))).toBe(false);
	});

	test("names with spaces, glob characters and a leading dash are plain names", () => {
		put("we[ir]d *?.txt", "odd");
		put("-rf", "dash");
		put("other.txt", "keep");
		expect(run(["we[ir]d *?.txt", "-rf"]).code).toBe(0);
		expect(readFileSync(join(v, aside, "we[ir]d *?.txt"), "utf8")).toBe("odd");
		expect(readFileSync(join(v, aside, "-rf"), "utf8")).toBe("dash");
		expect(readFileSync(join(v, "other.txt"), "utf8")).toBe("keep");
	});

	test("a link in the picked path itself moves as a link and is not followed", () => {
		put("real.txt", "R");
		symlinkSync("/etc/passwd", join(v, "link"));
		expect(run(["link"]).code).toBe(0);
		expect(existsSync(join(v, "link"))).toBe(false);
		expect(readFileSync("/etc/passwd")).toBeTruthy();
	});

	test("refuses a link on the way (exit 3) and moves nothing", () => {
		put("real/x.txt", "X");
		put("b.txt", "B");
		symlinkSync("real", join(v, "alias"));
		const r = run(["b.txt", "alias/x.txt"]);
		expect(r.code).toBe(3);
		expect(r.out).toMatch(/passes through the link alias/);
		expect(readFileSync(join(v, "b.txt"), "utf8")).toBe("B");
		expect(existsSync(join(v, aside))).toBe(false);
	});

	test("refuses a file where a folder should be", () => {
		put("file", "F");
		const r = run(["file/x.txt"]);
		expect(r.code).toBe(3);
		expect(r.out).toMatch(/not a folder/);
	});

	test("refuses a mount point at or inside a picked path", () => {
		put("sub/usb/x.txt", "X");
		put("sub/b.txt", "B");
		for (const mp of ["/v/sub/usb", "/v/sub"]) {
			const r = run(["sub"], ["/v", mp]);
			expect(r.code).toBe(3);
			expect(r.out).toMatch(/mount point/);
		}
		// a mount point with a space is read from the escaped table
		put("my usb/x.txt", "X");
		expect(run(["my usb"], ["/v", "/v/my usb"]).code).toBe(3);
		// one beside the picked path is no problem
		expect(run(["sub/b.txt"], ["/v", "/v/sub/usb"]).code).toBe(0);
	});

	test("refuses a picked path that lies inside a nested mount", () => {
		put("usb/x.txt", "X");
		put("usb/deep/y.txt", "Y");
		for (const rel of ["usb/x.txt", "usb/deep/y.txt", "usb/deep"]) {
			const r = run([rel], ["/v", "/v/usb"]);
			expect(r.code).toBe(3);
			expect(r.out).toMatch(/mount point/);
		}
		expect(existsSync(join(v, "usb/x.txt"))).toBe(true);
		put("my usb/x.txt", "X");
		expect(run(["my usb/x.txt"], ["/v", "/v/my usb"]).code).toBe(3);
		// a sibling with the same name prefix is not inside it
		put("usb2/x.txt", "X");
		expect(run(["usb2/x.txt"], ["/v", "/v/usb"]).code).toBe(0);
	});

	test("refuses the hidden folder itself and anything in it", () => {
		put(`${aside}/old.txt`, "old");
		expect(run([aside]).code).toBe(3);
		expect(run([`${aside}/old.txt`]).code).toBe(3);
		expect(run([`dir/${aside}/old.txt`]).code).toBe(3);
	});

	test("puts everything back when a move fails (exit 5)", () => {
		put("a.txt", "A");
		put("b.txt", "B");
		// a `mv` that fails for the second file
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "mv"),
			'#!/bin/sh\ncase "$*" in *b.txt*) exit 1;; esac\nexec /bin/mv "$@"\n',
			{ mode: 0o755 },
		);
		const r = run(["a.txt", "b.txt"], ["/v"], `${bin}:/usr/bin:/bin`);
		expect(r.code).toBe(5);
		expect(r.out).toMatch(/could not move b.txt aside/);
		expect(readFileSync(join(v, "a.txt"), "utf8")).toBe("A");
		expect(readFileSync(join(v, "b.txt"), "utf8")).toBe("B");
		expect(existsSync(join(v, aside))).toBe(false);
		expect(readdirSync(v).sort()).toEqual(["a.txt", "b.txt"]);
	});
});
