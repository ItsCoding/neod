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
import { type CheckDeps, checkFiles } from "./data-disk-check.js";

// The check of a disk whose files are to be kept. The ext4 part runs the real programs on image files (no device, no root).
// What a mount of the kernel does cannot be run without root: there `e2fsck -E journal_only` stands in for it, on an image whose
// journal is sound. xfs has no way to make a log to replay without a mount, so there it is the calls that are tested.

const E2FSCK = "/usr/sbin/e2fsck";
const DEBUGFS = "/usr/sbin/debugfs";
const MKFS = "/usr/sbin/mkfs.ext4";
const DUMPE2FS = "/usr/sbin/dumpe2fs";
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

/** The programs for real; `replay` is what the mount of the kernel would be, on the image the check was given. */
const real = (
	calls: string[] = [],
	replay: (disk: string) => boolean = (disk) =>
		sh(E2FSCK, ["-p", "-E", "journal_only", "--", disk]).status === 0,
): CheckDeps => {
	let disk = "";
	return {
		dumpe2fs: async (args) => {
			disk = args.at(-1) ?? "";
			const out = sh(DUMPE2FS, args);
			return { code: out.status, stdout: out.stdout };
		},
		e2fsck: async (args) => {
			calls.push(`e2fsck ${args.slice(0, -2).join(" ")}`);
			return { code: sh(E2FSCK, args).status };
		},
		xfsRepair: async () => {
			throw new Error("not an xfs disk");
		},
		replay: async () => {
			calls.push("replay");
			return replay(disk);
		},
	};
};

/** A disk pulled while its journal held a change of which only half had reached its place. */
const pulled = (): string => {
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
	return disk;
};

describe.skipIf(!existsSync(DEBUGFS))("the check of an ext4 disk", () => {
	it("passes a clean disk and only reads it", async () => {
		const disk = image("clean.img");
		const before = readFileSync(disk);
		const calls: string[] = [];
		expect(await checkFiles("ext4", disk, real(calls))).toBe("sound");
		expect(calls).toEqual(["e2fsck -fn"]);
		expect(readFileSync(disk).equals(before)).toBe(true);
	});

	it("finds a damaged file system whose superblock still says clean", async () => {
		const disk = image("damaged.img");
		writeFileSync(join(dir, "file"), "x");
		debugfs("damaged.img", ["write file kept", "clri kept"]);
		expect(await checkFiles("ext4", disk, real())).toBe("errors");
	});

	it("does not take a destroyed root folder for sound", async () => {
		const disk = image("wrecked.img");
		debugfs("wrecked.img", ["clri <2>"]);
		// e2fsck says more than "errors" here (exit 12): neod only says that it could not check.
		expect(await checkFiles("ext4", disk, real())).toBe("unchecked");
	});

	it("has a disk mounted once that was pulled with its journal half way to its place", async () => {
		const disk = pulled();
		copyFileSync(disk, join(dir, "unreplayed.img"));
		expect(sh(E2FSCK, ["-fn", "--", "unreplayed.img"]).status).not.toBe(0);
		const calls: string[] = [];

		expect(await checkFiles("ext4", disk, real(calls))).toBe("sound");
		expect(calls).toEqual(["replay", "e2fsck -fn"]);
	});

	it("has a disk mounted once on which a deleted file was still open, with a clean journal", async () => {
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
		const calls: string[] = [];

		expect(await checkFiles("ext4", disk, real(calls))).toBe("sound");
		expect(calls).toEqual(["replay", "e2fsck -fn"]);
	});

	it("leaves a disk with a damaged journal as it is", async () => {
		const disk = pulled();
		const at = /\(0(?:-\d+)?\):(\d+)/.exec(
			sh(DEBUGFS, ["-R", "stat <8>", "pulled.img"]).stdout,
		)?.[1];
		// The journal's own superblock: another size than the journal has.
		const fd = openSync(disk, "r+");
		const size = Buffer.alloc(4);
		size.writeUInt32BE(123);
		writeSync(fd, size, 0, 4, Number(at) * BLOCK + 16);
		closeSync(fd);
		const before = readFileSync(disk);
		const calls: string[] = [];

		// The kernel does not mount such a disk.
		expect(
			await checkFiles(
				"ext4",
				disk,
				real(calls, () => false),
			),
		).toBe("unfinished");
		expect(calls).toEqual(["replay"]);
		expect(readFileSync(disk).equals(before)).toBe(true);
	});

	it("does not check a disk that still has something open after the mount", async () => {
		const disk = pulled();
		const calls: string[] = [];
		expect(
			await checkFiles(
				"ext4",
				disk,
				real(calls, () => true),
			),
		).toBe("unfinished");
		expect(calls).toEqual(["replay"]);
	});

	it.each([
		[
			"says clean with errors",
			() => debugfs("bad.img", ["set_super_value state 3"]),
		],
		[
			"cannot be read",
			() => {
				const fd = openSync(join(dir, "bad.img"), "r+");
				writeSync(fd, Buffer.alloc(1024), 0, 1024, 1024);
				closeSync(fd);
			},
		],
	])("mounts and checks nothing when the superblock %s", async (_, spoil) => {
		const disk = image("bad.img");
		spoil();
		const calls: string[] = [];
		expect(await checkFiles("ext4", disk, real(calls))).toMatch(
			/^(errors|unchecked)$/,
		);
		expect(calls).toEqual([]);
	});

	/** Superblocks and `e2fsck` exits as given, one after the other. */
	const scripted = async (
		superblocks: { code?: number; features?: string; state?: string }[],
		e2fsck: number | null = 0,
	) => {
		let replayed = false;
		const verdict = await checkFiles("ext4", "/dev/sdb1", {
			dumpe2fs: async () => {
				const next = superblocks.shift() ?? {};
				return {
					code: next.code ?? 0,
					stdout: `Filesystem features:      ${next.features ?? "has_journal"}\nFilesystem state:         ${next.state ?? "clean"}\n`,
				};
			},
			e2fsck: async () => ({ code: e2fsck }),
			xfsRepair: async () => {
				throw new Error("not an xfs disk");
			},
			replay: async () => {
				replayed = true;
				return true;
			},
		});
		return { verdict, replayed };
	};
	const OPEN = { features: "has_journal needs_recovery" };

	it.each([
		["e2fsck says errors", [{}], 4, "errors"],
		["e2fsck was killed", [{}], null, "unchecked"],
		["e2fsck could not work", [{}], 8, "unchecked"],
		["e2fsck says more than errors", [{}], 12, "unchecked"],
		["the superblock could not be read", [{ code: 1 }], 0, "unchecked"],
		[
			"e2fsck was killed after a replay",
			[OPEN, {}],
			null,
			"unchecked-finished",
		],
		[
			"the superblock is gone after a replay",
			[OPEN, { code: 1 }],
			0,
			"unchecked-finished",
		],
		[
			"errors show only after the replay",
			[OPEN, { state: "clean with errors" }],
			0,
			"errors",
		],
		["e2fsck says errors after a replay", [OPEN, {}], 4, "errors"],
	])("when %s", async (_, superblocks, code, verdict) => {
		expect((await scripted(superblocks, code)).verdict).toBe(verdict);
	});

	it("has a disk with entries in its orphan file mounted first", async () => {
		expect(
			await scripted([{ features: "has_journal orphan_present" }, {}]),
		).toEqual({ verdict: "sound", replayed: true });
	});
});

describe("the check of an xfs disk", () => {
	const ALERT =
		"ALERT: The filesystem has valuable metadata changes in a log which is being\nignored because the -n option was used.";
	const run = async (
		answers: { code: number; warnings?: string }[],
		replayed = true,
	) => {
		const calls: string[] = [];
		const verdict = await checkFiles("xfs", "/dev/sdb1", {
			dumpe2fs: async () => {
				throw new Error("not an ext4 disk");
			},
			e2fsck: async () => {
				throw new Error("not an ext4 disk");
			},
			xfsRepair: async (args) => {
				calls.push(`repair ${args.join(" ")}`);
				const next = answers.shift();
				return { code: next?.code ?? 0, warnings: next?.warnings ?? "" };
			},
			replay: async () => {
				calls.push("replay");
				return replayed;
			},
		});
		return { verdict, calls };
	};

	it("reads only when nothing is wrong", async () => {
		expect(await run([{ code: 0 }])).toEqual({
			verdict: "sound",
			calls: ["repair -n -- /dev/sdb1"],
		});
	});

	it("replays a log that was not replayed, and checks again", async () => {
		const out = await run([{ code: 1, warnings: ALERT }, { code: 0 }]);
		expect(out.verdict).toBe("sound");
		expect(out.calls).toEqual([
			"repair -n -- /dev/sdb1",
			"replay",
			"repair -n -- /dev/sdb1",
		]);
	});

	it("does not call a disk damaged before it was mounted once, whatever the warning says", async () => {
		expect(await run([{ code: 1, warnings: "bad" }, { code: 0 }])).toEqual({
			verdict: "sound",
			calls: ["repair -n -- /dev/sdb1", "replay", "repair -n -- /dev/sdb1"],
		});
	});

	it.each([
		[
			"errors are left after the replay",
			[
				[1, ALERT],
				[1, "bad"],
			],
			true,
			3,
			"errors",
		],
		[
			"errors are left after the mount of a disk that warned of no log",
			[
				[1, "bad"],
				[1, "bad"],
			],
			true,
			3,
			"errors",
		],
		["the replay fails", [[1, ALERT]], false, 2, "unfinished"],
		[
			"a mount fails with no warning of a log",
			[[1, "bad"]],
			false,
			2,
			"unfinished",
		],
		["it could not work", [[2, ALERT]], true, 1, "unchecked"],
		[
			"it could not work after the replay",
			[
				[1, ALERT],
				[2, ""],
			],
			true,
			3,
			"unchecked-finished",
		],
		[
			"the log is still there after the replay",
			[
				[1, ALERT],
				[1, ALERT],
			],
			true,
			3,
			"unchecked-finished",
		],
	] as [string, [number, string][], boolean, number, string][])(
		"refuses when %s",
		async (_, answers, replayed, calls, verdict) => {
			const out = await run(
				answers.map(([code, warnings]) => ({ code, warnings })),
				replayed,
			);
			expect(out.verdict).toBe(verdict);
			expect(out.calls).toHaveLength(calls);
		},
	);
});
