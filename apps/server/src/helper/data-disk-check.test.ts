import { spawnSync } from "node:child_process";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CheckDeps, filesAreSound } from "./data-disk-check.js";

// The check of a disk whose files are to be kept. The ext4 part runs the real programs on image files (no device, no root);
// xfs has no way to make a log to replay without a mount, so there it is the calls that are tested.

const E2FSCK = "/usr/sbin/e2fsck";
const DEBUGFS = "/usr/sbin/debugfs";
const MKFS = "/usr/sbin/mkfs.ext4";
const BLOCK = 4096;

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-check-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const sh = (file: string, args: string[]) =>
	spawnSync(file, args, { encoding: "utf8", cwd: dir });
const debugfs = (image: string, commands: string[]) => {
	writeFileSync(join(dir, "commands"), `${commands.join("\n")}\n`);
	sh(DEBUGFS, ["-w", "-f", "commands", image]);
};
const image = (name: string): string => {
	sh(MKFS, ["-q", "-F", "-b", String(BLOCK), name, "16M"]);
	return join(dir, name);
};

const real = (calls: string[][] = []): CheckDeps => ({
	e2fsck: async (args) => {
		calls.push(args);
		return { code: sh(E2FSCK, args).status };
	},
	xfsRepair: async () => {
		throw new Error("not an xfs disk");
	},
	replayXfs: async () => {
		throw new Error("not an xfs disk");
	},
});

describe.skipIf(!existsSync(DEBUGFS))("the check of an ext4 disk", () => {
	it("passes a clean disk", async () => {
		const disk = image("clean.img");
		const calls: string[][] = [];
		expect(await filesAreSound("ext4", disk, real(calls))).toBe(true);
		expect(calls).toEqual([
			["-p", "-E", "journal_only", "--", disk],
			["-fn", "--", disk],
		]);
	});

	it("finds a wrecked file system whose superblock still says clean", async () => {
		const disk = image("wrecked.img");
		debugfs("wrecked.img", ["clri <2>"]);
		expect(await filesAreSound("ext4", disk, real())).toBe(false);
	});

	it("passes a disk pulled while its journal was half way to its place", async () => {
		const before = image("before.img");
		const after = join(dir, "after.img");
		copyFileSync(before, after);
		debugfs("after.img", ["mkdir d1", "mkdir d2", "mkdir d1/d3"]);
		const a = readFileSync(before);
		const b = readFileSync(after);
		const block = (buffer: Buffer, i: number) =>
			buffer.subarray(i * BLOCK, (i + 1) * BLOCK);
		const changed: number[] = [];
		for (let i = 1; i < a.length / BLOCK; i += 1)
			if (!block(a, i).equals(block(b, i))) changed.push(i);
		// All of the change is in the journal, half of it has reached its place.
		const disk = join(dir, "pulled.img");
		copyFileSync(before, disk);
		writeFileSync(
			join(dir, "data"),
			Buffer.concat(changed.map((i) => block(b, i))),
		);
		debugfs("pulled.img", [
			"journal_open",
			`journal_write -b ${changed.join(",")} data`,
			"journal_close",
		]);
		const fd = openSync(disk, "r+");
		for (const i of changed.filter((_, n) => n % 2 === 0))
			writeSync(fd, block(b, i), 0, BLOCK, i * BLOCK);
		closeSync(fd);
		copyFileSync(disk, join(dir, "unreplayed.img"));
		expect(sh(E2FSCK, ["-fn", "--", "unreplayed.img"]).status).not.toBe(0);

		expect(await filesAreSound("ext4", disk, real())).toBe(true);
	});

	it("passes a disk pulled while a deleted file was still open, with a clean journal", async () => {
		const disk = image("orphan.img");
		writeFileSync(join(dir, "file"), "x".repeat(9000));
		debugfs("orphan.img", ["write file gone"]);
		const inode = /Inode:\s+(\d+)/.exec(
			sh(DEBUGFS, ["-R", "stat gone", "orphan.img"]).stdout,
		)?.[1];
		debugfs("orphan.img", [
			`set_inode_field <${inode}> links_count 0`,
			`set_inode_field <${inode}> dtime 0`,
			"unlink gone",
			`set_super_value last_orphan ${inode}`,
		]);
		copyFileSync(disk, join(dir, "untouched.img"));
		expect(sh(E2FSCK, ["-fn", "--", "untouched.img"]).status).not.toBe(0);

		expect(await filesAreSound("ext4", disk, real())).toBe(true);
	});

	it("stops when the journal cannot be replayed", async () => {
		const calls: string[][] = [];
		const deps: CheckDeps = {
			...real(),
			e2fsck: async (args) => {
				calls.push(args);
				return { code: 8 };
			},
		};
		expect(await filesAreSound("ext4", "/dev/sdb1", deps)).toBe(false);
		expect(calls).toHaveLength(1);
	});
});

describe("the check of an xfs disk", () => {
	const ALERT =
		"ALERT: The filesystem has valuable metadata changes in a log which is being\nignored because the -n option was used.";
	const run = async (
		answers: { code: number; stdout?: string }[],
		replayed = true,
	) => {
		const calls: string[] = [];
		const sound = await filesAreSound("xfs", "/dev/sdb1", {
			e2fsck: async () => {
				throw new Error("not an ext4 disk");
			},
			xfsRepair: async (args) => {
				calls.push(`repair ${args.join(" ")}`);
				const next = answers.shift();
				return { code: next?.code ?? 0, stdout: next?.stdout ?? "" };
			},
			replayXfs: async () => {
				calls.push("replay");
				return replayed;
			},
		});
		return { sound, calls };
	};

	it("reads only when nothing is wrong", async () => {
		expect(await run([{ code: 0 }])).toEqual({
			sound: true,
			calls: ["repair -n -- /dev/sdb1"],
		});
	});

	it("replays a log that was not replayed, and checks again", async () => {
		const out = await run([{ code: 1, stdout: ALERT }, { code: 0 }]);
		expect(out.sound).toBe(true);
		expect(out.calls).toEqual([
			"repair -n -- /dev/sdb1",
			"replay",
			"repair -n -- /dev/sdb1",
		]);
	});

	it.each([
		["errors are left after the replay", [ALERT, "bad"], true, 3],
		["the replay fails", [ALERT], false, 2],
	])("refuses when %s", async (_, outputs, replayed, calls) => {
		const out = await run(
			outputs.map((stdout) => ({ code: 1, stdout })),
			replayed,
		);
		expect(out.sound).toBe(false);
		expect(out.calls).toHaveLength(calls);
	});

	it("does not mount a disk with errors that are no log to replay, nor one it could not check", async () => {
		for (const answer of [
			{ code: 1, stdout: "bad" },
			{ code: 2, stdout: ALERT },
		]) {
			const out = await run([answer]);
			expect(out.sound).toBe(false);
			expect(out.calls).toHaveLength(1);
		}
	});
});
