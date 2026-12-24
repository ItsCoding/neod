import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type BackupDeps,
	type BackupWriter,
	createBackupWriter,
	exportPaths,
	manifestPathOk,
} from "./backup.js";
import { parseBackup } from "./backup-format.js";
import type {
	NoteContentSource,
	NoteTreeNode,
	NoteTreeReader,
} from "./ports.js";
import type { NotesRoot } from "./storage.js";

let dir = "";
let root = "";
let nodes: Record<string, NoteTreeNode>;
let content: Record<string, unknown[] | null>;
let contentCalls: string[];
let failContent: Set<string>;
let rootState: NotesRoot;
let now = 0;
let timers: { at: number; fn: () => void; id: number }[];
let timerId = 0;
let writers: BackupWriter[];
/** The ids the database positively records as deleted for good (the tombstones). */
let deletedIds: Set<string>;

const tree: NoteTreeReader = {
	nodes: () => Object.values(nodes),
	get: (id) => nodes[id] ?? null,
};
const source: NoteContentSource = {
	async slateJson(id) {
		contentCalls.push(id);
		if (failContent.has(id)) throw new Error(`cannot read ${id}`);
		return content[id] ?? null;
	},
};
const files = {
	lookup: (id: string) =>
		id === "abcdefghij12"
			? { name: "Photo.png", storedName: "aa11.png", mime: "image/png" }
			: null,
};

const fakeTimers = {
	set(fn: () => void, ms: number) {
		const t = { at: now + ms, fn, id: ++timerId };
		timers.push(t);
		return t.id;
	},
	clear(handle: unknown) {
		timers = timers.filter((t) => t.id !== handle);
	},
};
/** Moves the clock and runs the timers that are due, oldest first. */
async function advance(ms: number, w: BackupWriter) {
	const target = now + ms;
	for (;;) {
		const due = timers
			.filter((t) => t.at <= target)
			.sort((a, b) => a.at - b.at)[0];
		if (!due) break;
		timers = timers.filter((t) => t !== due);
		now = Math.max(now, due.at);
		due.fn();
		await w.whenIdle();
	}
	now = target;
}

const page = (
	id: string,
	title: string,
	parentId: string | null = null,
	extra: Partial<NoteTreeNode> = {},
) => {
	nodes[id] = { id, parentId, kind: "page", title, trashedAt: null, ...extra };
	content[id] = [{ type: "p", children: [{ text: `body of ${title}` }] }];
};
const folder = (
	id: string,
	title: string,
	parentId: string | null = null,
	extra: Partial<NoteTreeNode> = {},
) => {
	nodes[id] = {
		id,
		parentId,
		kind: "folder",
		title,
		trashedAt: null,
		...extra,
	};
};
const make = (over: Partial<BackupDeps> = {}) => {
	const w = createBackupWriter({
		tree,
		content: source,
		files,
		root: async () => rootState,
		deleted: { has: (id: string) => deletedIds.has(id) },
		clock: () => now,
		timers: fakeTimers,
		debounceMs: 5000,
		maxWaitMs: 60_000,
		baseBackoffMs: 5000,
		maxBackoffMs: 40_000,
		...over,
	});
	writers.push(w);
	return w;
};
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");
const listing = (sub = ""): string[] => {
	const out: string[] = [];
	const walk = (rel: string) => {
		for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
			const r = rel === "" ? e.name : `${rel}/${e.name}`;
			if (e.name === "files" && rel === "") continue;
			if (e.name === ".tmp" || e.name.startsWith(".neo-")) continue;
			if (e.isDirectory()) walk(r);
			else out.push(r);
		}
	};
	if (existsSync(join(root, sub))) walk(sub);
	return out.sort();
};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-backup-"));
	root = join(dir, "nas", "neo-notes");
	// the bound folder of the share, as the root helper leaves it
	mkdirSync(root, { recursive: true });
	nodes = {};
	content = {};
	contentCalls = [];
	failContent = new Set();
	rootState = { kind: "nas", root, share: "nas" };
	now = 1_000_000;
	timers = [];
	timerId = 0;
	writers = [];
	deletedIds = new Set();
});
afterEach(() => {
	for (const w of writers) w.stop();
	rmSync(dir, { recursive: true, force: true });
});

describe("export", () => {
	test("writes the page as JSON to <root>/<tree path>/<title>.json, tree and metadata included", async () => {
		folder("fold00000001", "Projects");
		folder("fold00000002", "2026", "fold00000001");
		page("page00000001", "Plan", "fold00000002", {
			tags: ["work", "q4"],
			createdAt: 1_700_000_000_000,
			updatedAt: 1_700_000_500_000,
		});
		const w = make();
		w.schedule("page00000001");
		await w.flushAll();
		expect(listing()).toEqual(["Projects/2026/Plan.json"]);
		const parsed = parseBackup(read("Projects", "2026", "Plan.json"));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.file).toEqual({
			format: "neo-notes-page",
			version: 1,
			id: "page00000001",
			title: "Plan",
			parentId: "fold00000002",
			ancestors: [
				{ id: "fold00000001", title: "Projects" },
				{ id: "fold00000002", title: "2026" },
			],
			tags: ["work", "q4"],
			createdAt: 1_700_000_000_000,
			updatedAt: 1_700_000_500_000,
			trashedAt: null,
			content: [{ type: "p", children: [{ text: "body of Plan" }] }],
			files: [],
		});
		expect(statSync(join(root, "Projects")).mode & 0o777).toBe(0o700);
	});

	test("a page without content gets an empty tree", async () => {
		page("page00000001", "Empty");
		content.page00000001 = null;
		const w = make();
		w.schedule("page00000001");
		await w.flushAll();
		const parsed = parseBackup(read("Empty.json"));
		expect(parsed.ok && parsed.file.content).toEqual([]);
	});

	test("the file lists the attachments the content links to, once, with the names from the file store", async () => {
		folder("fold00000001", "A");
		page("page00000001", "Top");
		page("page00000002", "Deep", "fold00000001");
		const img = {
			type: "img",
			url: "/api/notes/files/abcdefghij12",
			children: [{ text: "" }],
		};
		content.page00000001 = [img, { ...img }];
		content.page00000002 = [img];
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		const want = [
			{
				id: "abcdefghij12",
				name: "Photo.png",
				storedName: "aa11.png",
				mime: "image/png",
			},
		];
		for (const text of [read("Top.json"), read("A", "Deep.json")]) {
			const parsed = parseBackup(text);
			expect(parsed.ok && parsed.file.files).toEqual(want);
		}
	});

	test("a move keeps the content and updates the folders above the page", async () => {
		folder("fold00000001", "A");
		page("page00000001", "Top");
		content.page00000001 = [
			{
				type: "img",
				url: "/api/notes/files/abcdefghij12",
				children: [{ text: "" }],
			},
		];
		const w = make();
		w.schedule("page00000001");
		await w.flushAll();
		nodes.page00000001 = {
			...(nodes.page00000001 as NoteTreeNode),
			parentId: "fold00000001",
		};
		w.schedule("page00000001");
		await w.flushAll();
		expect(listing()).toEqual(["A/Top.json"]);
		const parsed = parseBackup(read("A", "Top.json"));
		expect(parsed.ok && parsed.file.ancestors).toEqual([
			{ id: "fold00000001", title: "A" },
		]);
		expect(parsed.ok && parsed.file.content).toEqual(content.page00000001);
	});

	test("unchanged notes are not rewritten", async () => {
		page("p1", "Same");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		const old = new Date(1_000_000);
		utimesSync(join(root, "Same.json"), old, old);
		w.schedule("p1");
		await w.flushAll();
		expect(statSync(join(root, "Same.json")).mtimeMs).toBe(1_000_000);
	});

	test("leaves no temporary files behind and the manifest is hidden", async () => {
		page("p1", "A");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		expect(readdirSync(join(root, ".tmp"))).toEqual([]);
		expect(existsSync(join(root, ".neo-backup-manifest.json"))).toBe(true);
	});
});

describe("debounce", () => {
	test("waits for the debounce time and writes a burst once", async () => {
		page("p1", "Burst");
		const w = make();
		w.schedule("p1");
		await advance(3000, w);
		w.schedule("p1");
		await advance(4999, w);
		expect(existsSync(join(root, "Burst.json"))).toBe(false);
		await advance(1, w);
		expect(read("Burst.json")).toContain("body of Burst");
		expect(contentCalls).toEqual(["p1"]);
		expect(w.status().pending).toBe(0);
	});

	test("typing without a pause still writes after the maximum wait", async () => {
		page("p1", "Busy");
		const w = make();
		for (let i = 0; i < 20; i++) {
			w.schedule("p1");
			await advance(4000, w);
		}
		expect(existsSync(join(root, "Busy.json"))).toBe(true);
	});

	test("flushAll writes now, without waiting", async () => {
		page("p1", "Now");
		const w = make();
		w.schedule("p1");
		expect(w.status()).toMatchObject({ pending: 1, lastOk: null });
		await w.flushAll();
		expect(existsSync(join(root, "Now.json"))).toBe(true);
		expect(w.status()).toEqual({ pending: 0, lastOk: now, lastError: null });
	});
});

describe("paths", () => {
	test("titles become safe single path segments", () => {
		const cases: [string, string][] = [
			["a/b\\c:d*e?f", "a_b_c_d_e_f.json"],
			["..", "Untitled.json"],
			[".hidden", "hidden.json"],
			["", "Untitled.json"],
			["  spaced  ", "spaced.json"],
			["CON", "_CON.json"],
			["nul.txt", "_nul.txt.json"],
			["a\u0000b‮c", "abc.json"],
			["trailing...", "trailing.json"],
			["emoji \u{1F600} ok", "emoji \u{1F600} ok.json"],
		];
		for (const [title, expected] of cases) {
			const n: Record<string, NoteTreeNode> = {
				p: { id: "p", parentId: null, kind: "page", title, trashedAt: null },
			};
			expect(exportPaths(Object.values(n)).get("p")).toEqual([expected]);
		}
	});

	test("long titles are cut to a safe byte length", () => {
		for (const title of [
			"x".repeat(500),
			"é".repeat(500),
			"\u{1F600}".repeat(300),
		]) {
			const path = exportPaths([
				{ id: "p", parentId: null, kind: "page", title, trashedAt: null },
			]).get("p") as string[];
			const name = path[0] as string;
			expect(Buffer.byteLength(name)).toBeLessThanOrEqual(130);
			expect(name.endsWith(".json")).toBe(true);
		}
	});

	test("equal names get (2), (3) in a stable order and never differ by case alone", () => {
		const list: NoteTreeNode[] = ["c", "a", "b"].map((id, i) => ({
			id,
			parentId: null,
			kind: "page",
			title: i === 2 ? "same" : "Same",
			trashedAt: null,
		}));
		const first = exportPaths(list);
		const second = exportPaths([...list].reverse());
		expect([...first.entries()].sort()).toEqual([...second.entries()].sort());
		expect(first.get("a")).toEqual(["Same.json"]);
		expect(first.get("b")).toEqual(["same (2).json"]);
		expect(first.get("c")).toEqual(["Same (3).json"]);
	});

	test("a page named like a folder's directory does not collide with it", () => {
		const list: NoteTreeNode[] = [
			{
				id: "f",
				parentId: null,
				kind: "folder",
				title: "x.json",
				trashedAt: null,
			},
			{ id: "k", parentId: "f", kind: "page", title: "inner", trashedAt: null },
			{ id: "p", parentId: null, kind: "page", title: "x", trashedAt: null },
		];
		const paths = exportPaths(list);
		expect(paths.get("k")).toEqual(["x.json", "inner.json"]);
		expect(paths.get("p")).toEqual(["x (2).json"]);
	});

	test("a top-level folder called files cannot shadow the attachments folder", () => {
		const list: NoteTreeNode[] = [
			{
				id: "f",
				parentId: null,
				kind: "folder",
				title: "Files",
				trashedAt: null,
			},
			{ id: "k", parentId: "f", kind: "page", title: "inner", trashedAt: null },
		];
		expect(exportPaths(list).get("k")).toEqual(["Files (notes)", "inner.json"]);
	});

	test("trashed notes (and notes below a trashed folder) go under .trash", () => {
		const list: NoteTreeNode[] = [
			{ id: "f", parentId: null, kind: "folder", title: "F", trashedAt: 5 },
			{ id: "k", parentId: "f", kind: "page", title: "inner", trashedAt: null },
			{ id: "t", parentId: null, kind: "page", title: "gone", trashedAt: 9 },
		];
		const paths = exportPaths(list);
		expect(paths.get("k")).toEqual([".trash", "F", "inner.json"]);
		expect(paths.get("t")).toEqual([".trash", "gone.json"]);
	});

	test("a parent loop or an unknown parent does not hang or throw", () => {
		const list: NoteTreeNode[] = [
			{ id: "a", parentId: "b", kind: "folder", title: "A", trashedAt: null },
			{ id: "b", parentId: "a", kind: "folder", title: "B", trashedAt: null },
			{ id: "p", parentId: "a", kind: "page", title: "P", trashedAt: null },
			{ id: "q", parentId: "ghost", kind: "page", title: "Q", trashedAt: null },
		];
		const paths = exportPaths(list);
		expect(paths.get("p")?.at(-1)).toBe("P.json");
		expect(paths.get("q")?.at(-1)).toBe("Q.json");
	});
});

describe("renames, moves, trash, delete", () => {
	test("a rename moves the file and prunes the empty folder", async () => {
		folder("fa", "Old");
		page("p1", "Note", "fa");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		nodes.fa = { ...(nodes.fa as NoteTreeNode), title: "New" };
		nodes.p1 = { ...(nodes.p1 as NoteTreeNode), title: "Renamed" };
		w.schedule("p1");
		await w.flushAll();
		expect(listing()).toEqual(["New/Renamed.json"]);
		expect(existsSync(join(root, "Old"))).toBe(false);
	});

	test("renaming a folder moves everything below it", async () => {
		folder("fa", "Old");
		page("p1", "One", "fa");
		page("p2", "Two", "fa");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		nodes.fa = { ...(nodes.fa as NoteTreeNode), title: "New" };
		w.schedule("fa");
		await w.flushAll();
		expect(listing()).toEqual(["New/One.json", "New/Two.json"]);
	});

	test("two notes that swap titles do not overwrite each other", async () => {
		page("p1", "Alpha");
		page("p2", "Beta");
		content.p1 = [{ type: "p", children: [{ text: "first" }] }];
		content.p2 = [{ type: "p", children: [{ text: "second" }] }];
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		nodes.p1 = { ...(nodes.p1 as NoteTreeNode), title: "Beta" };
		nodes.p2 = { ...(nodes.p2 as NoteTreeNode), title: "Alpha" };
		w.schedule("p1");
		w.schedule("p2");
		await w.flushAll();
		expect(read("Beta.json")).toContain("first");
		expect(read("Alpha.json")).toContain("second");
		expect(listing()).toEqual(["Alpha.json", "Beta.json"]);
	});

	test("trash moves to .trash, restore moves back", async () => {
		folder("fa", "F");
		page("p1", "Doc", "fa");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		nodes.p1 = { ...(nodes.p1 as NoteTreeNode), trashedAt: 7 };
		w.schedule("p1");
		await w.flushAll();
		expect(listing()).toEqual([".trash/F/Doc.json"]);
		expect(existsSync(join(root, "F"))).toBe(false);
		nodes.p1 = { ...(nodes.p1 as NoteTreeNode), trashedAt: null };
		w.schedule("p1");
		await w.flushAll();
		expect(listing()).toEqual(["F/Doc.json"]);
	});

	test("delete forever removes the file; other notes stay", async () => {
		page("p1", "Keep");
		page("p2", "Drop");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		delete nodes.p2;
		deletedIds.add("p2");
		w.schedule("p2");
		await w.flushAll();
		expect(listing()).toEqual(["Keep.json"]);
	});

	test("a tree that suddenly looks empty deletes nothing that was not scheduled", async () => {
		page("p1", "Keep");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		nodes = {};
		w.schedule("zzzz");
		await w.flushAll();
		expect(listing()).toEqual(["Keep.json"]);
	});

	test("the manifest survives a restart, so a rename still removes the old file", async () => {
		page("p1", "First");
		const a = make();
		a.schedule("p1");
		await a.flushAll();
		a.stop();
		nodes.p1 = { ...(nodes.p1 as NoteTreeNode), title: "Second" };
		const b = make();
		b.schedule("p1");
		await b.flushAll();
		expect(listing()).toEqual(["Second.json"]);
	});

	test.each([
		["half-written", '{"version":1,"no'],
		["empty", ""],
		["without a list", "{}"],
	])(
		"a manifest that is %s stops the backup until it is moved away, and deletes nothing",
		async (_what, damaged) => {
			page("p1", "First");
			const a = make();
			a.schedule("p1");
			await a.flushAll();
			a.stop();
			const manifest = join(root, ".neo-backup-manifest.json");
			writeFileSync(manifest, damaged);
			nodes.p1 = { ...(nodes.p1 as NoteTreeNode), title: "Second" };
			const b = make();
			b.schedule("p1");
			await b.flushAll();
			expect(listing()).toEqual(["First.json"]);
			expect(readFileSync(manifest, "utf8")).toBe(damaged);
			expect(b.status()).toMatchObject({ pending: 1 });
			expect(b.status().lastError).toBe(
				`The backup stopped: its list of files (.neo-backup-manifest.json) could not be read (damaged or half-written). neod tries again. To start a new list, move that file away in Files (it is in the share's neo-notes folder; turn on "Show hidden files"); no copy is deleted.`,
			);
			// the way out: the file is moved away, the next run starts a new list and keeps the older copy
			renameSync(manifest, join(dir, "manifest.aside"));
			await b.flushAll();
			expect(listing()).toEqual(["First.json", "Second.json"]);
			expect(b.status()).toMatchObject({ lastError: null, pending: 0 });
			b.stop();
		},
	);

	test("a manifest that cannot be read stops the backup, and nothing is written until it can", async () => {
		page("p1", "First");
		const a = make();
		a.schedule("p1");
		await a.flushAll();
		a.stop();
		const manifest = join(root, ".neo-backup-manifest.json");
		const kept = readFileSync(manifest, "utf8");
		// a folder in its place: reading it fails, and not with "file not found"
		rmSync(manifest);
		mkdirSync(manifest);
		nodes.p1 = { ...(nodes.p1 as NoteTreeNode), title: "Second" };
		const b = make();
		b.schedule("p1");
		await b.flushAll();
		expect(listing()).toEqual(["First.json"]);
		expect(b.status()).toMatchObject({ pending: 1 });
		expect(b.status().lastError).toBe(
			`The backup stopped: its list of files (.neo-backup-manifest.json) could not be read (EISDIR). neod tries again. To start a new list, move that file away in Files (it is in the share's neo-notes folder; turn on "Show hidden files"); no copy is deleted.`,
		);
		rmSync(manifest, { recursive: true });
		writeFileSync(manifest, kept);
		await b.flushAll();
		expect(listing()).toEqual(["Second.json"]);
		expect(b.status()).toMatchObject({ lastError: null, pending: 0 });
	});

	// without a share the folder is neod's own, which Files does not open: the message names the file
	test("a damaged manifest without a share says where the file is", async () => {
		rootState = { kind: "local", root };
		mkdirSync(root, { recursive: true });
		const manifest = join(root, ".neo-backup-manifest.json");
		writeFileSync(manifest, "");
		page("p1", "First");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		expect(w.status().lastError).toBe(
			`The backup stopped: its list of files (.neo-backup-manifest.json) could not be read (damaged or half-written). neod tries again. To start a new list, move ${manifest} away in a root shell on this machine (Files does not open that folder); no copy is deleted.`,
		);
		renameSync(manifest, join(dir, "manifest.aside"));
		await w.flushAll();
		expect(listing()).toEqual(["First.json"]);
		w.stop();
	});

	test("a manifest that names a path outside the root is never followed", async () => {
		const { writeFileSync } = await import("node:fs");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(dir, "victim.json"), "precious");
		writeFileSync(
			join(root, ".neo-backup-manifest.json"),
			JSON.stringify({
				version: 1,
				notes: { gone: { path: "../../victim.json", hash: "x" } },
			}),
		);
		const w = make();
		w.schedule("gone");
		await w.flushAll();
		expect(readFileSync(join(dir, "victim.json"), "utf8")).toBe("precious");
	});
});

describe("failures", () => {
	test("a share that is down keeps everything pending, writes nothing locally and retries with backoff", async () => {
		page("p1", "Wait");
		rootState = {
			kind: "down",
			share: "nas",
			warning: "The NAS share nas is not mounted",
		};
		const w = make();
		w.schedule("p1");
		await advance(5000, w);
		expect(w.status()).toMatchObject({
			pending: 1,
			lastOk: null,
			lastError: "The NAS share nas is not mounted",
		});
		expect(listing()).toEqual([]);
		// first retry after 5 s, then 10 s, 20 s, 40 s and no more than that
		const delays: number[] = [];
		for (let i = 0; i < 5; i++) {
			const next = timers
				.map((t) => t.at - now)
				.sort((a, b) => a - b)[0] as number;
			delays.push(next);
			await advance(next, w);
		}
		expect(delays).toEqual([5000, 10_000, 20_000, 40_000, 40_000]);
		expect(listing()).toEqual([]);
		// the share comes back: the next retry writes and clears the error
		rootState = { kind: "nas", root, share: "nas" };
		const next = timers
			.map((t) => t.at - now)
			.sort((a, b) => a - b)[0] as number;
		await advance(next, w);
		expect(read("Wait.json")).toContain("body of Wait");
		expect(w.status()).toMatchObject({ pending: 0, lastError: null });
		expect(timers).toEqual([]);
	});

	test("unconfigured storage is also a pending, not a write", async () => {
		page("p1", "X");
		rootState = {
			kind: "unconfigured",
			warning: "Notes storage is not set up",
		};
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		expect(w.status().pending).toBe(1);
	});

	test("a note whose content cannot be read does not block the others and keeps its old file", async () => {
		page("p1", "Good");
		page("p2", "Bad");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		content.p2 = [{ type: "p", children: [{ text: "changed" }] }];
		content.p1 = [{ type: "p", children: [{ text: "good changed" }] }];
		failContent.add("p2");
		w.schedule("p1");
		w.schedule("p2");
		await w.flushAll();
		expect(read("Good.json")).toContain("good changed");
		expect(read("Bad.json")).toContain("body of Bad");
		expect(w.status()).toMatchObject({ pending: 1 });
		expect(w.status().lastError).toMatch(/cannot read p2/);
		failContent.clear();
		await w.flushAll();
		expect(read("Bad.json")).toContain("changed");
		expect(w.status()).toMatchObject({ pending: 0, lastError: null });
	});

	test("a symlink where a folder should be is refused, nothing is written through it", async () => {
		folder("fa", "Linked");
		page("p1", "Inside", "fa");
		mkdirSync(root, { recursive: true });
		mkdirSync(join(dir, "elsewhere"));
		symlinkSync(join(dir, "elsewhere"), join(root, "Linked"));
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		expect(readdirSync(join(dir, "elsewhere"))).toEqual([]);
		expect(w.status().pending).toBe(1);
		expect(w.status().lastError).not.toBeNull();
	});

	test("nothing throws out of schedule or flushAll when the share vanishes mid-way", async () => {
		page("p1", "Vanish");
		const w = make({
			root: async () => {
				throw new Error("helper gone");
			},
		});
		w.schedule("p1");
		await expect(w.flushAll()).resolves.toBeUndefined();
		expect(w.status().lastError).toBe("helper gone");
	});
});

describe("the manifest is only trusted for what the writer can prove it wrote", () => {
	const hashOf = (text: string) =>
		createHash("sha256").update(text).digest("hex");
	const manifest = (notes: Record<string, { path: string; hash: string }>) =>
		writeFileSync(
			join(root, ".neo-backup-manifest.json"),
			JSON.stringify({ version: 1, notes }),
		);

	test("lines that name attachments, temporary files, the manifest or an unrelated file are dropped", () => {
		for (const bad of [
			"files/aa11.png",
			"files/x.json",
			".tmp/up-1.json",
			".neo-backup-manifest.json",
			"A/notes.txt",
			"A/../B.json",
			"/etc/x.json",
			"A//B.json",
		])
			expect(manifestPathOk(bad), bad).toBe(false);
		for (const good of [
			"A.json",
			"F/G/Doc.json",
			".trash/F/Doc.json",
			"A.md", // the copy of an older build
		])
			expect(manifestPathOk(good), good).toBe(true);
	});

	test("a tampered manifest cannot make the writer move or delete an attachment", async () => {
		mkdirSync(join(root, "files"), { recursive: true });
		writeFileSync(join(root, "files", "aa11.png"), "precious image");
		manifest({
			gone: { path: "files/aa11.png", hash: hashOf("precious image") },
			moved: { path: "files/aa11.png", hash: hashOf("precious image") },
		});
		page("moved", "Moved");
		const w = make();
		w.schedule("gone");
		w.schedule("moved");
		await w.flushAll();
		expect(readFileSync(join(root, "files", "aa11.png"), "utf8")).toBe(
			"precious image",
		);
		expect(read("Moved.json")).toContain("body of Moved");
		expect(w.status().lastError).toBeNull();
	});

	test("a copy that was changed on the share is not deleted when the note is gone", async () => {
		page("p1", "Doc");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		writeFileSync(join(root, "Doc.json"), "edited by hand on the NAS");
		delete nodes.p1;
		w.schedule("p1");
		await w.flushAll();
		expect(read("Doc.json")).toBe("edited by hand on the NAS");
		// and the manifest forgot it: nothing stays claimed
		const kept = JSON.parse(
			readFileSync(join(root, ".neo-backup-manifest.json"), "utf8"),
		) as { notes: Record<string, unknown> };
		expect(kept.notes.p1).toBeUndefined();
	});

	test("a copy that was changed on the share is not moved; the note is written at its new place", async () => {
		page("p1", "First");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		writeFileSync(join(root, "First.json"), "edited by hand on the NAS");
		nodes.p1 = { ...(nodes.p1 as NoteTreeNode), title: "Second" };
		w.schedule("p1");
		await w.flushAll();
		expect(read("First.json")).toBe("edited by hand on the NAS");
		expect(read("Second.json")).toContain("body of First");
	});

	test("a file that is already where a moved note belongs is not overwritten", async () => {
		page("p1", "First");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		writeFileSync(join(root, "Second.json"), "somebody else's file");
		nodes.p1 = { ...(nodes.p1 as NoteTreeNode), title: "Second" };
		w.schedule("p1");
		await w.flushAll();
		expect(read("Second.json")).toBe("somebody else's file");
		// the copy went back where it was, and the problem is reported
		expect(read("First.json")).toContain("body of First");
		expect(w.status().lastError).toMatch(/already/);
	});
});

describe("after a start", () => {
	test("the copy of a note that was deleted while the writer was not running is removed", async () => {
		page("p1", "Keep");
		page("p2", "Gone");
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		expect(listing()).toEqual(["Gone.json", "Keep.json"]);
		// deleted for good while nothing was listening (a restart within the debounce, a share that was down)
		delete nodes.p2;
		deletedIds.add("p2");
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(listing()).toEqual(["Keep.json"]);
	});

	test("an empty tree removes nothing", async () => {
		page("p1", "Keep");
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		nodes = {};
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(listing()).toEqual(["Keep.json"]);
	});

	test("folders alone still get a run", async () => {
		page("p1", "Doc");
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		delete nodes.p1;
		deletedIds.add("p1");
		folder("f1", "Only a folder");
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(listing()).toEqual([]);
	});
});

describe("an edit does not shorten the backoff", () => {
	/** When the next run is due, from now. */
	const nextRun = () => Math.min(...timers.map((t) => t.at)) - now;

	test("a page that keeps failing waits its turn alone: other pages are copied as soon as ever", async () => {
		page("p1", "Broken");
		page("p2", "Fine");
		failContent.add("p1");
		const w = make();
		w.schedule("p1");
		// some failures, until the wait is at its longest
		await advance(200_000, w);
		expect(w.status().pending).toBe(1);
		// an edit of the broken page keeps waiting
		w.schedule("p1");
		expect(nextRun()).toBeGreaterThan(5000);
		// an edit of another one does not
		w.schedule("p2");
		expect(nextRun()).toBe(5000);
		await advance(5000, w);
		expect(listing()).toEqual(["Fine.json"]);
		// and the broken one is back to its own, long wait
		expect(nextRun()).toBeGreaterThan(5000);
	});

	test("typing during an outage does not ask the share before the retry time", async () => {
		page("p1", "Wait");
		rootState = { kind: "down", share: "nas", warning: "not answering" };
		let asked = 0;
		const w = make({
			root: async () => {
				asked++;
				return rootState;
			},
		});
		w.schedule("p1");
		await advance(5000, w);
		expect(asked).toBe(1);
		// the first retry is due in 5 s; four edits in between (every second) must not pull it closer or add attempts
		for (let i = 0; i < 4; i++) {
			await advance(1000, w);
			w.schedule("p1");
		}
		// ...and the timer now stands at the end of the backoff, not at 5 s after the last edit
		const nextAt = timers.map((t) => t.at).sort((a, b) => a - b)[0] as number;
		expect(nextAt - now).toBeGreaterThan(0);
		expect(asked).toBe(1);
		// the last edit was 5 s ago in the debounce sense: the run happens then, not earlier
		await advance(4999, w);
		expect(asked).toBe(1);
		await advance(1, w);
		expect(asked).toBe(2);
		// the backoff doubled to 10 s; an edit right after the failure waits for it as well
		w.schedule("p1");
		const wait =
			(timers.map((t) => t.at).sort((a, b) => a - b)[0] as number) - now;
		expect(wait).toBeGreaterThanOrEqual(9000);
	});
});

describe("copies the database does not know are kept (a restored or reinstalled database)", () => {
	const orphaned = (): string[] => {
		const base = join(root, ".orphaned");
		if (!existsSync(base)) return [];
		const out: string[] = [];
		const walk = (rel: string) => {
			for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
				const r = rel === "" ? e.name : `${rel}/${e.name}`;
				if (e.isDirectory()) walk(r);
				else out.push(r);
			}
		};
		walk("");
		return out.sort();
	};
	const stripStamp = (list: string[]) =>
		list.map((p) => p.split("/").slice(1).join("/"));

	test("a restored database with one unrelated note moves the old copies aside and deletes none", async () => {
		folder("fa", "Projects");
		page("old1", "Plan", "fa");
		page("old2", "Notes");
		page("old3", "Ideas");
		const before = make();
		before.scheduleAll();
		await before.flushAll();
		before.stop();
		const text = (p: string) => readFileSync(join(root, p), "utf8");
		const plan = text("Projects/Plan.json");
		// the database is lost and restored from nothing; the share is kept; one new note exists
		nodes = {};
		deletedIds = new Set();
		page("new1", "Fresh");
		const after = make();
		after.scheduleAll();
		await after.flushAll();
		expect(listing().filter((p) => !p.startsWith(".orphaned"))).toEqual([
			"Fresh.json",
		]);
		expect(stripStamp(orphaned())).toEqual([
			"Ideas.json",
			"Notes.json",
			"Projects/Plan.json",
		]);
		const stamp = orphaned()[0]?.split("/")[0] as string;
		expect(
			readFileSync(
				join(root, ".orphaned", stamp, "Projects", "Plan.json"),
				"utf8",
			),
		).toBe(plan);
		expect(after.status().lastError).toBeNull();
	});

	test("an id the database records as deleted is deleted, an unknown one is kept, in the same run", async () => {
		page("known", "Deleted");
		page("stranger", "Stranger");
		page("alive", "Alive");
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		delete nodes.known;
		delete nodes.stranger;
		deletedIds.add("known");
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(listing().filter((p) => !p.startsWith(".orphaned"))).toEqual([
			"Alive.json",
		]);
		expect(stripStamp(orphaned())).toEqual(["Stranger.json"]);
	});

	test("a deleted note whose copy was edited by hand is left where it is", async () => {
		page("known", "Edited");
		page("alive", "Alive");
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		writeFileSync(join(root, "Edited.json"), "mine");
		delete nodes.known;
		deletedIds.add("known");
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(read("Edited.json")).toBe("mine");
		expect(orphaned()).toEqual([]);
	});

	test("an explicit schedule of an id that is gone but not recorded as deleted also keeps the copy", async () => {
		page("p1", "Doc");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		delete nodes.p1;
		w.schedule("p1");
		await w.flushAll();
		expect(listing().filter((p) => !p.startsWith(".orphaned"))).toEqual([]);
		expect(stripStamp(orphaned())).toEqual(["Doc.json"]);
	});
});

describe("the editor is never limited by the backup", () => {
	test("whatever the content holds comes back exactly as written", async () => {
		const rich = [
			{
				type: "p",
				children: [
					{ text: "red", color: "#ff0000", backgroundColor: "#00ff00" },
					{ text: "marked", highlight: true, fontSize: "22px" },
					{ text: "x", someFutureMark: { nested: [1, 2, { deep: null }] } },
				],
				align: "center",
				lineHeight: 1.5,
			},
			{ type: "callout", icon: "x", variant: "info", children: [{ text: "" }] },
			{ type: "unknown_block_from_the_future", data: { a: [true, false] } },
		];
		page("pagerich0001", "Rich");
		content.pagerich0001 = rich;
		const w = make();
		w.schedule("pagerich0001");
		await w.flushAll();
		const parsed = parseBackup(read("Rich.json"));
		expect(parsed.ok && parsed.file.content).toEqual(rich);
	});

	test("content that cannot be a backup (too deep) is reported and nothing is written for it", async () => {
		page("pagedeep0001", "Deep");
		let node: unknown = { text: "x" };
		for (let i = 0; i < 200; i++) node = { type: "p", children: [node] };
		content.pagedeep0001 = [node];
		page("pageok000001", "Ok");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		expect(existsSync(join(root, "Deep.json"))).toBe(false);
		expect(read("Ok.json")).toContain("body of Ok");
		expect(w.status().lastError).toMatch(/nested too deeply/);
	});
});

describe("copies of an older build (Markdown) are migrated", () => {
	const hashOf = (text: string) =>
		createHash("sha256").update(text).digest("hex");
	const orphanedFiles = (): string[] => {
		const base = join(root, ".orphaned");
		if (!existsSync(base)) return [];
		const out: string[] = [];
		const walk = (rel: string) => {
			for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
				const r = rel === "" ? e.name : `${rel}/${e.name}`;
				if (e.isDirectory()) walk(r);
				else out.push(r.split("/").slice(1).join("/"));
			}
		};
		walk("");
		return out.sort();
	};
	/** What an older build left: the .md file and a manifest that names it. */
	const legacy = (id: string, path: string, text: string) => {
		const segs = path.split("/");
		mkdirSync(join(root, ...segs.slice(0, -1)), { recursive: true });
		writeFileSync(join(root, ...segs), text);
		const mf = join(root, ".neo-backup-manifest.json");
		const have = existsSync(mf)
			? (JSON.parse(readFileSync(mf, "utf8")) as {
					notes: Record<string, unknown>;
				})
			: { notes: {} };
		have.notes[id] = { path, hash: hashOf(text) };
		writeFileSync(mf, JSON.stringify({ version: 1, ...have }));
	};
	const manifestNotes = () =>
		(
			JSON.parse(
				readFileSync(join(root, ".neo-backup-manifest.json"), "utf8"),
			) as { notes: Record<string, { path: string }> }
		).notes;

	test("the JSON is written, the unchanged .md is set aside (not deleted) and the manifest names the JSON", async () => {
		folder("fold00000001", "Projects");
		page("pageold00001", "Plan", "fold00000001");
		legacy("pageold00001", "Projects/Plan.md", "# Plan\n\nbody of Plan\n");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		expect(listing().filter((p) => !p.startsWith(".orphaned"))).toEqual([
			"Projects/Plan.json",
		]);
		expect(manifestNotes().pageold00001?.path).toBe("Projects/Plan.json");
		expect(orphanedFiles()).toEqual(["Projects/Plan.md"]);
		const stamp = readdirSync(join(root, ".orphaned"))[0] as string;
		expect(
			readFileSync(
				join(root, ".orphaned", stamp, "Projects", "Plan.md"),
				"utf8",
			),
		).toBe("# Plan\n\nbody of Plan\n");
		expect(w.status().lastError).toBeNull();
	});

	test("a crash between the JSON and the manifest: the next start finishes the job and loses nothing", async () => {
		page("pageold00001", "Plan");
		legacy("pageold00001", "Plan.md", "# Plan\n");
		const before = readFileSync(
			join(root, ".neo-backup-manifest.json"),
			"utf8",
		);
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		// the run died before the manifest was written: the old manifest (naming the .md, which is gone) is what is on the share
		writeFileSync(join(root, ".neo-backup-manifest.json"), before);
		const json = read("Plan.json");
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(read("Plan.json")).toBe(json);
		expect(manifestNotes().pageold00001?.path).toBe("Plan.json");
		expect(orphanedFiles()).toEqual(["Plan.md"]);
		expect(b.status().lastError).toBeNull();
	});

	test("a crash and an edit in between: our own JSON is set aside, the new text is written, nothing is lost", async () => {
		page("pageold00001", "Plan");
		legacy("pageold00001", "Plan.md", "# Plan\n");
		const before = readFileSync(
			join(root, ".neo-backup-manifest.json"),
			"utf8",
		);
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		const first = read("Plan.json");
		writeFileSync(join(root, ".neo-backup-manifest.json"), before);
		content.pageold00001 = [{ type: "p", children: [{ text: "edited" }] }];
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(read("Plan.json")).toContain("edited");
		const stamp = readdirSync(join(root, ".orphaned"))[0] as string;
		const kept = readdirSync(join(root, ".orphaned", stamp)).sort();
		expect(kept).toEqual(["Plan.json", "Plan.md"]);
		expect(
			readFileSync(join(root, ".orphaned", stamp, "Plan.json"), "utf8"),
		).toBe(first);
	});

	test("an .md somebody changed is set aside, never deleted", async () => {
		page("pageold00001", "Plan");
		legacy("pageold00001", "Plan.md", "# Plan\n\nbody of Plan\n");
		writeFileSync(join(root, "Plan.md"), "my own words");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		expect(listing().filter((p) => !p.startsWith(".orphaned"))).toEqual([
			"Plan.json",
		]);
		expect(orphanedFiles()).toEqual(["Plan.md"]);
		const stamp = readdirSync(join(root, ".orphaned"))[0] as string;
		expect(
			readFileSync(join(root, ".orphaned", stamp, "Plan.md"), "utf8"),
		).toBe("my own words");
	});

	test("an .md the manifest does not name is left alone (unknown files are never touched)", async () => {
		page("pageold00001", "Plan");
		writeFileSync(join(root, "Plan.md"), "not ours");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		expect(read("Plan.md")).toBe("not ours");
		expect(read("Plan.json")).toContain("body of Plan");
	});

	test("an .md of a note that is gone follows the same rules as before: kept unless the database says deleted", async () => {
		page("alive0000001", "Alive");
		legacy("known0000001", "Known.md", "# Known\n");
		legacy("strange00001", "Stranger.md", "# Stranger\n");
		deletedIds.add("known0000001");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		expect(listing().filter((p) => !p.startsWith(".orphaned"))).toEqual([
			"Alive.json",
		]);
		expect(orphanedFiles()).toEqual(["Stranger.md"]);
	});

	test("a failed retirement keeps the manifest on the .md so the next run tries again", async () => {
		page("pageold00001", "Plan");
		legacy("pageold00001", "Plan.md", "# Plan\n");
		// the place the .md would be set aside at is taken: not possible unless changed; make it changed
		writeFileSync(join(root, "Plan.md"), "changed");
		mkdirSync(join(root, ".orphaned"), { recursive: true });
		const w = make();
		const stampDir = new Date(now).toISOString().replace(/[:.]/g, "-");
		mkdirSync(join(root, ".orphaned", stampDir));
		writeFileSync(join(root, ".orphaned", stampDir, "Plan.md"), "taken");
		w.scheduleAll();
		await w.flushAll();
		expect(w.status().lastError).toMatch(/already set aside/);
		expect(manifestNotes().pageold00001?.path).toBe("Plan.md");
		expect(read("Plan.md")).toBe("changed");
		expect(read("Plan.json")).toContain("body of Plan");
	});
});

describe("a file that is already where a page is written is never overwritten", () => {
	const orphanedFiles = (): string[] => {
		const base = join(root, ".orphaned");
		if (!existsSync(base)) return [];
		const out: string[] = [];
		const walk = (rel: string) => {
			for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
				const r = rel === "" ? e.name : `${rel}/${e.name}`;
				if (e.isDirectory()) walk(r);
				else out.push(r.split("/").slice(1).join("/"));
			}
		};
		walk("");
		return out.sort();
	};

	test("a foreign or newer file at the path is set aside before the page is written", async () => {
		page("p1", "Doc");
		writeFileSync(join(root, "Doc.json"), "a newer copy from another database");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		expect(read("Doc.json")).toContain("body of Doc");
		expect(orphanedFiles()).toEqual(["Doc.json"]);
		const stamp = readdirSync(join(root, ".orphaned"))[0] as string;
		expect(
			readFileSync(join(root, ".orphaned", stamp, "Doc.json"), "utf8"),
		).toBe("a newer copy from another database");
	});

	test("a file edited by hand after the writer put it there is set aside on the next change", async () => {
		page("p1", "Doc");
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		writeFileSync(join(root, "Doc.json"), "edited by hand");
		content.p1 = [{ type: "p", children: [{ text: "changed in the editor" }] }];
		w.schedule("p1");
		await w.flushAll();
		expect(read("Doc.json")).toContain("changed in the editor");
		expect(orphanedFiles()).toEqual(["Doc.json"]);
	});

	test("a file with exactly the text that would be written (a lost manifest) is neither rewritten nor set aside", async () => {
		page("p1", "Doc");
		const a = make();
		a.schedule("p1");
		await a.flushAll();
		a.stop();
		const old = new Date(1_000_000);
		utimesSync(join(root, "Doc.json"), old, old);
		rmSync(join(root, ".neo-backup-manifest.json"));
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(statSync(join(root, "Doc.json")).mtimeMs).toBe(1_000_000);
		expect(orphanedFiles()).toEqual([]);
		expect(existsSync(join(root, ".neo-backup-manifest.json"))).toBe(true);
	});

	test("a folder or link at the path is not carried off", async () => {
		page("p1", "Doc");
		mkdirSync(join(root, "Doc.json"));
		const w = make();
		w.schedule("p1");
		await w.flushAll();
		expect(statSync(join(root, "Doc.json")).isDirectory()).toBe(true);
		expect(w.status().lastError).not.toBeNull();
	});
});

describe("a restored older database and pages the backup cannot hold", () => {
	const orphanedList = (): string[] => {
		const base = join(root, ".orphaned");
		if (!existsSync(base)) return [];
		const out: string[] = [];
		const walk = (rel: string) => {
			for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
				const r = rel === "" ? e.name : `${rel}/${e.name}`;
				if (e.isDirectory()) walk(r);
				else out.push(r.split("/").slice(1).join("/"));
			}
		};
		walk("");
		return out.sort();
	};

	test("the manifest vouches for a file from a later state: it is kept in .orphaned, the older text is written", async () => {
		page("pagerest0001", "Plan", null, { updatedAt: 2000 });
		content.pagerest0001 = [{ type: "p", children: [{ text: "newer text" }] }];
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		const newer = read("Plan.json");
		// neo.db restored from an older copy; the share and its manifest are the current ones
		nodes.pagerest0001 = {
			...(nodes.pagerest0001 as NoteTreeNode),
			updatedAt: 1000,
		};
		content.pagerest0001 = [{ type: "p", children: [{ text: "older text" }] }];
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(read("Plan.json")).toContain("older text");
		expect(orphanedList()).toEqual(["Plan.json"]);
		const stamp = readdirSync(join(root, ".orphaned"))[0] as string;
		expect(
			readFileSync(join(root, ".orphaned", stamp, "Plan.json"), "utf8"),
		).toBe(newer);
		// and the next run does not set its own file aside again
		b.scheduleAll();
		await b.flushAll();
		expect(orphanedList()).toEqual(["Plan.json"]);
	});

	test("a file the writer wrote earlier from an older state is replaced as usual", async () => {
		page("pagerest0001", "Plan", null, { updatedAt: 1000 });
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		nodes.pagerest0001 = {
			...(nodes.pagerest0001 as NoteTreeNode),
			updatedAt: 2000,
		};
		content.pagerest0001 = [{ type: "p", children: [{ text: "edited" }] }];
		a.schedule("pagerest0001");
		await a.flushAll();
		expect(read("Plan.json")).toContain("edited");
		expect(orphanedList()).toEqual([]);
	});

	test("an undefined attribute (slate-yjs stores it) does not keep a page from being written", async () => {
		page("pageundef001", "Undef");
		content.pageundef001 = [
			{
				type: "p",
				x: undefined,
				children: [{ text: "a", y: undefined, bold: true }],
			},
		];
		page("pageok000001", "Ok");
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		const parsed = parseBackup(read("Undef.json"));
		expect(parsed.ok && parsed.file.content).toEqual([
			{ type: "p", children: [{ text: "a", bold: true }] },
		]);
		expect(w.status()).toMatchObject({ pending: 0, lastError: null });
	});

	test("a page that cannot be a backup is journalled once, shown by the status, and does not hold the others back", async () => {
		const errors: string[] = [];
		page("pagehuge0001", "Huge");
		content.pagehuge0001 = [
			{ type: "p", children: [{ text: "x".repeat(65 * 1024 * 1024) }] },
		];
		page("pageok000001", "Ok");
		const w = make({ onError: (what) => errors.push(what) });
		w.scheduleAll();
		await w.flushAll();
		expect(existsSync(join(root, "Huge.json"))).toBe(false);
		expect(read("Ok.json")).toContain("body of Ok");
		expect(w.status().pending).toBe(0);
		expect(w.status().lastError).toMatch(/Huge.*too large/);
		// asked again, the page is skipped again without a second journal entry and without a copy in .orphaned
		w.schedule("pagehuge0001");
		await w.flushAll();
		expect(errors).toEqual(["a note cannot be backed up"]);
		expect(orphanedList()).toEqual([]);
		// when the page shrinks, the report goes away
		content.pagehuge0001 = [{ type: "p", children: [{ text: "small" }] }];
		w.schedule("pagehuge0001");
		await w.flushAll();
		expect(read("Huge.json")).toContain("small");
		expect(w.status().lastError).toBeNull();
	}, 60_000);
});

describe("a restored older database: edits before the first run, unreadable files, pages that outgrow the backup", () => {
	const orphanedList = (): string[] => {
		const base = join(root, ".orphaned");
		if (!existsSync(base)) return [];
		const out: string[] = [];
		const walk = (rel: string) => {
			for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
				const r = rel === "" ? e.name : `${rel}/${e.name}`;
				if (e.isDirectory()) walk(r);
				else out.push(r.split("/").slice(1).join("/"));
			}
		};
		walk("");
		return out.sort();
	};
	const orphanText = (name: string) => {
		const stamp = readdirSync(join(root, ".orphaned"))[0] as string;
		return readFileSync(join(root, ".orphaned", stamp, name), "utf8");
	};

	test("an edit on the restored database before the first run does not make the newer file look older", async () => {
		page("pagerest0001", "Plan", null, { updatedAt: 2000 });
		content.pagerest0001 = [{ type: "p", children: [{ text: "newer text" }] }];
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		const newer = read("Plan.json");
		// restored from an older copy (T1 = 1000), the process starts and sees the page at 1000...
		nodes.pagerest0001 = {
			...(nodes.pagerest0001 as NoteTreeNode),
			updatedAt: 1000,
		};
		content.pagerest0001 = [{ type: "p", children: [{ text: "older text" }] }];
		const b = make();
		b.scheduleAll();
		// ...the owner types before the first run reaches the page (T3 = 3000 is later than the file's 2000)
		nodes.pagerest0001 = {
			...(nodes.pagerest0001 as NoteTreeNode),
			updatedAt: 3000,
		};
		content.pagerest0001 = [
			{ type: "p", children: [{ text: "older text, edited" }] },
		];
		await b.flushAll();
		expect(read("Plan.json")).toContain("older text, edited");
		expect(orphanedList()).toEqual(["Plan.json"]);
		expect(orphanText("Plan.json")).toBe(newer);
		// the baseline is gone once the page is written: edits later on are ordinary
		nodes.pagerest0001 = {
			...(nodes.pagerest0001 as NoteTreeNode),
			updatedAt: 4000,
		};
		b.schedule("pagerest0001");
		await b.flushAll();
		expect(orphanedList()).toEqual(["Plan.json"]);
	});

	test("a page edited while this process runs is replaced as usual (no baseline problem)", async () => {
		page("pagerest0001", "Plan", null, { updatedAt: 1000 });
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		nodes.pagerest0001 = {
			...(nodes.pagerest0001 as NoteTreeNode),
			updatedAt: 2000,
		};
		content.pagerest0001 = [{ type: "p", children: [{ text: "edited" }] }];
		a.schedule("pagerest0001");
		await a.flushAll();
		nodes.pagerest0001 = {
			...(nodes.pagerest0001 as NoteTreeNode),
			updatedAt: 3000,
		};
		a.scheduleAll();
		await a.flushAll();
		expect(orphanedList()).toEqual([]);
	});

	test("a vouched file that the reader cannot read (a newer format) is kept, not replaced", async () => {
		page("pagerest0001", "Plan", null, { updatedAt: 2000 });
		const a = make();
		a.scheduleAll();
		await a.flushAll();
		a.stop();
		// the share holds a file of a later format; the manifest is changed to vouch for it
		const odd = JSON.stringify({ format: "neo-notes-page", version: 2 });
		writeFileSync(join(root, "Plan.json"), odd);
		const mf = join(root, ".neo-backup-manifest.json");
		const m = JSON.parse(readFileSync(mf, "utf8")) as {
			notes: Record<string, { path: string; hash: string }>;
		};
		(m.notes.pagerest0001 as { hash: string }).hash = createHash("sha256")
			.update(odd)
			.digest("hex");
		writeFileSync(mf, JSON.stringify(m));
		nodes.pagerest0001 = {
			...(nodes.pagerest0001 as NoteTreeNode),
			updatedAt: 2500,
		};
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(orphanText("Plan.json")).toBe(odd);
		expect(parseBackup(read("Plan.json")).ok).toBe(true);
	});

	test("a page that grows past the limit keeps its previous backup and its manifest entry", async () => {
		page("pagegrow0001", "Grow", null, { updatedAt: 1000 });
		const w = make();
		w.scheduleAll();
		await w.flushAll();
		const before = read("Grow.json");
		const manifestBefore = readFileSync(
			join(root, ".neo-backup-manifest.json"),
			"utf8",
		);
		nodes.pagegrow0001 = {
			...(nodes.pagegrow0001 as NoteTreeNode),
			updatedAt: 2000,
		};
		content.pagegrow0001 = [
			{ type: "p", children: [{ text: "x".repeat(65 * 1024 * 1024) }] },
		];
		w.schedule("pagegrow0001");
		await w.flushAll();
		expect(read("Grow.json")).toBe(before);
		expect(readFileSync(join(root, ".neo-backup-manifest.json"), "utf8")).toBe(
			manifestBefore,
		);
		expect(orphanedList()).toEqual([]);
		expect(w.status().lastError).toMatch(/Grow.*too large/);
		// and a restart does not take the page for gone
		w.stop();
		const b = make();
		b.scheduleAll();
		await b.flushAll();
		expect(read("Grow.json")).toBe(before);
		expect(orphanedList()).toEqual([]);
	}, 60_000);

	test("a page with more attachments than the reader accepts is skipped, not written", async () => {
		page("pagemany0001", "Many");
		content.pagemany0001 = Array.from({ length: 20_001 }, (_, i) => ({
			type: "img",
			url: `/api/notes/files/${i.toString(36).padStart(12, "0")}`,
			children: [{ text: "" }],
		}));
		const w = make({
			files: { lookup: (id: string) => ({ name: id, storedName: id }) },
		});
		w.scheduleAll();
		await w.flushAll();
		expect(existsSync(join(root, "Many.json"))).toBe(false);
		expect(w.status()).toMatchObject({ pending: 0 });
		expect(w.status().lastError).toMatch(/too many attachments/);
	});

	test("a failing store lookup while composing is retried, the page is not given up on", async () => {
		page("pageflaky001", "Flaky");
		content.pageflaky001 = [
			{
				type: "img",
				url: "/api/notes/files/abcdefghij12",
				children: [{ text: "" }],
			},
		];
		let calls = 0;
		const w = make({
			files: {
				lookup: () => {
					if (++calls === 1) throw new Error("database is locked");
					return { name: "Photo.png", storedName: "aa11.png" };
				},
			},
		});
		w.schedule("pageflaky001");
		await w.flushAll();
		expect(existsSync(join(root, "Flaky.json"))).toBe(false);
		expect(w.status()).toMatchObject({
			pending: 1,
			lastError: "database is locked",
		});
		await advance(5000, w);
		expect(read("Flaky.json")).toContain("Photo.png");
		expect(w.status()).toMatchObject({ pending: 0, lastError: null });
	});

	test("a manifest line cannot name something already set aside", () => {
		expect(manifestPathOk(".orphaned/2026-01-01T00-00-00-000Z/A.json")).toBe(
			false,
		);
		expect(manifestPathOk(".orphaned/x.md")).toBe(false);
		expect(manifestPathOk(".trash/A.json")).toBe(true);
	});
});
