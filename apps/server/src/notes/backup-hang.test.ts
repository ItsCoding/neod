import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { driver, turns, until } from "../../test/hang.js";
import { type BackupWriter, createBackupWriter } from "./backup.js";
import type { NoteTreeNode } from "./ports.js";

// A hung share never answers a call, or answers after its deadline. The calls that hang are held back by hand here, and the
// deadline is a fake timer that passes when the test says so, never because the machine was slow: no real clock decides
// anything in this file.
const hooks = vi.hoisted(() => ({
	open: null as null | ((path: string, ...rest: unknown[]) => Promise<unknown>),
	readFile: null as
		| null
		| ((path: string, ...rest: unknown[]) => Promise<unknown>),
	unlink: null as
		| null
		| ((path: string, ...rest: unknown[]) => Promise<unknown>),
	real: {} as Record<string, (...args: unknown[]) => Promise<unknown>>,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const call = (name: "open" | "readFile" | "unlink") => {
		hooks.real[name] = real[name] as unknown as (
			...args: unknown[]
		) => Promise<unknown>;
		return (...args: unknown[]) =>
			(hooks[name] ?? hooks.real[name])?.(...(args as [string, ...unknown[]]));
	};
	return {
		...real,
		open: call("open"),
		readFile: call("readFile"),
		unlink: call("unlink"),
	};
});

const DEADLINE_MS = 5000;
const PAGE = "page00000001";
const never = () => new Promise<never>(() => {});

type Tracked = {
	handle: FileHandle;
	path: string;
	closes: number;
	realClose: () => Promise<void>;
};
type Held = {
	path: string;
	release: () => Promise<Tracked>;
	fail: (error: Error) => void;
};

let dir = "";
let root = "";
let body = "first";
let updatedAt = 1;
let nodes: NoteTreeNode[] = [];
let tracked: Tracked[] = [];
let held: Held[] = [];
let writers: BackupWriter[] = [];
/** Calls that were started and will never answer. */
let stuck = 0;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

const real = (name: string, ...args: unknown[]) =>
	(hooks.real[name] as (...a: unknown[]) => Promise<unknown>)(...args);
const watch = (handle: FileHandle, path: string): Tracked => {
	const t: Tracked = {
		handle,
		path,
		closes: 0,
		realClose: handle.close.bind(handle),
	};
	handle.close = async () => {
		t.closes++;
		return t.realClose();
	};
	tracked.push(t);
	return t;
};
/** A call that never answers. */
const hang = () => {
	stuck++;
	return never();
};

/** Runs `work` to its end; the deadline of every call that hangs passes (see test/hang.ts). */
const drive = driver(() => stuck + held.length, DEADLINE_MS);
/** Holds back the `open` of the paths that match; the other opens run for real. */
const holdOpens = (match: (path: string) => boolean) => {
	hooks.open = (path, ...rest) => {
		if (!match(path)) return real("open", path, ...rest);
		return new Promise((resolve, reject) => {
			held.push({
				path,
				fail: reject,
				release: async () => {
					const handle = (await real("open", path, ...rest)) as FileHandle;
					const t = watch(handle, path);
					resolve(handle);
					return t;
				},
			});
		});
	};
};

const page = (n: number): NoteTreeNode => ({
	id: `page${String(n).padStart(8, "0")}`,
	parentId: null,
	kind: "page",
	title: `Page ${n}`,
	trashedAt: null,
	updatedAt,
});
const make = (): BackupWriter => {
	const w = createBackupWriter({
		tree: {
			nodes: () => nodes,
			get: (id) => nodes.find((n) => n.id === id) ?? null,
		},
		content: {
			slateJson: async () => [{ type: "p", children: [{ text: body }] }],
		},
		files: { lookup: () => null },
		root: async () => ({ kind: "nas", root, share: "nas" }),
		clock: () => 1_000_000,
		timers: { set: () => 0, clear: () => {} },
		fileDeadlineMs: DEADLINE_MS,
	});
	writers.push(w);
	return w;
};
const tmpNames = () => readdirSync(join(root, ".tmp"));
const jsonFiles = () =>
	readdirSync(root).filter((n) => n.endsWith(".json") && !n.startsWith("."));

beforeEach(() => {
	// only the deadline timers are fake; promises, setImmediate and file calls are real
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	dir = mkdtempSync(join(tmpdir(), "neo-notes-backup-hang-"));
	root = join(dir, "nas", "neo-notes");
	mkdirSync(root, { recursive: true });
	body = "first";
	updatedAt = 1;
	nodes = [page(1)];
	tracked = [];
	held = [];
	writers = [];
	stuck = 0;
	unhandled.length = 0;
	process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
	process.off("unhandledRejection", onUnhandled);
	hooks.open = null;
	hooks.readFile = null;
	hooks.unlink = null;
	for (const w of writers) w.stop();
	for (const t of tracked) await t.realClose().catch(() => {});
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

describe("a handle that arrives after the deadline", () => {
	test("a write: the late handle is closed and the temporary file it made is removed", async () => {
		const w = make();
		holdOpens((p) => p.includes("/.tmp/bk-"));
		w.schedule(PAGE);
		await drive(w.flushAll());
		expect(w.status().lastError).not.toBeNull();
		const path = (held[0] as Held).path;
		const late = await (held[0] as Held).release();
		expect(existsSync(path)).toBe(true);
		await until(() => late.closes === 1);
		await until(() => !existsSync(path));
		expect(tmpNames()).toEqual([]);
		expect(unhandled).toEqual([]);
	});

	test("a late open that fails is no unhandled rejection", async () => {
		const w = make();
		holdOpens((p) => p.includes("/.tmp/bk-"));
		w.schedule(PAGE);
		await drive(w.flushAll());
		(held[0] as Held).fail(
			Object.assign(new Error("input/output error"), { code: "EIO" }),
		);
		await turns();
		expect(unhandled).toEqual([]);
	});

	test("a read of the file that is already there: the late handle is closed", async () => {
		const w = make();
		w.schedule(PAGE);
		await w.flushAll();
		expect(existsSync(join(root, "Page 1.json"))).toBe(true);
		// the page changed, so the file is read to see whether it is from a later state than the database's
		body = "second";
		nodes = [{ ...page(1), updatedAt: 5 }];
		holdOpens((p) => p.endsWith("/Page 1.json"));
		w.schedule(PAGE);
		await drive(w.flushAll());
		expect(held).toHaveLength(1);
		const late = await (held[0] as Held).release();
		await until(() => late.closes === 1);
		await until(() => late.handle.fd === -1);
	});
});

// A share that hangs in the middle of a run keeps the run where it is: the clean-up of the page that hung waits for the share,
// so the run neither goes on to the next page nor lets a new run begin. A run that went on would put one more stuck call into
// the file system for every page, and every stuck call holds a thread of the pool that the whole server shares. These two
// tests pin that behaviour, and that one file that does not answer in time stops no other page.
describe("a share that hangs", () => {
	const PAGES = 30;
	/** What the hang is: the call itself, and the unlink of the temporary file (a stuck create holds `.tmp/`). */
	const hangs: Record<string, () => void> = {
		open: () => {
			hooks.open = (path, ...rest) =>
				path.includes("/.tmp/bk-") ? hang() : real("open", path, ...rest);
		},
		sync: () => {
			hooks.open = async (path, ...rest) => {
				const h = (await real("open", path, ...rest)) as FileHandle;
				if (path.includes("/.tmp/bk-")) {
					watch(h, path);
					h.sync = () => hang();
				}
				return h;
			};
		},
		close: () => {
			hooks.open = async (path, ...rest) => {
				const h = (await real("open", path, ...rest)) as FileHandle;
				if (path.includes("/.tmp/bk-")) {
					watch(h, path);
					h.close = () => hang();
				}
				return h;
			};
		},
	};

	test.each(Object.keys(hangs))(
		"a hang in %s, 30 pending pages, many retries: one or two calls stay stuck",
		async (kind) => {
			nodes = Array.from({ length: PAGES }, (_, i) => page(i + 1));
			const w = make();
			for (const n of nodes) w.schedule(n.id);
			(hangs[kind] as () => void)();
			hooks.unlink = (path, ...rest) =>
				path.includes("/.tmp/bk-") ? hang() : real("unlink", path, ...rest);
			let finished = false;
			void w.flushAll().then(() => {
				finished = true;
			});
			await until(() => stuck >= 1);
			// time passes, and the pages are asked for again and again; the folder checks (`ensureDirs`) answer
			for (let retry = 0; retry < 20; retry++) {
				await turns();
				await vi.advanceTimersByTimeAsync(DEADLINE_MS + 1);
				w.schedule((nodes[retry % PAGES] as NoteTreeNode).id);
				void w.flushAll();
			}
			await turns();
			expect(stuck).toBeGreaterThanOrEqual(1);
			expect(stuck).toBeLessThanOrEqual(2);
			expect(finished).toBe(false);
			expect(jsonFiles()).toHaveLength(0);
		},
	);

	test("one file that hangs on read stops no other page", async () => {
		nodes = Array.from({ length: 10 }, (_, i) => page(i + 1));
		const w = make();
		for (const n of nodes) w.schedule(n.id);
		await w.flushAll();
		expect(jsonFiles()).toHaveLength(10);
		// the copy of the first page sits on a bad spot of the share: reading it never comes back
		hooks.readFile = (path, ...rest) =>
			path.endsWith("Page 1.json") ? hang() : real("readFile", path, ...rest);
		body = "edited";
		const edited = () =>
			jsonFiles().filter((f) =>
				readFileSync(join(root, f), "utf8").includes("edited"),
			).length;
		for (let run = 0; run < 2; run++) {
			for (const n of nodes) w.schedule(n.id);
			await drive(w.flushAll());
			expect(edited()).toBe(9);
			expect(w.status().pending).toBe(1);
			expect(w.status().lastError).not.toBeNull();
		}
	});
});
