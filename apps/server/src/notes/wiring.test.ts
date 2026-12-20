import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { parseBackup } from "./backup-format.js";
import { createNotesEvents, type NotesChange } from "./events.js";
import { createNoteContentSource, createNoteTreeReader } from "./readers.js";
import { createNotesFilesService } from "./status.js";
import { createNotesStore } from "./store.js";
import {
	followNotes,
	rebindWhenMounted,
	startSweeper,
	stopBackup,
} from "./wiring.js";

describe("followNotes", () => {
	const kinds: NotesChange["kind"][] = [
		"content",
		"tree",
		"trashed",
		"restored",
		"deleted",
	];

	test.each(kinds)("a %s change schedules every id it names", (kind) => {
		const events = createNotesEvents();
		const schedule = vi.fn();
		followNotes(events, { schedule });
		events.emit({ kind, ids: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"] });
		expect(schedule.mock.calls).toEqual([["aaaaaaaaaaaa"], ["bbbbbbbbbbbb"]]);
	});

	test("after unsubscribing nothing is scheduled", () => {
		const events = createNotesEvents();
		const schedule = vi.fn();
		const stop = followNotes(events, { schedule });
		stop();
		events.emit({ kind: "content", ids: ["aaaaaaaaaaaa"] });
		expect(schedule).not.toHaveBeenCalled();
	});

	test("a writer that throws does not stop the edit (the events swallow it)", () => {
		const events = createNotesEvents();
		followNotes(events, {
			schedule: () => {
				throw new Error("boom");
			},
		});
		expect(() =>
			events.emit({ kind: "tree", ids: ["aaaaaaaaaaaa"] }),
		).not.toThrow();
	});
});

describe("stopBackup", () => {
	test("exports what is pending, then stops the writer", async () => {
		const order: string[] = [];
		await stopBackup({
			flushAll: async () => void order.push("flush"),
			stop: () => void order.push("stop"),
		});
		expect(order).toEqual(["flush", "stop"]);
	});

	test("a flush that hangs is let go after the deadline and the writer still stops", async () => {
		const stop = vi.fn();
		await stopBackup({ flushAll: () => new Promise<void>(() => {}), stop }, 20);
		expect(stop).toHaveBeenCalledOnce();
	});

	test("a flush that fails does not stop the shutdown", async () => {
		const stop = vi.fn();
		await stopBackup(
			{ flushAll: () => Promise.reject(new Error("no")), stop },
			20,
		);
		expect(stop).toHaveBeenCalledOnce();
	});
});

/** The editor tree in a backup file (the test fails when the file is not a valid backup). */
function contentOf(file: string): unknown[] {
	const parsed = parseBackup(readFileSync(file, "utf8"));
	if (!parsed.ok) throw new Error(parsed.reason);
	return parsed.file.content;
}

describe("the JSON backup follows the notes (store, Yjs update, backup, files)", () => {
	let dir = "";
	let localDir = "";
	let db: ReturnType<typeof openDb>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "neo-notes-wire-"));
		localDir = join(dir, "notes");
		db = openDb(":memory:");
		runMigrations(db);
	});
	afterEach(() => {
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function setup() {
		let now = 1_800_000_000_000;
		const store = createNotesStore(db, { clock: () => ++now });
		const events = createNotesEvents();
		const files = createNotesFilesService({
			db,
			nas: null,
			localDir,
			clock: () => now,
			tree: createNoteTreeReader(store),
			content: createNoteContentSource(store),
			backup: { deleted: { has: (id: string) => store.wasDeleted(id) } },
		});
		followNotes(events, files.backup);
		return { store, events, files };
	}

	/** What the sync socket does for an edit: save the update, then say the content changed. */
	function type(
		s: ReturnType<typeof setup>,
		id: string,
		doc: Y.Doc,
		nodes: unknown[],
	) {
		const before = Y.encodeStateVector(doc);
		const text = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		text.applyDelta([
			{ retain: text.length },
			...slateNodesToInsertDelta(nodes as never),
		]);
		s.store.appendUpdate(id, Y.encodeStateAsUpdate(doc, before));
		s.events.emit({ kind: "content", ids: [id] });
	}

	test("an edit, a rename, the trash, a restore and a delete for good reach the file", async () => {
		const s = setup();
		const folder = s.store.create({
			parentId: null,
			kind: "folder",
			title: "Work",
		});
		s.events.emit({ kind: "tree", ids: [folder.id] });
		const page = s.store.create({
			parentId: folder.id,
			kind: "page",
			title: "Plan",
		});
		s.events.emit({ kind: "tree", ids: [page.id] });
		const doc = new Y.Doc();
		type(s, page.id, doc, [
			{ type: "h2", children: [{ text: "Goals" }] },
			{
				type: "p",
				children: [{ text: "Ship it " }, { text: "now", bold: true }],
			},
		]);
		expect(s.files.backup.status().pending).toBe(2);
		await s.files.backup.flushAll();
		const file = join(localDir, "Work", "Plan.json");
		expect(contentOf(file)).toEqual([
			{ type: "h2", children: [{ text: "Goals" }] },
			{
				type: "p",
				children: [{ text: "Ship it " }, { text: "now", bold: true }],
			},
		]);
		expect(s.files.backup.status()).toMatchObject({
			pending: 0,
			lastError: null,
		});

		// more typing is picked up
		type(s, page.id, doc, [{ type: "p", children: [{ text: "Second" }] }]);
		await s.files.backup.flushAll();
		expect(readFileSync(file, "utf8")).toContain("Second");
		expect(contentOf(file)).toHaveLength(3);

		// a folder rename moves the page (the events list the subtree)
		s.store.rename(folder.id, "Projects");
		s.events.emit({ kind: "tree", ids: [folder.id, page.id] });
		await s.files.backup.flushAll();
		expect(existsSync(file)).toBe(false);
		expect(existsSync(join(localDir, "Projects", "Plan.json"))).toBe(true);

		// the trash
		const ids = s.store.trash(folder.id);
		s.events.emit({ kind: "trashed", ids });
		await s.files.backup.flushAll();
		expect(existsSync(join(localDir, "Projects", "Plan.json"))).toBe(false);
		expect(existsSync(join(localDir, ".trash", "Projects", "Plan.json"))).toBe(
			true,
		);

		// and back
		s.events.emit({ kind: "restored", ids: s.store.restore(folder.id) });
		await s.files.backup.flushAll();
		expect(existsSync(join(localDir, "Projects", "Plan.json"))).toBe(true);
		expect(existsSync(join(localDir, ".trash", "Projects", "Plan.json"))).toBe(
			false,
		);

		// gone for good: the ids that vanished are scheduled, so the file goes
		s.events.emit({ kind: "trashed", ids: s.store.trash(folder.id) });
		await s.files.backup.flushAll();
		s.events.emit({ kind: "deleted", ids: s.store.deleteForever(folder.id) });
		await s.files.backup.flushAll();
		expect(existsSync(join(localDir, ".trash", "Projects", "Plan.json"))).toBe(
			false,
		);
		expect(s.files.backup.status().pending).toBe(0);
	});

	test("the same page written again after a restart of the writer is skipped by its hash, not duplicated", async () => {
		const s = setup();
		const page = s.store.create({
			parentId: null,
			kind: "page",
			title: "Solo",
		});
		type(s, page.id, new Y.Doc(), [
			{ type: "p", children: [{ text: "once" }] },
		]);
		await s.files.backup.flushAll();
		const file = join(localDir, "Solo.json");
		const first = readFileSync(file, "utf8");
		expect(contentOf(file)).toEqual([
			{ type: "p", children: [{ text: "once" }] },
		]);
		s.files.backup.scheduleAll();
		await s.files.backup.flushAll();
		expect(readFileSync(file, "utf8")).toBe(first);
	});

	test("a share that is chosen but down gets no local copy", async () => {
		const s = setup();
		const { setting } = await import("../db/schema.js");
		db.insert(setting)
			.values({ key: "notes.storage", value: { share: "nas1" }, updatedAt: 1 })
			.run();
		const page = s.store.create({
			parentId: null,
			kind: "page",
			title: "Held",
		});
		type(s, page.id, new Y.Doc(), [{ type: "p", children: [{ text: "x" }] }]);
		await s.files.backup.flushAll();
		expect(existsSync(localDir)).toBe(false);
		expect(s.files.backup.status().lastError).toMatch(/nas1/);
		expect(s.files.backup.status().pending).toBeGreaterThan(0);
		s.files.backup.stop();
	});
});

describe("startSweeper", () => {
	test("runs once after the first delay and then on the interval, one pass at a time", async () => {
		vi.useFakeTimers();
		try {
			let release: () => void = () => {};
			const sweep = vi.fn(
				() =>
					new Promise<{ rows: number; files: number }>((resolve) => {
						release = () => resolve({ rows: 0, files: 0 });
					}),
			);
			const sweeper = startSweeper({ sweep }, { firstMs: 100, everyMs: 1000 });
			await vi.advanceTimersByTimeAsync(99);
			expect(sweep).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(sweep).toHaveBeenCalledTimes(1);
			// the next tick arrives while the pass is still going: no second pass
			await vi.advanceTimersByTimeAsync(1000);
			expect(sweep).toHaveBeenCalledTimes(1);
			release();
			await vi.advanceTimersByTimeAsync(1000);
			expect(sweep).toHaveBeenCalledTimes(2);
			sweeper.stop();
			release();
			await vi.advanceTimersByTimeAsync(5000);
			expect(sweep).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	test("a failing pass is reported and the next one still runs", async () => {
		vi.useFakeTimers();
		try {
			const onError = vi.fn();
			const sweep = vi
				.fn()
				.mockRejectedValueOnce(new Error("storage down"))
				.mockResolvedValue({ rows: 0, files: 0 });
			const sweeper = startSweeper(
				{ sweep },
				{ firstMs: 10, everyMs: 100, onError },
			);
			await vi.advanceTimersByTimeAsync(10);
			expect(onError).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(100);
			expect(sweep).toHaveBeenCalledTimes(2);
			sweeper.stop();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("rebindWhenMounted", () => {
	const mount = (name: string, state: string) => ({
		spec: { name },
		status: { state },
	});
	function setup(chosen: string | null = "nas") {
		let listener: (m: ReturnType<typeof mount>) => void = () => {};
		const rebind = vi.fn();
		const stop = vi.fn();
		const unsubscribe = rebindWhenMounted(
			{
				onChange: (l) => {
					listener = l;
					return stop;
				},
			},
			() => chosen,
			rebind,
		);
		return {
			send: (name: string, state: string) => listener(mount(name, state)),
			rebind,
			unsubscribe,
			stop,
		};
	}

	test("asks once when the chosen share turns mounted, not on every change", () => {
		const s = setup();
		s.send("nas", "mounted");
		s.send("nas", "mounted");
		expect(s.rebind).toHaveBeenCalledTimes(1);
	});

	test("a share that is stalled, failed or unmounted does not ask; the way back does, once per flap", () => {
		const s = setup();
		for (const state of ["stalled", "failed", "unmounted", "missing"])
			s.send("nas", state);
		expect(s.rebind).not.toHaveBeenCalled();
		s.send("nas", "mounted");
		s.send("nas", "stalled");
		s.send("nas", "mounted");
		s.send("nas", "stalled");
		s.send("nas", "mounted");
		expect(s.rebind).toHaveBeenCalledTimes(3);
	});

	test("an event of another share does not reset what is known about the chosen one", () => {
		const s = setup("nas");
		s.send("nas", "mounted");
		s.send("other", "stalled");
		s.send("other", "mounted");
		s.send("nas", "mounted");
		expect(s.rebind).toHaveBeenCalledTimes(1);
	});

	test("another share's changes do not ask", () => {
		const s = setup("nas");
		s.send("other", "mounted");
		expect(s.rebind).not.toHaveBeenCalled();
	});

	test("with no share chosen nothing asks, and the unsubscribe is the one the service gave", () => {
		const s = setup(null);
		s.send("nas", "mounted");
		expect(s.rebind).not.toHaveBeenCalled();
		s.unsubscribe();
		expect(s.stop).toHaveBeenCalledTimes(1);
	});
});
