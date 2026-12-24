import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	parseVolumeHeader,
	parseVolumeListing,
	VOLUME_READ_SCRIPT,
} from "./volume-read.js";

// The real script, run by `sh` against a temporary folder. Linux only: the script uses `stat -c` (macOS has no such option).
// The same script runs in the restic image's busybox on a dev target (tests/integration-real/volume-read.test.ts); here it is
// GNU coreutils, which catches mistakes in the script's own logic (quoting, names, links, the entry limit).

const run = (op: string, path: string, max = 2000) => {
	const r = spawnSync(
		"sh",
		["-c", VOLUME_READ_SCRIPT, "sh", op, path, String(max)],
		{
			encoding: "buffer",
		},
	);
	return { status: r.status, out: r.stdout, err: r.stderr.toString("utf8") };
};
const text = (out: Buffer) => out.toString("utf8");
const hex = (name: string) => Buffer.from(name, "utf8").toString("hex");
// What a file header says of the file's version: modification time and change time (whole seconds) and inode. The
// modification time is set far back first, so that it cannot pass for the change time.
const MTIME = 1_000_000_000;
const versionOf = (path: string) => {
	utimesSync(path, MTIME, MTIME);
	const s = statSync(path, { bigint: true });
	return [MTIME, s.ctimeNs / 1_000_000_000n, s.ino].map(String);
};

describe.skipIf(process.platform !== "linux")(
	"VOLUME_READ_SCRIPT, run by sh",
	() => {
		let top = "";
		beforeAll(() => {
			top = realpathSync(mkdtempSync(join(tmpdir(), "neo-volscript-")));
			mkdirSync(join(top, "sub"));
			mkdirSync(join(top, "many"));
			writeFileSync(join(top, "plain.txt"), "hello");
			writeFileSync(join(top, ".hidden"), "h");
			writeFileSync(join(top, "..dots"), "d");
			writeFileSync(join(top, "-rf"), "dash");
			writeFileSync(join(top, "a\nE 81a4 1 1 00"), "forged");
			writeFileSync(
				join(top, "sub", "inner.bin"),
				Buffer.from([0, 1, 2, 3, 4]),
			);
			symlinkSync("plain.txt", join(top, "link"));
			symlinkSync(".", join(top, "loop"));
			for (let i = 0; i < 12; i++)
				writeFileSync(join(top, "many", `f${i}`), "x");
		});
		afterAll(() => rmSync(top, { recursive: true, force: true }));

		it("lists a folder: a header, one line per entry with a hex name, and END", () => {
			const r = run("list", top);
			const lines = text(r.out).split("\n").slice(0, -1);
			expect(parseVolumeHeader(lines[0] ?? "")).toEqual({ kind: "list" });
			expect(lines.at(-1)).toBe("END");
			const listing = parseVolumeListing(lines.slice(1));
			const byName = Object.fromEntries(
				listing.entries.map((e) => [e.name, e]),
			);
			expect(Object.keys(byName).sort()).toEqual(
				[
					"-rf",
					"..dots",
					".hidden",
					"link",
					"loop",
					"many",
					"plain.txt",
					"sub",
				].sort(),
			);
			expect(byName["plain.txt"]).toMatchObject({ type: "file", size: 5 });
			expect(byName.sub?.type).toBe("dir");
			// links are listed as links, never followed
			expect(byName.link?.type).toBe("link");
			expect(byName.loop?.type).toBe("link");
		});

		it("a name with a line break is not shown, and cannot forge an entry line", () => {
			const r = run("list", top);
			const lines = text(r.out).split("\n");
			// the name travels as hex: no line of the output is the forged one
			expect(lines).not.toContain("E 81a4 1 1 00");
			expect(text(r.out)).toContain(hex("a\nE 81a4 1 1 00"));
			const listing = parseVolumeListing(lines.slice(1, -1));
			expect(listing.unshown).toBe(1);
		});

		it("stops at the entry limit and says so", () => {
			const r = run("list", join(top, "many"), 5);
			const lines = text(r.out).split("\n").slice(1, -1);
			expect(lines.filter((l) => l.startsWith("E "))).toHaveLength(5);
			expect(lines).toContain("TRUNCATED");
			expect(lines.at(-1)).toBe("END");
		});

		it("refuses a path through a link, and a link as the path", () => {
			expect(text(run("list", join(top, "loop")).out).trim()).toBe(
				"NEOVOL1 ERR LINK",
			);
			expect(text(run("list", join(top, "loop", "sub")).out).trim()).toBe(
				"NEOVOL1 ERR LINK",
			);
			expect(text(run("read", join(top, "link")).out).trim()).toBe(
				"NEOVOL1 ERR LINK",
			);
		});

		it("says what is wrong with a missing path, a file listed as a folder, a folder read as a file", () => {
			expect(text(run("list", join(top, "nope")).out).trim()).toBe(
				"NEOVOL1 ERR NOT_FOUND",
			);
			expect(text(run("list", join(top, "plain.txt")).out).trim()).toBe(
				"NEOVOL1 ERR NOT_DIR",
			);
			expect(text(run("read", join(top, "sub")).out).trim()).toBe(
				"NEOVOL1 ERR NOT_FILE",
			);
			expect(text(run("frobnicate", top).out).trim()).toBe(
				"NEOVOL1 ERR BAD_OP",
			);
		});

		it("reads a file: its size, then exactly its bytes (binary and empty files too)", () => {
			const inner = join(top, "sub", "inner.bin");
			const version = versionOf(inner);
			const bin = run("read", inner).out;
			const at = bin.indexOf(0x0a);
			const header = bin.subarray(0, at).toString("utf8");
			expect(header).toBe(`NEOVOL1 FILE 5 ${version.join(" ")}`);
			expect(parseVolumeHeader(header)).toEqual({
				kind: "file",
				size: 5,
				version: version.join("."),
			});
			expect([...bin.subarray(at + 1)]).toEqual([0, 1, 2, 3, 4]);
			writeFileSync(join(top, "empty"), "");
			const emptied = versionOf(join(top, "empty"));
			const empty = text(run("read", join(top, "empty")).out);
			expect(empty).toBe(`NEOVOL1 FILE 0 ${emptied.join(" ")}\n`);
		});

		it("a name that looks like an option or a command is only a name", () => {
			const version = versionOf(join(top, "-rf"));
			const dash = run("read", join(top, "-rf")).out;
			expect(dash.toString("utf8")).toBe(
				`NEOVOL1 FILE 4 ${version.join(" ")}\ndash`,
			);
		});
	},
);

// Also on macOS: `stat` is a stand-in on the PATH that asks the real one and then, as an app could at that very moment, renames
// another file over the one that is read. Whatever the header says must be of the bytes that follow it.
describe.skipIf(!["linux", "darwin"].includes(process.platform))(
	"VOLUME_READ_SCRIPT, while the file is replaced",
	() => {
		const asked =
			process.platform === "linux"
				? 'command -p stat "$@"'
				: `for last; do :; done
case "$last" in
/proc/self/fd/3) command -p stat -f '%z %m %c %i' <&3 ;;
*) command -p stat -f '%z %m %c %i' "$last" ;;
esac`;
		let top = "";
		beforeAll(() => {
			top = realpathSync(mkdtempSync(join(tmpdir(), "neo-volswap-")));
			mkdirSync(join(top, "bin"));
			writeFileSync(
				join(top, "bin", "stat"),
				`#!/bin/sh\n${asked} || exit 1\n[ ! -f "$SWAP" ] || mv "$SWAP" "$TARGET"\n`,
				{ mode: 0o755 },
			);
		});
		afterAll(() => rmSync(top, { recursive: true, force: true }));

		it.each([
			["read", "a longer file that was written in its place"],
			["read", "new"],
			["range", "a longer file that was written in its place"],
		])("%s sends the file its header is of (replaced by %j)", (op, newer) => {
			const target = join(top, "data");
			const swap = join(top, "next");
			writeFileSync(target, "old-bytes");
			writeFileSync(swap, newer);
			const r = spawnSync(
				"sh",
				["-c", VOLUME_READ_SCRIPT, "sh", op, target, "2000", "0", "100"],
				{
					env: {
						PATH: `${join(top, "bin")}:/usr/bin:/bin`,
						SWAP: swap,
						TARGET: target,
					},
				},
			);
			// the replacement did happen under the read
			expect(readFileSync(target, "utf8")).toBe(newer);
			const [header, body] = r.stdout.toString("utf8").split("\n");
			expect(header).toMatch(/^NEOVOL1 FILE 9 /);
			expect(body).toBe("old-bytes");
		});
	},
);
