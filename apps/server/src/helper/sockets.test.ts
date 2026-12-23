import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_OPS, PROC_SOCKETS_MAX } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { plantProcess } from "../../../../tests/support/share-files-proc.js";

// `proc.sockets` runs as root with CAP_SYS_PTRACE. It may list the processes, read their fd links and, of a process
// that holds an asked socket, `stat`: nothing a link points to, so no share and no NAS is ever touched.
const touched: string[] = [];
let before: (path: string) => void = () => {};
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const wrapped: Record<string, unknown> = { ...real };
	for (const [key, value] of Object.entries(real)) {
		if (typeof value !== "function") continue;
		wrapped[key] = (...args: unknown[]) => {
			if (typeof args[0] === "string") {
				touched.push(args[0]);
				before(args[0]);
			}
			return (value as (...a: unknown[]) => unknown)(...args);
		};
	}
	return { ...wrapped, default: wrapped };
});

const { createSocketsModule, defaultSocketsDeps } = await import(
	"./sockets.js"
);

let procRoot: string;
beforeEach(() => {
	procRoot = mkdtempSync(join(tmpdir(), "neo-helper-sockets-"));
	touched.length = 0;
});
afterEach(() => {
	before = () => {};
	rmSync(procRoot, { recursive: true, force: true });
});

const module = (over: Partial<ReturnType<typeof defaultSocketsDeps>> = {}) =>
	createSocketsModule({ ...defaultSocketsDeps(), procRoot, ...over }).ops[
		"proc.sockets"
	];
const limits = (over: object) => ({
	limits: { ...defaultSocketsDeps().limits, ...over },
});
const socket = (inode: number) => `socket:[${inode}]`;

describe("proc.sockets", () => {
	test("names the process of each asked socket and says nothing of any other", async () => {
		plantProcess(procRoot, {
			pid: 7,
			start: 700,
			fds: { 3: socket(11), 4: socket(12), 5: "/mnt/neo/photos/a" },
		});
		plantProcess(procRoot, {
			pid: 8,
			start: 800,
			fds: { 0: "pipe:[11]", 3: socket(13) },
		});
		const out = await module()({ inodes: [11, 13, 99] });
		expect(out).toEqual({
			found: [
				{ inode: 11, pid: 7, startTime: 700 },
				{ inode: 13, pid: 8, startTime: 800 },
			],
			truncated: false,
		});
		expect(HELPER_OPS["proc.sockets"].result.parse(out)).toEqual(out);
	});

	test("a socket two processes hold is the one's that started last", async () => {
		plantProcess(procRoot, { pid: 40, start: 500, fds: { 3: socket(11) } });
		plantProcess(procRoot, { pid: 9, start: 900, fds: { 7: socket(11) } });
		plantProcess(procRoot, { pid: 10, start: 900, fds: { 3: socket(11) } });
		expect((await module()({ inodes: [11] })).found).toEqual([
			{ inode: 11, pid: 10, startTime: 900 },
		]);
	});

	test("lists only the processes, reads only fd links and the stat of a holder, nothing they point to", async () => {
		plantProcess(procRoot, {
			pid: 7,
			start: 700,
			fds: { 3: socket(11), 4: "/mnt/neo/photos/a" },
		});
		plantProcess(procRoot, { pid: 8, fds: { 3: "/mnt/neo/photos/b" } });
		await module()({ inodes: [11] });
		const allowed = new RegExp(`^${procRoot}(/\\d+/(fd(/\\d+)?|stat))?$`);
		expect(touched.filter((p) => !allowed.test(p))).toEqual([]);
		expect(touched.filter((p) => p.endsWith("/stat"))).toEqual([
			join(procRoot, "7", "stat"),
		]);
	});

	test("leaves out a socket that is no longer where it was when its process was identified", async () => {
		plantProcess(procRoot, { pid: 7, start: 700, fds: { 3: socket(11) } });
		before = (path) => {
			if (!path.endsWith("/7/stat")) return;
			before = () => {};
			rmSync(join(procRoot, "7", "fd", "3"));
		};
		expect(await module()({ inodes: [11] })).toEqual({
			found: [],
			truncated: false,
		});
	});

	test("passes over a process that ended or cannot be read", async () => {
		mkdirSync(join(procRoot, "5"));
		plantProcess(procRoot, { pid: 6, fds: { 3: socket(11) } });
		writeFileSync(join(procRoot, "6", "stat"), "nonsense");
		plantProcess(procRoot, { pid: 7, start: 700, fds: { 3: socket(12) } });
		expect((await module()({ inodes: [11, 12] })).found).toEqual([
			{ inode: 12, pid: 7, startTime: 700 },
		]);
	});

	test("says truncated when the time is up, and when there are more links than it reads", async () => {
		plantProcess(procRoot, {
			pid: 7,
			fds: { 3: socket(11), 4: socket(12), 5: socket(13) },
		});
		let now = 0;
		const slow = module({ monotonic: () => (now += 1500) });
		expect(await slow({ inodes: [11] })).toEqual({
			found: [],
			truncated: true,
		});
		const few = module(limits({ procSocketsMaxLinks: 2 }));
		const out = await few({ inodes: [11, 12, 13] });
		expect(out.truncated).toBe(true);
		expect(out.found).toHaveLength(2);
	});

	test("says truncated when there are more processes than it examines", async () => {
		plantProcess(procRoot, { pid: 7, fds: { 3: socket(11) } });
		plantProcess(procRoot, { pid: 8, fds: { 3: socket(12) } });
		const out = await module(limits({ procMaxExamined: 1 }))({
			inodes: [11, 12],
		});
		expect(out).toMatchObject({ truncated: true, found: [{ pid: 7 }] });
	});

	test("looks once at a time", async () => {
		plantProcess(procRoot, { pid: 7, fds: { 3: socket(11) } });
		const look = module();
		const first = look({ inodes: [11] });
		await expect(look({ inodes: [11] })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect((await first).found).toHaveLength(1);
		// and again when that one is done
		expect((await look({ inodes: [11] })).found).toHaveLength(1);
	});

	test("takes socket numbers only, at least one and at most 2,048", () => {
		const args = HELPER_OPS["proc.sockets"].args;
		const many = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
		expect(args.safeParse({ inodes: many(PROC_SOCKETS_MAX) }).success).toBe(
			true,
		);
		for (const bad of [
			{ inodes: [] },
			{ inodes: many(PROC_SOCKETS_MAX + 1) },
			{ inodes: [0] },
			{ inodes: [1.5] },
			{ inodes: [2 ** 32] },
			{ inodes: ["1"] },
			{ inodes: [1], path: "/proc" },
		])
			expect(args.safeParse(bad).success).toBe(false);
	});

	test("an error says nothing about the host's files", async () => {
		const gone = module({ procRoot: join(procRoot, "nothing") });
		await expect(gone({ inodes: [11] })).rejects.toMatchObject({
			message: "The sockets could not be looked up",
		});
	});
});
