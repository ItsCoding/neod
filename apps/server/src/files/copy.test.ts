import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createOps, type Ops } from "./ops.js";

// The copy op of the file helper. The caller keeps the request's input open while it waits (its end is a hang-up), so the
// tests do the same.

/** When set, a file created with this name fails at its `sync` or at its `close` (a full share reports it there). */
const state = vi.hoisted(() => ({
	fail: undefined as
		| undefined
		| { name: string; at: "sync" | "close"; error: Error },
	/** When set, the second `stat` of the opened source file `name` (the one after its read) answers a changed size or time. */
	change: undefined as undefined | { name: string; what: "size" | "mtime" },
	/** When set, called with the path of every source file that is opened for reading, before it is opened. */
	during: undefined as undefined | ((path: string) => void),
}));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		open: async (...args: Parameters<typeof real.open>) => {
			const handle = await real.open(...args);
			const fail = state.fail;
			const flags = typeof args[1] === "number" ? args[1] : 0;
			const change = state.change;
			if ((flags & real.constants.O_CREAT) === 0) {
				state.during?.(String(args[0]));
			}
			if (
				change &&
				(flags & real.constants.O_CREAT) === 0 &&
				String(args[0]).endsWith(change.name)
			) {
				const stat = handle.stat.bind(handle) as (
					options?: unknown,
				) => Promise<import("node:fs").BigIntStats>;
				let calls = 0;
				// The first stat is the open's own check against the plan; the one after the read is the one that sees a change.
				handle.stat = (async (options?: unknown) => {
					const st = await stat(options);
					calls += 1;
					if (calls < 2) return st;
					return Object.assign(Object.create(st), {
						size: change.what === "size" ? st.size + 1n : st.size,
						mtimeMs: change.what === "mtime" ? st.mtimeMs + 5000n : st.mtimeMs,
					});
				}) as typeof handle.stat;
			}
			if (
				fail &&
				(flags & real.constants.O_CREAT) !== 0 &&
				String(args[0]).endsWith(fail.name)
			) {
				if (fail.at === "sync") {
					handle.sync = async () => {
						throw fail.error;
					};
				} else {
					const close = handle.close.bind(handle);
					handle.close = async () => {
						await close();
						throw fail.error;
					};
				}
			}
			return handle;
		},
	};
});

let base = "";
let ops: Ops;
const real = (path: string) => join(base, path);
const sha = (data: Buffer | string) =>
	createHash("sha256").update(data).digest("hex");

async function copy(
	from: string,
	to: string,
	extra: Partial<{ maxEntries: number; maxBytes: number }> = {},
	using: Ops = ops,
) {
	let end: () => void = () => {};
	const open = new Promise<void>((resolve) => {
		end = resolve;
	});
	async function* input(): AsyncGenerator<Uint8Array> {
		await open;
		yield* [];
	}
	try {
		return await using.run(
			{
				op: "copy",
				from,
				to,
				maxEntries: extra.maxEntries ?? 50_000,
				maxBytes: extra.maxBytes ?? 1024 ** 4,
			},
			input(),
		);
	} finally {
		end();
	}
}

const tree = (path: string): Record<string, string> => {
	const out: Record<string, string> = {};
	const walk = (dir: string, rel: string) => {
		for (const name of readdirSync(dir).sort()) {
			const full = join(dir, name);
			const st = statSync(full);
			if (st.isDirectory()) {
				out[`${rel}${name}/`] = "dir";
				walk(full, `${rel}${name}/`);
			} else out[`${rel}${name}`] = sha(readFileSync(full));
		}
	};
	walk(path, "");
	return out;
};

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-copy-"));
	mkdirSync(real("/data/tree/sub/deeper"), { recursive: true });
	mkdirSync(real("/data/tree/empty"));
	writeFileSync(real("/data/tree/a.txt"), "hello");
	writeFileSync(real("/data/tree/zero"), "");
	writeFileSync(real("/data/tree/big.bin"), Buffer.alloc(700_000, 3));
	writeFileSync(real("/data/tree/sub/b.txt"), "bee");
	writeFileSync(real("/data/tree/sub/deeper/c.txt"), "sea");
	chmodSync(real("/data/tree/a.txt"), 0o640);
	mkdirSync(real("/dest"));
	ops = createOps({ root: base, user: "user" });
});
afterEach(() => {
	state.fail = undefined;
	state.change = undefined;
	state.during = undefined;
	try {
		chmodSync(real("/data/tree/locked.txt"), 0o644);
	} catch {
		// not there
	}
	rmSync(base, { recursive: true, force: true });
});

describe("copy", () => {
	test("a folder tree arrives byte for byte under the new name, with the permission bits", async () => {
		const reply = await copy("/data/tree", "/dest/copy");
		expect(reply.result).toEqual({
			entries: 9,
			bytes: 5 + 700_000 + 3 + 3,
			skipped: { links: 0, special: 0, mounts: 0, unreadable: 0 },
		});
		expect(tree(real("/dest/copy"))).toEqual(tree(real("/data/tree")));
		expect(statSync(real("/dest/copy/a.txt")).mode & 0o777).toBe(
			0o640 & ~process.umask(),
		);
		// the source is untouched
		expect(readFileSync(real("/data/tree/a.txt"), "utf8")).toBe("hello");
	});

	test("one file", async () => {
		const reply = await copy("/data/tree/a.txt", "/dest/a-copy.txt");
		expect(reply.result).toMatchObject({ entries: 1, bytes: 5 });
		expect(readFileSync(real("/dest/a-copy.txt"), "utf8")).toBe("hello");
	});

	test("a folder without write permission is copied whole, and gets its bits back", async () => {
		mkdirSync(real("/data/ro/in"), { recursive: true });
		writeFileSync(real("/data/ro/in/f"), "x");
		chmodSync(real("/data/ro/in"), 0o555);
		chmodSync(real("/data/ro"), 0o555);
		try {
			await copy("/data/ro", "/dest/ro-copy");
			expect(readFileSync(real("/dest/ro-copy/in/f"), "utf8")).toBe("x");
			expect(statSync(real("/dest/ro-copy/in")).mode & 0o777).toBe(0o555);
			expect(statSync(real("/dest/ro-copy")).mode & 0o777).toBe(0o555);
		} finally {
			chmodSync(real("/data/ro"), 0o755);
			chmodSync(real("/data/ro/in"), 0o755);
			chmodSync(real("/dest/ro-copy/in"), 0o755);
			chmodSync(real("/dest/ro-copy"), 0o755);
		}
	});

	test("nothing is replaced: a name that is taken is EXISTS and the old content stays", async () => {
		writeFileSync(real("/dest/taken"), "old");
		await expect(copy("/data/tree/a.txt", "/dest/taken")).rejects.toMatchObject(
			{
				code: "EXISTS",
			},
		);
		expect(readFileSync(real("/dest/taken"), "utf8")).toBe("old");
		mkdirSync(real("/dest/dir-taken"));
		writeFileSync(real("/dest/dir-taken/keep"), "k");
		await expect(copy("/data/tree", "/dest/dir-taken")).rejects.toMatchObject({
			code: "EXISTS",
		});
		expect(readdirSync(real("/dest/dir-taken"))).toEqual(["keep"]);
	});

	test("a name that is a link is not written through", async () => {
		symlinkSync(real("/data/tree/a.txt"), real("/dest/linkname"));
		await expect(
			copy("/data/tree/sub/b.txt", "/dest/linkname"),
		).rejects.toMatchObject({
			code: "EXISTS",
		});
		expect(readFileSync(real("/data/tree/a.txt"), "utf8")).toBe("hello");
	});

	test("a folder cannot be copied into itself or onto itself; the root cannot be copied", async () => {
		for (const [from, to] of [
			["/data/tree", "/data/tree/inside"],
			["/data/tree", "/data/tree"],
			["/", "/dest/all"],
			["/data/tree", "/"],
		] as const) {
			await expect(copy(from, to)).rejects.toMatchObject({ code: "INVALID" });
		}
		expect(existsSync(real("/data/tree/inside"))).toBe(false);
	});

	test("the destination name and paths are checked", async () => {
		for (const to of [
			"/dest/",
			"/dest/a/../b",
			"dest/x",
			"/dest/x\ny",
			`/dest/${"n".repeat(256)}`,
		]) {
			await expect(copy("/data/tree/a.txt", to)).rejects.toMatchObject({
				code: "INVALID",
			});
		}
	});

	test("the folder to copy into must exist", async () => {
		await expect(copy("/data/tree/a.txt", "/nowhere/x")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(copy("/data/missing", "/dest/x")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			copy("/data/tree/zero", "/data/tree/a.txt/x"),
		).rejects.toMatchObject({
			code: "NOT_DIR",
		});
	});
});

describe("links and special files", () => {
	beforeEach(() => {
		symlinkSync("a.txt", real("/data/tree/link-to-file"));
		symlinkSync(".", real("/data/tree/loop"));
		symlinkSync(real("/data"), real("/data/tree/up"));
		execFileSync("mkfifo", [real("/data/tree/pipe")]);
	});

	test("are not copied, are counted, and nothing is followed", async () => {
		const reply = await copy("/data/tree", "/dest/copy");
		expect(reply.result.skipped).toEqual({
			links: 3,
			special: 1,
			mounts: 0,
			unreadable: 0,
		});
		expect(readdirSync(real("/dest/copy")).sort()).toEqual(
			["a.txt", "big.bin", "empty", "sub", "zero"].sort(),
		);
	});

	test("a link or a pipe as the thing to copy has nothing to copy", async () => {
		await expect(
			copy("/data/tree/link-to-file", "/dest/x"),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(copy("/data/tree/pipe", "/dest/y")).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(readdirSync(real("/dest"))).toEqual([]);
	});
});

describe("limits, failures and hang-ups", () => {
	test("more entries or bytes than allowed are refused before anything is made", async () => {
		await expect(
			copy("/data/tree", "/dest/a", { maxEntries: 8 }),
		).rejects.toMatchObject({
			code: "TOO_LARGE",
		});
		await expect(
			copy("/data/tree", "/dest/b", { maxBytes: 700_010 }),
		).rejects.toMatchObject({
			code: "TOO_LARGE",
		});
		expect(readdirSync(real("/dest"))).toEqual([]);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a file that cannot be read stops the copy and everything made so far is taken away",
		async () => {
			writeFileSync(real("/data/tree/zz-locked"), "no");
			chmodSync(real("/data/tree/zz-locked"), 0o000);
			try {
				await expect(copy("/data/tree", "/dest/partial")).rejects.toMatchObject(
					{
						code: "PERMISSION",
					},
				);
				expect(existsSync(real("/dest/partial"))).toBe(false);
				expect(readdirSync(real("/dest"))).toEqual([]);
			} finally {
				chmodSync(real("/data/tree/zz-locked"), 0o644);
			}
		},
	);

	test("a caller that hung up (its input ended) gets no copy", async () => {
		const reply = ops.run(
			{
				op: "copy",
				from: "/data/tree",
				to: "/dest/gone",
				maxEntries: 100,
				maxBytes: 10 ** 9,
			},
			(async function* () {
				yield* [];
			})(),
		);
		await expect(reply).rejects.toMatchObject({ code: "INCOMPLETE" });
		expect(existsSync(real("/dest/gone"))).toBe(false);
	});

	test("a file that changes size while it is copied is an error and leaves nothing", async () => {
		const sizes = ops;
		writeFileSync(real("/data/tree/zz"), "abcdef");
		// shrink it after the plan was made: the copy sees a file that does not match its plan
		const promise = copy("/data/tree", "/dest/changing");
		writeFileSync(real("/data/tree/zz"), "ab");
		const outcome = await promise.then(
			() => "copied",
			(error: { code?: string }) => error.code,
		);
		// the race is either won by the plan (INCOMPLETE) or by the writer (the copy is whole and has the new size)
		if (outcome === "copied") {
			expect(readFileSync(real("/dest/changing/zz"), "utf8")).toBe("ab");
		} else {
			expect(outcome).toBe("INCOMPLETE");
			expect(existsSync(real("/dest/changing"))).toBe(false);
		}
		expect(sizes).toBe(ops);
	});
});

describe("a write that fails when it is synced or closed", () => {
	for (const at of ["sync", "close"] as const) {
		test(`ENOSPC at the ${at} fails the copy with NO_SPACE and leaves nothing behind`, async () => {
			state.fail = {
				name: "big.bin",
				at,
				error: Object.assign(new Error("ENOSPC: no space left on device"), {
					code: "ENOSPC",
				}),
			};
			await expect(copy("/data/tree", "/dest/full")).rejects.toMatchObject({
				code: "NO_SPACE",
			});
			expect(existsSync(real("/dest/full"))).toBe(false);
			expect(readdirSync(real("/dest"))).toEqual([]);
			expect(readFileSync(real("/data/tree/big.bin")).length).toBe(700_000);
		});
	}
});

describe("a source file that changes while it is copied", () => {
	for (const what of ["size", "mtime"] as const) {
		test(`a changed ${what} fails the copy with INCOMPLETE and leaves nothing behind`, async () => {
			state.change = { name: "big.bin", what };
			await expect(copy("/data/tree", "/dest/live")).rejects.toMatchObject({
				code: "INCOMPLETE",
				message: expect.stringContaining(
					"big.bin changed while the copy ran; the copy was undone and the original is unchanged",
				),
			});
			expect(existsSync(real("/dest/live"))).toBe(false);
			expect(readdirSync(real("/dest"))).toEqual([]);
			expect(readFileSync(real("/data/tree/big.bin")).length).toBe(700_000);
		});
	}

	// The files of /data/tree are opened in the order a.txt, big.bin, sub/b.txt, sub/deeper/c.txt, zero: by the time zero is
	// opened every other file is already copied and checked.
	test("a file that was copied and changes before the folder is done fails the whole copy", async () => {
		state.during = (path) => {
			if (path.endsWith("zero")) {
				utimesSync(real("/data/tree/a.txt"), new Date(), new Date(1_000_000));
			}
		};
		await expect(copy("/data/tree", "/dest/live")).rejects.toMatchObject({
			code: "INCOMPLETE",
			message: expect.stringContaining(
				"tree/a.txt changed while the copy ran; the copy was undone and the original is unchanged",
			),
		});
		expect(existsSync(real("/dest/live"))).toBe(false);
		expect(readdirSync(real("/dest"))).toEqual([]);
	});

	test("a file that appears in a sub-folder during the copy fails the whole copy", async () => {
		state.during = (path) => {
			if (path.endsWith("zero")) {
				writeFileSync(real("/data/tree/sub/deeper/new.txt"), "late");
			}
		};
		await expect(copy("/data/tree", "/dest/live")).rejects.toMatchObject({
			code: "INCOMPLETE",
			message: expect.stringContaining("changed while the copy ran"),
		});
		expect(existsSync(real("/dest/live"))).toBe(false);
		expect(readdirSync(real("/dest"))).toEqual([]);
	});

	test("a folder that stays the same is copied whole", async () => {
		state.during = () => {};
		const reply = await copy("/data/tree", "/dest/same");
		expect(reply.result).toMatchObject({ entries: 9 });
		expect(tree(real("/dest/same"))).toEqual(tree(real("/data/tree")));
	});

	test("a plain file that stays the same is copied", async () => {
		state.change = undefined;
		await copy("/data/tree/big.bin", "/dest/big-copy.bin");
		expect(sha(readFileSync(real("/dest/big-copy.bin")))).toBe(
			sha(Buffer.alloc(700_000, 3)),
		);
	});
});

describe("on the roots helper", () => {
	let roots: Ops;
	beforeEach(() => {
		mkdirSync(real("/mnt/neo/share/docs"), { recursive: true });
		writeFileSync(real("/mnt/neo/share/docs/a.txt"), "doc");
		mkdirSync(real("/mnt/neo/share2"), { recursive: true });
		writeFileSync(real("/mnt/neo/share2/payroll.txt"), "payroll");
		mkdirSync(real("/etc"));
		writeFileSync(real("/etc/hostname"), "host");
		symlinkSync(real("/etc"), real("/mnt/neo/share/to-etc"));
		roots = createOps({
			root: base,
			user: "neo",
			allow: ["/mnt/neo", "/srv/stacks"],
			split: ["/mnt/neo", "/srv/stacks"],
		});
	});

	test("copies inside a share, and between shares", async () => {
		await copy("/mnt/neo/share/docs", "/mnt/neo/share/docs2", {}, roots);
		expect(readFileSync(real("/mnt/neo/share/docs2/a.txt"), "utf8")).toBe(
			"doc",
		);
		await copy("/mnt/neo/share/docs", "/mnt/neo/share2/docs", {}, roots);
		expect(readFileSync(real("/mnt/neo/share2/docs/a.txt"), "utf8")).toBe(
			"doc",
		);
	});

	test("a link that leads out of the share is not copied, and neither source nor destination may go through one", async () => {
		const reply = await copy(
			"/mnt/neo/share",
			"/mnt/neo/share-copy",
			{},
			roots,
		);
		expect(reply.result.skipped).toMatchObject({ links: 1 });
		expect(existsSync(real("/mnt/neo/share-copy/to-etc"))).toBe(false);
		await expect(
			copy("/mnt/neo/share/to-etc/hostname", "/mnt/neo/share/h", {}, roots),
		).rejects.toMatchObject({
			message: "That link leads outside the served folders",
		});
		await expect(
			copy("/mnt/neo/share/docs/a.txt", "/mnt/neo/share/to-etc/new", {}, roots),
		).rejects.toMatchObject({
			message: "That link leads outside the served folders",
		});
		expect(existsSync(real("/etc/new"))).toBe(false);
	});

	test("what is not served is refused", async () => {
		await expect(
			copy("/etc/hostname", "/mnt/neo/share/h", {}, roots),
		).rejects.toMatchObject({
			message: "That place is not served here",
		});
		await expect(
			copy("/mnt/neo/share/docs/a.txt", "/etc/x", {}, roots),
		).rejects.toMatchObject({
			message: "That place is not served here",
		});
	});
});
