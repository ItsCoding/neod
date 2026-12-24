import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	closeAll,
	drive,
	failure,
	held,
	never,
	resetShare,
	type ShareCall,
	share,
} from "../../test/faulty-share.js";
import { type BackupWriter, createBackupWriter } from "./backup.js";
import type { NoteTreeNode } from "./ports.js";

vi.mock("node:fs/promises", async (original) =>
	(await import("../../test/faulty-share.js")).faulty(await original()),
);

// What the writer does when the share hangs or fails. Time is fake: a deadline passes only when nothing real is on its way.
const DEADLINE_MS = 8000;
const MANIFEST = ".neo-backup-manifest.json";

let dir = "";
let root = "";
let kind: "nas" | "local" | "down" = "nas";
let shareName = "nas1";
let nodes: NoteTreeNode[] = [];
let bodies = new Map<string, string>();
const gone = new Set<string>();
let now = 0;
let writers: BackupWriter[] = [];

const id = (n: number) => `page${String(n).padStart(8, "0")}`;
const page = (n: number, title = `Page ${n}`): NoteTreeNode => ({
	id: id(n),
	parentId: null,
	kind: "page",
	title,
	trashedAt: null,
	updatedAt: 1,
});
const rename = (n: number, title: string) => {
	nodes = nodes.map((node) =>
		node.id === id(n) ? { ...node, title, updatedAt: 2 } : node,
	);
};
const remove = (n: number) => {
	nodes = nodes.filter((node) => node.id !== id(n));
	gone.add(id(n));
};

function make(): BackupWriter {
	const writer = createBackupWriter({
		tree: {
			nodes: () => nodes,
			get: (at) => nodes.find((n) => n.id === at) ?? null,
		},
		content: {
			slateJson: async (at) => [
				{ type: "p", children: [{ text: bodies.get(at) ?? "first" }] },
			],
		},
		files: { lookup: () => null },
		root: async () => ({
			kind,
			root,
			share: shareName,
			...(kind === "down" ? { warning: "The share is not mounted" } : {}),
		}),
		deleted: { has: (at) => gone.has(at) },
		clock: () => {
			now += 1000;
			return now;
		},
		timers: { set: () => 0, clear: () => {} },
		fileDeadlineMs: DEADLINE_MS,
	});
	writers.push(writer);
	return writer;
}
const run = (w: BackupWriter) => drive(w.flushAll(), DEADLINE_MS);
/** A writer that has backed up `nodes` as they are now. */
async function backedUp(): Promise<BackupWriter> {
	const w = make();
	for (const n of nodes) w.schedule(n.id);
	await run(w);
	expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	return w;
}
const ask = (w: BackupWriter, ...pages: number[]) => {
	for (const n of pages) w.schedule(id(n));
};
/** Every file below the root, `.tmp/` and `.orphaned/` too, without the manifest. */
const files = (at = root): string[] =>
	readdirSync(at, { withFileTypes: true }).flatMap((e) => {
		const path = join(at, e.name);
		if (e.isDirectory()) return files(path);
		return e.name === MANIFEST ? [] : [relative(root, path)];
	});
const live = () => files().filter((f) => !f.startsWith("."));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const manifest = () => read(MANIFEST);
const isPageFile = (call: ShareCall) =>
	call.path.startsWith(`${root}/`) &&
	call.path.endsWith(".json") &&
	!call.path.endsWith(MANIFEST);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	dir = mkdtempSync(join(tmpdir(), "neo-notes-nas-"));
	root = join(dir, "neo-notes");
	mkdirSync(root);
	kind = "nas";
	shareName = "nas1";
	nodes = [page(1)];
	bodies = new Map();
	gone.clear();
	now = 0;
	writers = [];
	resetShare();
});
afterEach(async () => {
	resetShare();
	for (const w of writers) w.stop();
	await closeAll();
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

describe("calls that do not come back are counted across runs", () => {
	test("30 pages whose lstat hangs on a share that answers: three calls out, then no run starts until one is back", async () => {
		nodes = Array.from({ length: 30 }, (_, i) => page(i + 1));
		const w = await backedUp();
		for (const n of nodes) bodies.set(n.id, "edited");
		const out: (() => Promise<void>)[] = [];
		let started = 0;
		share.fault = (call) => {
			if (call.op !== "lstat" || !isPageFile(call)) return undefined;
			started++;
			const h = held(call);
			out.push(h.release);
			return h.promise;
		};
		for (const n of nodes) w.schedule(n.id);
		await run(w);
		expect(started).toBe(3);
		for (let retry = 0; retry < 20; retry++) {
			w.schedule(id(retry + 1));
			await run(w);
		}
		expect(started).toBe(3);
		expect(w.status().lastError).toBe(
			"3 file calls on the NAS share nas1 have not come back; neod waits for them. If this stays, restart the NAS or neod",
		);
		expect(w.status().pending).toBe(30);
		share.fault = null;
		await Promise.all(out.map((release) => release()));
		await run(w);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
		expect(live()).toHaveLength(30);
		for (const file of live()) expect(read(file)).toContain("edited");
	});

	test.each([
		["nas", "The NAS share is not answering"],
		["local", "The disk with the notes is not answering"],
	] as const)(
		"%s: the storage does not answer, so the run ends at the first call that hangs",
		async (where, message) => {
			kind = where;
			nodes = [page(1), page(2), page(3)];
			const w = await backedUp();
			for (const n of nodes) bodies.set(n.id, "edited");
			let started = 0;
			share.fault = (call) => {
				if (call.op === "statfs") return never();
				if (call.op !== "lstat" || !isPageFile(call)) return undefined;
				started++;
				return never();
			};
			ask(w, 1, 2, 3);
			await run(w);
			expect(started).toBe(1);
			expect(w.status()).toMatchObject({ lastError: message, pending: 3 });
			// the next run asks first, and starts nothing while there is no answer
			await run(w);
			expect(started).toBe(1);
			expect(w.status().lastError).toBe(message);
		},
	);

	/** Lets real calls finish, then lets the deadline of what hangs pass. */
	const expire = async () => {
		for (let idle = 0; idle < 4; idle = share.busy === 0 ? idle + 1 : 0)
			await new Promise((resolve) => setImmediate(resolve));
		await vi.advanceTimersByTimeAsync(DEADLINE_MS + 1);
	};

	test("calls out on a share hold nothing on the storage chosen after it", async () => {
		const w = await backedUp();
		nodes = [page(1), page(2)];
		// the write of the list never comes back on this share
		share.fault = (call) =>
			call.op === "rename" && call.to?.endsWith(MANIFEST) ? never() : undefined;
		ask(w, 2);
		await run(w);
		share.fault = null;
		// no share any more: the folder on this machine
		kind = "local";
		root = join(dir, "local");
		mkdirSync(root);
		ask(w, 1, 2);
		await run(w);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
		expect(live()).toEqual(["Page 1.json", "Page 2.json"]);
	});

	test("three calls out name the storage they are on, not the one chosen now", async () => {
		nodes = [page(1), page(2), page(3)];
		const w = await backedUp();
		for (const n of nodes) bodies.set(n.id, "edited");
		share.fault = (call) =>
			call.op === "lstat" && isPageFile(call) ? never() : undefined;
		ask(w, 1, 2, 3);
		await run(w);
		share.fault = null;
		kind = "local";
		root = join(dir, "local");
		mkdirSync(root);
		ask(w, 1);
		await run(w);
		expect(w.status().lastError).toContain(
			"3 file calls on the NAS share nas1 have not come back",
		);
	});

	test.each(["handle.sync", "open"])(
		"the clean-up behind a late %s is counted, and holds the page it was made for",
		async (hangs) => {
			nodes = [page(1), page(2)];
			const w = await backedUp();
			bodies.set(id(1), "edited");
			let out: (() => Promise<void>) | undefined;
			let cleanUp = false;
			share.fault = (call) => {
				if (!call.path.includes("/.tmp/bk-")) return undefined;
				// the share is slow once, and then the removal of the temporary file does not come back
				if (call.op === "unlink") {
					cleanUp = true;
					return never();
				}
				if (out || call.op !== hangs) return undefined;
				const h = held(call);
				out = h.release;
				return h.promise;
			};
			ask(w, 1);
			await run(w);
			await out?.();
			await expire();
			expect(cleanUp).toBe(true);
			bodies.set(id(2), "edited");
			ask(w, 1, 2);
			await run(w);
			expect(read("Page 2.json")).toContain("edited");
			expect(read("Page 1.json")).not.toContain("edited");
			expect(w.status()).toMatchObject({ pending: 1 });
			expect(w.status().lastError).toContain("earlier call");
		},
	);

	test("a hung clean-up is waited for, not repeated: a write that hangs leaves one call out", async () => {
		const w = make();
		let cleanUps = 0;
		share.fault = (call) => {
			if (call.op === "statfs") return never();
			if (call.path.includes("/.tmp/bk-")) {
				if (call.op === "handle.sync") return never();
				if (call.op === "handle.close" || call.op === "unlink") cleanUps++;
			}
			return undefined;
		};
		ask(w, 1);
		await run(w);
		expect(cleanUps).toBe(0);
		expect(w.status().pending).toBe(1);
	});
});

describe("a page that did not answer", () => {
	/** The order in which the writer touched the page files, by name. */
	const touched: string[] = [];
	const record = (call: ShareCall) => {
		const name = call.path.slice(root.length + 1);
		if (isPageFile(call) && call.op === "lstat" && !name.startsWith("."))
			touched.push(name);
	};

	test.each([
		["a deleted page", () => remove(1), "Page 1.json"],
		["a moved page", () => rename(1, "Renamed"), "Page 1.json"],
	])(
		"%s goes to the end of the next run and is left alone while its call is out",
		async (_what, change, file) => {
			nodes = [page(1), page(2), page(3)];
			const w = await backedUp();
			change();
			bodies.set(id(2), "edited");
			bodies.set(id(3), "edited");
			let out: (() => Promise<void>) | undefined;
			share.fault = (call) => {
				record(call);
				if (out || call.op !== "readFile" || !call.path.endsWith(file))
					return undefined;
				const h = held(call);
				out = h.release;
				return h.promise;
			};
			ask(w, 1, 2, 3);
			touched.length = 0;
			await run(w);
			expect(read("Page 2.json")).toContain("edited");
			// still out: nothing touches this page
			touched.length = 0;
			ask(w, 1, 2, 3);
			bodies.set(id(2), "again");
			await run(w);
			expect(touched).not.toContain(file);
			expect(read("Page 2.json")).toContain("again");
			expect(w.status()).toMatchObject({ pending: 1 });
			// back: it is done, after the others
			await out?.();
			touched.length = 0;
			bodies.set(id(2), "third");
			ask(w, 1, 2, 3);
			await run(w);
			expect(touched.indexOf(file)).toBeGreaterThan(
				touched.lastIndexOf("Page 3.json"),
			);
			expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
			expect(existsSync(join(root, file))).toBe(false);
		},
	);

	test("a late unlink of a deleted page never removes the copy of the page that took its name", async () => {
		nodes = [page(1, "Plan")];
		const w = await backedUp();
		remove(1);
		let out: (() => Promise<void>) | undefined;
		share.fault = (call) => {
			if (out || call.op !== "unlink" || !call.path.endsWith("Plan.json"))
				return undefined;
			const h = held(call);
			out = h.release;
			return h.promise;
		};
		ask(w, 1);
		await run(w);
		nodes = [page(2, "Plan")];
		bodies.set(id(2), "the new plan");
		ask(w, 2);
		await run(w);
		await out?.();
		await run(w);
		await run(w);
		expect(read("Plan.json")).toContain("the new plan");
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});
});

describe("what a run left in .tmp/", () => {
	test("unfinished writes are removed; a whole copy of a page the database does not know is set aside", async () => {
		const w = await backedUp();
		const whole = read("Page 1.json");
		const unknown = whole.replaceAll(id(1), id(9));
		writeFileSync(join(root, ".tmp/bk-half"), whole.slice(0, 20));
		writeFileSync(join(root, ".tmp/bk-known"), whole);
		writeFileSync(join(root, ".tmp/bk-unknown"), unknown);
		bodies.set(id(1), "edited");
		ask(w, 1);
		await run(w);
		expect(files().filter((f) => f.startsWith(".tmp/"))).toEqual([]);
		const aside = files().filter((f) => f.startsWith(".orphaned/"));
		expect(aside.map((f) => f.split("/").at(-1))).toEqual(["bk-unknown"]);
		expect(read(aside[0] as string)).toBe(unknown);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});

	test("a whole copy later than the database has, or of a newer neod, is set aside; a spent list is removed", async () => {
		const w = await backedUp();
		const whole = JSON.parse(read("Page 1.json"));
		const later = JSON.stringify({ ...whole, updatedAt: 99 });
		const newer = JSON.stringify({ ...whole, version: 2, blocks: [] });
		const newerList = JSON.stringify({ version: 2, notes: {} });
		writeFileSync(join(root, ".tmp/bk-later"), later);
		writeFileSync(join(root, ".tmp/bk-newer"), newer);
		writeFileSync(join(root, ".tmp/bk-newer-list"), newerList);
		writeFileSync(join(root, ".tmp/bk-list"), manifest());
		bodies.set(id(1), "edited");
		ask(w, 1);
		await run(w);
		expect(files().filter((f) => f.startsWith(".tmp/"))).toEqual([]);
		const aside = files()
			.filter((f) => f.startsWith(".orphaned/"))
			.sort();
		expect(aside.map((f) => f.split("/").at(-1))).toEqual([
			"bk-later",
			"bk-newer",
			"bk-newer-list",
		]);
		expect(aside.map(read)).toEqual([later, newer, newerList]);
	});

	test("one that never answers does not stop the backup of the pages", async () => {
		const w = await backedUp();
		writeFileSync(join(root, ".tmp/bk-bad"), "{");
		share.fault = (call) =>
			call.op === "lstat" && call.path.endsWith("bk-bad") ? never() : undefined;
		nodes = [page(1), page(2)];
		ask(w, 2);
		await run(w);
		expect(read("Page 2.json")).toContain("first");
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
		// still out: not asked for again
		bodies.set(id(2), "edited");
		ask(w, 2);
		await run(w);
		expect(read("Page 2.json")).toContain("edited");
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});

	test("one whose call is still out is left alone", async () => {
		nodes = [page(1), page(2)];
		const w = await backedUp();
		bodies.set(id(1), "edited");
		share.fault = (call) =>
			call.op === "rename" && call.to === join(root, "Page 1.json")
				? never()
				: undefined;
		ask(w, 1);
		await run(w);
		bodies.set(id(2), "edited");
		ask(w, 2);
		await run(w);
		expect(read("Page 2.json")).toContain("edited");
		expect(files().filter((f) => f.startsWith(".tmp/bk-"))).toHaveLength(1);
	});
});

describe("a write that lands after its run ended", () => {
	const firstWrite = async () => {
		nodes = [page(1), page(2)];
		return make();
	};
	const changedPage = async () => {
		nodes = [page(1), page(2)];
		const w = await backedUp();
		bodies.set(id(1), "edited");
		return w;
	};
	const movedPage = async () => {
		nodes = [page(1), page(2)];
		const w = await backedUp();
		rename(1, "Moved");
		return w;
	};

	describe.each([
		["a first write", firstWrite, "Page 1.json"],
		["a write over the old copy", changedPage, "Page 1.json"],
		["the last step of a move", movedPage, "Moved.json"],
	])("%s", (_what, setup, file) => {
		/** The rename that puts `file` in place is held back until the run is over. */
		async function late() {
			const w = await setup();
			let out: (() => Promise<void>) | undefined;
			share.fault = (call) => {
				if (out || call.op !== "rename" || call.to !== join(root, file))
					return undefined;
				const h = held(call);
				out = h.release;
				return h.promise;
			};
			ask(w, 1);
			await run(w);
			expect(w.status().pending).toBe(1);
			return { w, land: async () => await out?.() };
		}

		test("the page is deleted for good: the file goes with it", async () => {
			const { w, land } = await late();
			remove(1);
			ask(w, 1);
			// still out: waited for, not forgotten
			await run(w);
			expect(w.status().pending).toBe(1);
			await land();
			await run(w);
			expect(live()).not.toContain(file);
			expect(manifest()).not.toContain(id(1));
			expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
		});

		test("the page is renamed: only the new name stays", async () => {
			const { w, land } = await late();
			rename(1, "Last");
			ask(w, 1);
			await land();
			await run(w);
			expect(live().filter((f) => f !== "Page 2.json")).toEqual(["Last.json"]);
			expect(files().filter((f) => f.startsWith(".orphaned/"))).toEqual([]);
			expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
		});
	});
});

describe("the message names the page", () => {
	test("a call that did not answer, and then waiting for it: the title is in front, with what helps", async () => {
		nodes = [page(1, "Shopping"), page(2)];
		const w = await backedUp();
		bodies.set(id(1), "edited");
		share.fault = (call) =>
			call.op === "readFile" && call.path.endsWith("Shopping.json")
				? never()
				: undefined;
		ask(w, 1);
		await run(w);
		expect(w.status().lastError).toBe(
			'"Shopping": A file of the notes storage did not answer in time',
		);
		await run(w);
		expect(w.status().lastError).toBe(
			'"Shopping": Still waiting for an earlier call for this page. If this stays, restart the NAS or neod',
		);
	});

	test("a page that is gone is named by its file, on this machine with its own advice", async () => {
		kind = "local";
		nodes = [page(1, "Shopping"), page(2)];
		const w = await backedUp();
		remove(1);
		share.fault = (call) =>
			call.op === "readFile" && call.path.endsWith("Shopping.json")
				? never()
				: undefined;
		ask(w, 1);
		await run(w);
		await run(w);
		expect(w.status().lastError).toBe(
			'"Shopping": Still waiting for an earlier call for this page. If this stays, restart neod',
		);
	});
});

describe("files that were being moved", () => {
	test("a run that ends in the middle keeps the parked file, and the next one sets it aside", async () => {
		const w = await backedUp();
		const before = read("Page 1.json");
		rename(1, "Renamed");
		bodies.set(id(1), "edited");
		share.fault = (call) => {
			if (call.op === "statfs") return never();
			// neither the move into place nor anything after it answers
			return call.op === "rename" && call.to?.endsWith("Renamed.json")
				? never()
				: undefined;
		};
		ask(w, 1);
		await run(w);
		const parked = files().filter((f) => f.startsWith(".tmp/mv-"));
		expect(parked).toHaveLength(1);
		expect(parked[0]).toMatch(/-Page 1\.json$/);
		expect(read(parked[0] as string)).toBe(before);
		// a restart of neod: the share answers again
		share.fault = null;
		const next = make();
		// nothing is out on this folder for the new writer
		ask(next, 1);
		await run(next);
		expect(files().filter((f) => f.startsWith(".tmp/"))).toEqual([]);
		const aside = files().filter((f) => f.startsWith(".orphaned/"));
		expect(aside).toHaveLength(1);
		expect(read(aside[0] as string)).toBe(before);
		expect(live()).toEqual(["Renamed.json"]);
		expect(read("Renamed.json")).toContain("edited");
	});

	test("a parked file whose move into place is still out is left alone by the next run", async () => {
		await backedUp();
		const w = make();
		rename(1, "Renamed");
		let moves = 0;
		let out: (() => Promise<void>) | undefined;
		share.fault = (call) => {
			if (call.op !== "rename" || !call.path.includes("/.tmp/mv-"))
				return undefined;
			moves++;
			if (out) return undefined;
			const h = held(call);
			out = h.release;
			return h.promise;
		};
		ask(w, 1);
		await run(w);
		await run(w);
		expect(moves).toBe(1);
		await out?.();
		await run(w);
		expect(live()).toEqual(["Renamed.json"]);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});

	test("a move that fails both ways keeps the file in .tmp/", async () => {
		const w = await backedUp();
		const before = read("Page 1.json");
		rename(1, "Renamed");
		share.fault = (call) =>
			call.op === "rename" && call.path.includes("/.tmp/mv-")
				? Promise.reject(failure("EIO"))
				: undefined;
		ask(w, 1);
		await run(w);
		const parked = files().filter((f) => f.startsWith(".tmp/mv-"));
		expect(parked.map(read)).toEqual([before]);
		expect(w.status().pending).toBe(1);
	});

	test("a file is not put back where another move is still on its way", async () => {
		nodes = [page(1), page(2)];
		bodies.set(id(2), "the second page");
		const w = await backedUp();
		const second = read("Page 2.json");
		// the two swap their names
		rename(1, "Page 2");
		rename(2, "Page 1");
		let out: (() => Promise<void>) | undefined;
		share.fault = (call) => {
			if (call.op !== "rename" || !call.path.includes("/.tmp/mv-"))
				return undefined;
			// the first page's file is on its way into the second one's place and does not answer
			if (!out && call.to?.endsWith("/Page 2.json")) {
				const h = held(call);
				out = h.release;
				return h.promise;
			}
			return call.to?.endsWith("/Page 1.json")
				? Promise.reject(failure("EIO"))
				: undefined;
		};
		ask(w, 1, 2);
		await run(w);
		share.fault = null;
		// the late move lands now
		await out?.();
		expect(files().map(read)).toContain(second);
		await run(w);
		await run(w);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
		expect(files().map(read)).toContain(second);
	});

	test("a folder rename that ends in the middle keeps its pages pending", async () => {
		const folder = (title: string): NoteTreeNode => ({
			...page(9, title),
			kind: "folder",
		});
		nodes = [folder("Old"), { ...page(1), parentId: id(9) }];
		const w = await backedUp();
		nodes = [folder("New"), { ...page(1), parentId: id(9) }];
		share.fault = (call) => {
			if (call.op === "statfs") return never();
			// the file is moved, then writing it anew hangs
			return call.op === "handle.sync" ? never() : undefined;
		};
		// only the folder is named: its page is found by where its file is
		ask(w, 9);
		await run(w);
		expect(w.status().lastError).toBe("The NAS share is not answering");
		// the folder that was named, and the page
		expect(w.status().pending).toBe(2);
	});

	test("putting a file back never lands on what is there by then", async () => {
		const w = await backedUp();
		rename(1, "Renamed");
		share.fault = (call) => {
			if (call.op !== "rename" || !call.to?.endsWith("Renamed.json"))
				return undefined;
			writeFileSync(join(root, "Page 1.json"), "somebody else's file");
			return Promise.reject(failure("EIO"));
		};
		ask(w, 1);
		await run(w);
		expect(read("Page 1.json")).toBe("somebody else's file");
	});

	test("a check of the set-aside place that fails is not taken for a free place", async () => {
		const w = await backedUp();
		writeFileSync(join(root, "Page 1.json"), "edited by hand");
		bodies.set(id(1), "edited");
		let moved = 0;
		share.fault = (call) => {
			if (call.op === "rename" && call.to?.includes("/.orphaned/")) moved++;
			return call.op === "lstat" &&
				call.path.includes("/.orphaned/") &&
				call.path.endsWith("/Page 1.json")
				? Promise.reject(failure("ESTALE"))
				: undefined;
		};
		ask(w, 1);
		await run(w);
		expect(moved).toBe(0);
		expect(read("Page 1.json")).toBe("edited by hand");
		expect(w.status().pending).toBe(1);
	});
});

describe("the storage changes or goes away during a run", () => {
	/** The mount goes away: the folder it was bound to is there, and empty. Returns how to bring the share back. */
	const unmount = () => {
		const away = join(dir, "away");
		renameSync(root, away);
		mkdirSync(root);
		kind = "down";
		return () => {
			rmSync(root, { recursive: true });
			renameSync(away, root);
			kind = "nas";
		};
	};
	const listed = () => Object.keys(JSON.parse(manifest()).notes).sort();

	test("another share is chosen mid-run: its list is not written over by the run's", async () => {
		nodes = [page(1), page(2), page(9)];
		const w = await backedUp();
		// deleted for good while the owner had another share chosen: the copy on the first one still has to go
		const listOfA = manifest();
		remove(9);
		const shareA = join(dir, "a");
		renameSync(root, shareA);
		mkdirSync(root);
		shareName = "nas2";
		let back = false;
		share.fault = (call) => {
			if (back || call.op !== "rename" || !call.to?.endsWith("Page 1.json"))
				return undefined;
			back = true;
			// the write lands on the second share, then the first one is chosen again
			return call.run().then((value) => {
				renameSync(root, join(dir, "b"));
				renameSync(shareA, root);
				shareName = "nas1";
				return value;
			});
		};
		ask(w, 1, 2);
		await run(w);
		expect(manifest()).toBe(listOfA);
		expect(w.status().lastError).toBe(
			"The notes storage changed during the backup; neod runs it again",
		);
		await run(w);
		expect(live()).toEqual(["Page 1.json", "Page 2.json"]);
		expect(listed()).toEqual([id(1), id(2)]);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});

	test.each([
		["deleted for good", () => remove(1), ["Page 2.json"]],
		["renamed", () => rename(1, "Renamed"), ["Page 2.json", "Renamed.json"]],
	])(
		"a page that is %s while the mount is away keeps its line, and is done when the share is back",
		async (_what, change, expected) => {
			nodes = [page(1), page(2)];
			const w = await backedUp();
			change();
			let restore: (() => void) | undefined;
			share.fault = (call) => {
				if (
					!restore &&
					call.op === "lstat" &&
					call.path.endsWith("Page 1.json")
				)
					restore = unmount();
				return undefined;
			};
			ask(w, 1);
			await run(w);
			expect(w.status()).toMatchObject({
				lastError: "The share is not mounted",
				pending: 1,
			});
			share.fault = null;
			restore?.();
			await run(w);
			expect(live().sort()).toEqual(expected);
			expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
		},
	);

	test("a share that is away for a moment mid-run does not cost the lines already noted", async () => {
		const w = await backedUp();
		nodes = [page(1), page(4), page(5)];
		share.fault = (call) => {
			if (call.op !== "rename" || !call.to?.endsWith("Page 5.json"))
				return undefined;
			return call.run().then((value) => {
				kind = "down";
				return value;
			});
		};
		ask(w, 4, 5);
		await run(w);
		share.fault = null;
		kind = "nas";
		remove(4);
		ask(w, 4);
		await run(w);
		expect(live().sort()).toEqual(["Page 1.json", "Page 5.json"]);
		expect(listed()).toEqual([id(1), id(5)]);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});

	test("a late write is not given up because the mount was away when it was looked for", async () => {
		nodes = [page(1), page(2)];
		const w = make();
		let out: (() => Promise<void>) | undefined;
		share.fault = (call) => {
			if (out || call.op !== "rename" || !call.to?.endsWith("Page 1.json"))
				return undefined;
			const h = held(call);
			out = h.release;
			return h.promise;
		};
		ask(w, 1);
		await run(w);
		await out?.();
		remove(1);
		let restore: (() => void) | undefined;
		share.fault = (call) => {
			if (
				!restore &&
				call.op === "lstat" &&
				call.path.endsWith("Page 1.json")
			)
				restore = unmount();
			return undefined;
		};
		ask(w, 1);
		await run(w);
		share.fault = null;
		restore?.();
		await run(w);
		expect(live()).toEqual([]);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});

	test("a list not found because the mount went away is not an empty list", async () => {
		nodes = [page(1), page(2)];
		await backedUp();
		// after a restart of neod
		const w = make();
		let restore: (() => void) | undefined;
		share.fault = (call) => {
			if (!restore && call.op === "readFile" && call.path.endsWith(MANIFEST))
				restore = unmount();
			return undefined;
		};
		ask(w, 1);
		await run(w);
		share.fault = null;
		restore?.();
		bodies.set(id(1), "edited");
		await run(w);
		expect(listed()).toEqual([id(1), id(2)]);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});
});

describe("the list of backed-up pages", () => {
	test.each(["EIO", "ESTALE", "EACCES", "a timeout"])(
		"%s on reading it: nothing is written, and it is not taken for empty",
		async (fault) => {
			await backedUp();
			const list = manifest();
			rename(1, "Renamed");
			const w = make();
			share.fault = (call) => {
				if (call.op !== "readFile" || !call.path.endsWith(MANIFEST))
					return undefined;
				return fault === "a timeout" ? never() : Promise.reject(failure(fault));
			};
			ask(w, 1);
			await run(w);
			// a list that does not answer is not one to move away
			expect(w.status().lastError).toContain(
				fault === "a timeout"
					? "did not answer in time"
					: `could not be read (${fault})`,
			);
			if (fault === "a timeout")
				expect(w.status().lastError).toBe(
					"A file on the NAS share nas1 did not answer in time. If this stays, restart the NAS or neod",
				);
			await run(w);
			expect(manifest()).toBe(list);
			expect(live()).toEqual(["Page 1.json"]);
			expect(w.status().pending).toBe(1);
		},
	);

	test("a list that is a JSON array is damaged, not empty", async () => {
		await backedUp();
		writeFileSync(join(root, MANIFEST), '{"version":1,"notes":[]}');
		const w = make();
		ask(w, 1);
		await run(w);
		expect(manifest()).toBe('{"version":1,"notes":[]}');
		expect(w.status().lastError).toContain("damaged or half-written");
	});

	test("a list of a later version is left as it is, not read as this one", async () => {
		await backedUp();
		const later = `{"version":2,"notes":{"${id(1)}":{"file":"Page 1.json"}},"history":[]}\n`;
		writeFileSync(join(root, MANIFEST), later);
		const w = make();
		ask(w, 1);
		await run(w);
		expect(manifest()).toBe(later);
		expect(w.status().lastError).toContain(
			"written by another version of neod",
		);
		expect(w.status().lastError).toContain("Update neod to go on");
		expect(w.status().pending).toBe(1);
	});

	test("another share on the same path has its own list", async () => {
		const w = await backedUp();
		// the owner chooses another share: the same folder now shows other files and another list
		rmSync(root, { recursive: true });
		mkdirSync(root);
		const other = `{"version":1,"notes":{"page00000009":{"path":"Theirs.json","hash":"${"a".repeat(64)}"}}}\n`;
		writeFileSync(join(root, MANIFEST), other);
		shareName = "nas2";
		ask(w, 1);
		await run(w);
		expect(Object.keys(JSON.parse(manifest()).notes).sort()).toEqual([
			id(1),
			id(9),
		]);
	});

	test("a write of the list that is still out is not overtaken by a newer one", async () => {
		const w = await backedUp();
		nodes = [page(1), page(2)];
		let out: (() => Promise<void>) | undefined;
		let writes = 0;
		share.fault = (call) => {
			if (call.op !== "rename" || !call.to?.endsWith(MANIFEST))
				return undefined;
			writes++;
			if (out) return undefined;
			const h = held(call);
			out = h.release;
			return h.promise;
		};
		ask(w, 2);
		await run(w);
		nodes = [page(1), page(2), page(3)];
		ask(w, 3);
		await run(w);
		expect(writes).toBe(1);
		expect(w.status().lastError).toBe(
			"Still waiting for the list of backed-up pages on the NAS share nas1. If this stays, restart the NAS or neod",
		);
		await out?.();
		await run(w);
		expect(Object.keys(JSON.parse(manifest()).notes).sort()).toEqual([
			id(1),
			id(2),
			id(3),
		]);
		expect(w.status()).toMatchObject({ lastError: null, pending: 0 });
	});
});
