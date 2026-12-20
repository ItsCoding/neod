import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { backfillTextIndex } from "./index-backfill.js";
import { createNotesStore } from "./store.js";
import { plainTextOf } from "./sync.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function environment() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	return { store: createNotesStore(db) };
}
type Env = ReturnType<typeof environment>;

const log = () => ({ info: vi.fn(), warn: vi.fn() });

/** A page as the sync left it before P-114: updates saved, nothing folded, no text for the search. */
function pageWithUpdates(env: Env, title: string, words: string[]): string {
	const page = env.store.create({ parentId: null, kind: "page", title });
	const doc = new Y.Doc();
	doc.on("update", (update: Uint8Array) =>
		env.store.appendUpdate(page.id, update),
	);
	const content = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
	for (const word of words) content.insert(content.length, word);
	return page.id;
}

describe("the text index backfill (P-114)", () => {
	test("a page with unfolded updates becomes searchable and is folded", async () => {
		const env = environment();
		const id = pageWithUpdates(env, "Stale", ["Haystack ", "needle"]);
		expect(env.store.search("needle")).toEqual([]);
		expect(env.store.pagesWithUnfoldedUpdates(10)).toEqual([id]);

		const logger = log();
		const result = await backfillTextIndex(env.store, logger, {
			textOf: plainTextOf,
		});

		expect(result).toEqual({ checked: 1, indexed: 1, failed: 0 });
		expect(env.store.search("needle").map((n) => n.id)).toEqual([id]);
		const saved = env.store.loadDoc(id);
		expect(saved.updates).toEqual([]);
		expect(saved.snapshot).not.toBeNull();
		// folded: the next start finds nothing to do
		expect(env.store.pagesWithUnfoldedUpdates(10)).toEqual([]);
		expect(logger.info).toHaveBeenCalledWith(
			{ checked: 1, indexed: 1, failed: 0 },
			"notes text index backfill finished",
		);
	});

	test("the document is the same after the fold, and nothing of the text is logged", async () => {
		const env = environment();
		const id = pageWithUpdates(env, "P", ["secret ", "words"]);
		const logger = log();
		await backfillTextIndex(env.store, logger, { textOf: plainTextOf });
		const doc = new Y.Doc();
		const saved = env.store.loadDoc(id);
		if (saved.snapshot) Y.applyUpdate(doc, saved.snapshot);
		expect(doc.getText(NOTES_YJS_CONTENT_KEY).toString()).toBe("secret words");
		expect(JSON.stringify([...logger.info.mock.calls])).not.toContain("secret");
	});

	test("it takes at most maxPages and leaves the rest for the next start", async () => {
		const env = environment();
		for (const n of [1, 2, 3]) pageWithUpdates(env, `P${n}`, [`word${n}`]);
		const first = await backfillTextIndex(env.store, log(), {
			textOf: plainTextOf,
			maxPages: 2,
		});
		expect(first.indexed).toBe(2);
		expect(env.store.pagesWithUnfoldedUpdates(10)).toHaveLength(1);
		const second = await backfillTextIndex(env.store, log(), {
			textOf: plainTextOf,
			maxPages: 2,
		});
		expect(second.indexed).toBe(1);
		expect(env.store.pagesWithUnfoldedUpdates(10)).toEqual([]);
	});

	test("a page an editor has open is left alone", async () => {
		const env = environment();
		const id = pageWithUpdates(env, "Open", ["typing"]);
		const result = await backfillTextIndex(env.store, log(), {
			textOf: plainTextOf,
			isOpen: (page) => page === id,
		});
		expect(result.checked).toBe(0);
		expect(env.store.loadDoc(id).snapshot).toBeNull();
	});

	test("a page that cannot be saved is counted and the others go on", async () => {
		const env = environment();
		const bad = pageWithUpdates(env, "A", ["one"]);
		const good = pageWithUpdates(env, "B", ["two"]);
		const real = env.store.saveSnapshot.bind(env.store);
		vi.spyOn(env.store, "saveSnapshot").mockImplementation(
			(id, bytes, upTo, text) => {
				if (id === bad) throw new Error("disk full");
				real(id, bytes, upTo, text);
			},
		);
		const logger = log();
		const result = await backfillTextIndex(env.store, logger, {
			textOf: plainTextOf,
		});
		expect(result).toEqual({ checked: 2, indexed: 1, failed: 1 });
		expect(env.store.search("two").map((n) => n.id)).toEqual([good]);
		expect(logger.warn).toHaveBeenCalledTimes(1);
		// still listed: tried again at the next start
		expect(env.store.pagesWithUnfoldedUpdates(10)).toEqual([bad]);
	});

	test("a closing server ends the pass early, and a failing list never throws", async () => {
		const env = environment();
		pageWithUpdates(env, "A", ["one"]);
		const stopped = await backfillTextIndex(env.store, log(), {
			textOf: plainTextOf,
			stopped: () => true,
		});
		expect(stopped.checked).toBe(0);

		vi.spyOn(env.store, "pagesWithUnfoldedUpdates").mockImplementation(() => {
			throw new Error("database is closed");
		});
		const logger = log();
		await expect(
			backfillTextIndex(env.store, logger, { textOf: plainTextOf }),
		).resolves.toEqual({ checked: 0, indexed: 0, failed: 0 });
		expect(logger.warn).toHaveBeenCalledTimes(1);
	});

	test("a page with only a snapshot, or only folded updates, is not a candidate", () => {
		const env = environment();
		const id = pageWithUpdates(env, "Done", ["x"]);
		const saved = env.store.loadDoc(id);
		const doc = new Y.Doc();
		for (const u of saved.updates) Y.applyUpdate(doc, u.bytes);
		env.store.saveSnapshot(
			id,
			Y.encodeStateAsUpdate(doc),
			saved.updates.at(-1)?.seq ?? 0,
			"x",
		);
		env.store.create({ parentId: null, kind: "page", title: "Empty" });
		expect(env.store.pagesWithUnfoldedUpdates(10)).toEqual([]);
	});
});
