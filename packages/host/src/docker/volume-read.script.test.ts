import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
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
// The same script runs in the restic image's busybox on a dev target (tests/integration-real/files-v2.test.ts); here it is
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
			const bin = run("read", join(top, "sub", "inner.bin")).out;
			const at = bin.indexOf(0x0a);
			expect(parseVolumeHeader(bin.subarray(0, at).toString("utf8"))).toEqual({
				kind: "file",
				size: 5,
			});
			expect([...bin.subarray(at + 1)]).toEqual([0, 1, 2, 3, 4]);
			writeFileSync(join(top, "empty"), "");
			const empty = text(run("read", join(top, "empty")).out);
			expect(empty).toBe("NEOVOL1 FILE 0\n");
		});

		it("a name that looks like an option or a command is only a name", () => {
			const dash = run("read", join(top, "-rf")).out;
			expect(dash.toString("utf8")).toBe("NEOVOL1 FILE 4\ndash");
		});
	},
);
