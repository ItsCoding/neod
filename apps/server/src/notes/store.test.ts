import { NeoError, NOTES_LIMITS } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { note, noteView, setting } from "../db/schema.js";
import { createNotesStore } from "./store.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const time = { now: 1_000 };
	let n = 0;
	const store = createNotesStore(db, {
		clock: () => time.now,
		newId: () => `n${String(++n).padStart(11, "0")}`,
	});
	const folder = (title: string, parentId: string | null = null) =>
		store.create({ parentId, kind: "folder", title });
	const page = (title: string, parentId: string | null = null) =>
		store.create({ parentId, kind: "page", title });
	return { db, store, time, folder, page };
}

const code = (fn: () => unknown): string | undefined => {
	try {
		fn();
	} catch (error) {
		if (error instanceof NeoError) return error.code;
		throw error;
	}
	return undefined;
};

const bytes = (...values: number[]) => new Uint8Array(values);

describe("create and tree", () => {
	test("creates nodes with server-chosen ids and appends them to their siblings", () => {
		const { store, folder, page, time } = setup();
		const f = folder("Work");
		time.now = 2_000;
		const a = page("A", f.id);
		const b = page("B", f.id);
		expect(f).toMatchObject({
			id: "n00000000001",
			parentId: null,
			kind: "folder",
			title: "Work",
			sort: 0,
			tags: [],
			createdAt: 1_000,
			updatedAt: 1_000,
			trashedAt: null,
		});
		expect([a.sort, b.sort]).toEqual([0, 1]);
		expect(a.createdAt).toBe(2_000);
		expect(store.tree().map((node) => node.title)).toEqual(["Work", "A", "B"]);
		expect(store.get(a.id)).toEqual(a);
		expect(store.get("zzzzzzzzzzzz")).toBeUndefined();
	});

	test("refuses a parent that is missing, a page, or in the trash", () => {
		const { store, folder, page } = setup();
		const p = page("P");
		expect(code(() => page("x", "zzzzzzzzzzzz"))).toBe("NOT_FOUND");
		expect(code(() => page("x", p.id))).toBe("INVALID");
		const f = folder("F");
		store.trash(f.id);
		expect(code(() => page("x", f.id))).toBe("NOT_FOUND");
	});

	test("refuses a bad title and a tree that is too deep", () => {
		const { folder } = setup();
		expect(code(() => folder("  "))).toBe("INVALID");
		let parent: string | null = null;
		for (let depth = 0; depth < 32; depth += 1) parent = folder("d", parent).id;
		expect(code(() => folder("too deep", parent))).toBe("INVALID");
	});
});

describe("rename", () => {
	test("changes the title and the time, trims, and refuses a bad title", () => {
		const { store, page, time } = setup();
		const p = page("Old");
		time.now = 5_000;
		expect(store.rename(p.id, "  New  ")).toMatchObject({
			title: "New",
			updatedAt: 5_000,
		});
		expect(code(() => store.rename(p.id, ""))).toBe("INVALID");
		expect(code(() => store.rename("zzzzzzzzzzzz", "x"))).toBe("NOT_FOUND");
	});

	test("a note in the trash cannot be renamed", () => {
		const { store, page } = setup();
		const p = page("P");
		store.trash(p.id);
		expect(code(() => store.rename(p.id, "x"))).toBe("NOT_FOUND");
	});
});

describe("move", () => {
	test("reorders among the siblings and renumbers sort", () => {
		const { store, page } = setup();
		const a = page("A");
		const b = page("B");
		const c = page("C");
		store.move(c.id, null, 0);
		expect(store.tree().map((n) => [n.title, n.sort])).toEqual([
			["C", 0],
			["A", 1],
			["B", 2],
		]);
		store.move(c.id, null, 99);
		expect(store.tree().map((n) => n.title)).toEqual(["A", "B", "C"]);
		expect([a.id, b.id]).toHaveLength(2);
	});

	test("moves a subtree into another folder and out to the top level", () => {
		const { store, folder, page } = setup();
		const a = folder("A");
		const b = folder("B");
		const inner = folder("Inner", a.id);
		const leaf = page("Leaf", inner.id);
		const moved = store.move(inner.id, b.id, 0);
		expect(moved.parentId).toBe(b.id);
		expect(store.get(leaf.id)?.parentId).toBe(inner.id);
		expect(store.move(inner.id, null, 0).parentId).toBeNull();
		// the old siblings are numbered again without gaps
		const top = store.tree().filter((n) => n.parentId === null);
		expect(top.map((n) => n.sort)).toEqual([0, 1, 2]);
	});

	test("refuses a cycle, a move into itself and a move into a page", () => {
		const { store, folder, page } = setup();
		const a = folder("A");
		const b = folder("B", a.id);
		const c = folder("C", b.id);
		const p = page("P");
		expect(code(() => store.move(a.id, c.id, 0))).toBe("INVALID");
		expect(code(() => store.move(a.id, a.id, 0))).toBe("INVALID");
		expect(code(() => store.move(b.id, p.id, 0))).toBe("INVALID");
		expect(code(() => store.move(b.id, "zzzzzzzzzzzz", 0))).toBe("NOT_FOUND");
		// nothing changed
		expect(store.get(a.id)?.parentId).toBeNull();
		expect(store.get(b.id)?.parentId).toBe(a.id);
	});

	test("refuses a move that makes the tree too deep", () => {
		const { store, folder } = setup();
		let deepest: string | null = null;
		for (let depth = 0; depth < 31; depth += 1)
			deepest = folder("d", deepest).id;
		const small = folder("s");
		folder("t", small.id);
		expect(code(() => store.move(small.id, deepest, 0))).toBe("INVALID");
	});

	test("refuses a note in the trash and a parent in the trash", () => {
		const { store, folder, page } = setup();
		const f = folder("F");
		const p = page("P");
		store.trash(f.id);
		expect(code(() => store.move(p.id, f.id, 0))).toBe("NOT_FOUND");
		expect(code(() => store.move(f.id, null, 0))).toBe("NOT_FOUND");
	});
});

describe("trash, restore and delete forever", () => {
	test("trashing a folder takes its whole subtree and restoring brings it back", () => {
		const { store, folder, page, time } = setup();
		const f = folder("F");
		const inner = folder("Inner", f.id);
		const leaf = page("Leaf", inner.id);
		const other = page("Other");
		time.now = 9_000;
		expect(store.trash(f.id).sort()).toEqual([f.id, inner.id, leaf.id].sort());
		expect(store.get(leaf.id)?.trashedAt).toBe(9_000);
		expect(store.get(other.id)?.trashedAt).toBeNull();
		time.now = 9_500;
		expect(store.restore(f.id).sort()).toEqual(
			[f.id, inner.id, leaf.id].sort(),
		);
		expect(store.tree().every((n) => n.trashedAt === null)).toBe(true);
	});

	test("restoring a folder keeps what was trashed on its own earlier in the trash", () => {
		const { store, folder, page, time } = setup();
		const f = folder("F");
		const early = page("Early", f.id);
		const late = page("Late", f.id);
		time.now = 2_000;
		store.trash(early.id);
		time.now = 3_000;
		store.trash(f.id);
		store.restore(f.id);
		expect(store.get(late.id)?.trashedAt).toBeNull();
		expect(store.get(early.id)?.trashedAt).toBe(2_000);
	});

	test("restoring a page whose folder is still in the trash puts it at the top level", () => {
		const { store, folder, page } = setup();
		const f = folder("F");
		const p = page("P", f.id);
		page("Top");
		store.trash(f.id);
		const restored = store.restore(p.id);
		expect(restored).toEqual([p.id]);
		const node = store.get(p.id);
		expect(node?.parentId).toBeNull();
		expect(node?.trashedAt).toBeNull();
		expect(node?.sort).toBe(2);
	});

	test("trash and restore refuse the wrong state", () => {
		const { store, page } = setup();
		const p = page("P");
		expect(code(() => store.restore(p.id))).toBe("CONFLICT");
		store.trash(p.id);
		expect(code(() => store.trash(p.id))).toBe("CONFLICT");
		expect(code(() => store.trash("zzzzzzzzzzzz"))).toBe("NOT_FOUND");
		expect(code(() => store.restore("zzzzzzzzzzzz"))).toBe("NOT_FOUND");
	});

	test("delete forever works only on a trashed note and removes everything of it", () => {
		const { store, db, folder, page } = setup();
		const f = folder("F");
		const p = page("P", f.id);
		store.setTags(p.id, ["x"]);
		store.appendUpdate(p.id, bytes(1));
		store.saveSnapshot(p.id, bytes(2), 1, "text");
		store.appendUpdate(p.id, bytes(3));
		expect(code(() => store.deleteForever(f.id))).toBe("CONFLICT");
		expect(code(() => store.deleteForever(p.id))).toBe("CONFLICT");
		store.trash(f.id);
		expect(store.deleteForever(f.id).sort()).toEqual([f.id, p.id].sort());
		expect(store.tree()).toEqual([]);
		for (const table of ["note", "note_tag", "note_update", "note_snapshot"]) {
			expect(
				db.$client.prepare(`select count(*) from ${table}`).pluck().get(),
				table,
			).toBe(0);
		}
		expect(code(() => store.deleteForever(f.id))).toBe("NOT_FOUND");
	});
});

describe("tags", () => {
	test("are normalised, de-duplicated, sorted and shown in the tree", () => {
		const { store, page } = setup();
		const p = page("P");
		const set = store.setTags(p.id, [" Work ", "work", "Home Lab", "a"]);
		expect(set.tags).toEqual(["a", "home lab", "work"]);
		expect(store.tree()[0]?.tags).toEqual(["a", "home lab", "work"]);
		expect(store.setTags(p.id, []).tags).toEqual([]);
	});

	test("accept 20 and refuse the 21st, and a bad tag", () => {
		const { store, page } = setup();
		const p = page("P");
		const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
		expect(store.setTags(p.id, tags(20)).tags).toHaveLength(20);
		expect(code(() => store.setTags(p.id, tags(21)))).toBe("INVALID");
		expect(code(() => store.setTags(p.id, ["a/b"]))).toBe("INVALID");
		// the refused call changed nothing
		expect(store.get(p.id)?.tags).toHaveLength(20);
		expect(code(() => store.setTags("zzzzzzzzzzzz", ["a"]))).toBe("NOT_FOUND");
	});
});

describe("search", () => {
	test("finds by title, tag and text; all words must match; trash is left out", () => {
		const { store, page, folder } = setup();
		const milk = page("Shopping list");
		const trip = page("Trip to Zürich");
		const notes = folder("Ideas");
		store.setTags(milk.id, ["errands", "weekly"]);
		store.setTags(trip.id, ["holiday"]);
		store.appendUpdate(milk.id, bytes(1));
		store.saveSnapshot(milk.id, bytes(1), 1, "Buy Oat Milk and bread");
		const ids = (query: string, tag?: string) =>
			store.search(query, tag).map((n) => n.id);

		expect(ids("shopping")).toEqual([milk.id]);
		expect(ids("ZÜRICH")).toEqual([trip.id]);
		expect(ids("holiday")).toEqual([trip.id]);
		expect(ids("oat milk")).toEqual([milk.id]);
		expect(ids("oat zurich")).toEqual([]);
		expect(ids("ideas")).toEqual([notes.id]);
		expect(ids("")).toEqual([]);
		expect(ids("   ")).toEqual([]);
		// a tag alone lists its notes
		expect(ids("", "Weekly")).toEqual([milk.id]);
		expect(ids("bread", "holiday")).toEqual([]);
		store.trash(milk.id);
		expect(ids("shopping")).toEqual([]);
	});

	test("treats the query as plain text, not as a pattern", () => {
		const { store, page } = setup();
		const p = page("100% done_");
		page("something else");
		expect(store.search("100%").map((n) => n.id)).toEqual([p.id]);
		expect(store.search("%").map((n) => n.id)).toEqual([p.id]);
		expect(store.search("_").map((n) => n.id)).toEqual([p.id]);
		expect(store.search("' or 1=1 --")).toEqual([]);
	});

	test("title matches rank before text matches", () => {
		const { store, page } = setup();
		const inText = page("Other");
		const inTitle = page("Garden plan");
		store.appendUpdate(inText.id, bytes(1));
		store.saveSnapshot(inText.id, bytes(1), 1, "my garden is big");
		expect(store.search("garden").map((n) => n.id)).toEqual([
			inTitle.id,
			inText.id,
		]);
	});
});

describe("persistence of documents", () => {
	test("appendUpdate returns increasing seq and loadDoc returns them in order", () => {
		const { store, page, time } = setup();
		const p = page("P");
		time.now = 7_000;
		expect(store.appendUpdate(p.id, bytes(1))).toBe(1);
		expect(store.appendUpdate(p.id, bytes(2, 2))).toBe(2);
		expect(store.appendUpdate(p.id, bytes(3))).toBe(3);
		const doc = store.loadDoc(p.id);
		expect(doc.snapshot).toBeNull();
		expect(doc.upToSeq).toBe(0);
		expect(doc.updates.map((u) => [u.seq, [...u.bytes]])).toEqual([
			[1, [1]],
			[2, [2, 2]],
			[3, [3]],
		]);
		expect(store.get(p.id)?.updatedAt).toBe(7_000);
	});

	test("an update over the limit or an empty one is refused and stores nothing", () => {
		const { store, page } = setup();
		const p = page("P");
		expect(code(() => store.appendUpdate(p.id, bytes(1, 2, 3), 2))).toBe(
			"INVALID",
		);
		expect(code(() => store.appendUpdate(p.id, bytes()))).toBe("INVALID");
		expect(store.loadDoc(p.id).updates).toEqual([]);
		expect(store.appendUpdate(p.id, bytes(1, 2), 2)).toBe(1);
		expect(code(() => store.appendUpdate("zzzzzzzzzzzz", bytes(1)))).toBe(
			"NOT_FOUND",
		);
	});

	test("a snapshot replaces the updates up to its seq and seq keeps growing after it", () => {
		const { store, page } = setup();
		const p = page("P");
		for (let i = 1; i <= 5; i += 1) store.appendUpdate(p.id, bytes(i));
		store.saveSnapshot(p.id, bytes(9, 9), 3, "Hello");
		let doc = store.loadDoc(p.id);
		expect(doc.snapshot && [...doc.snapshot]).toEqual([9, 9]);
		expect(doc.upToSeq).toBe(3);
		expect(doc.updates.map((u) => u.seq)).toEqual([4, 5]);

		// everything folded in: the next seq still continues
		store.saveSnapshot(p.id, bytes(8), 5, "Hello again");
		doc = store.loadDoc(p.id);
		expect(doc.updates).toEqual([]);
		expect(store.appendUpdate(p.id, bytes(6))).toBe(6);
		expect(store.loadDoc(p.id).updates.map((u) => u.seq)).toEqual([6]);
	});

	test("a snapshot cannot go backwards or claim updates that were never accepted", () => {
		const { store, page } = setup();
		const p = page("P");
		store.appendUpdate(p.id, bytes(1));
		store.appendUpdate(p.id, bytes(2));
		store.saveSnapshot(p.id, bytes(5), 2, "x");
		expect(code(() => store.saveSnapshot(p.id, bytes(4), 1, "x"))).toBe(
			"INVALID",
		);
		expect(code(() => store.saveSnapshot(p.id, bytes(4), 3, "x"))).toBe(
			"INVALID",
		);
		expect(
			code(() => store.saveSnapshot("zzzzzzzzzzzz", bytes(4), 0, "x")),
		).toBe("NOT_FOUND");
		expect([...(store.loadDoc(p.id).snapshot ?? [])]).toEqual([5]);
	});

	test("the snapshot is written in one transaction: a failure keeps the old state", () => {
		const { store, page, db } = setup();
		const p = page("P");
		store.appendUpdate(p.id, bytes(1));
		store.appendUpdate(p.id, bytes(2));
		// the last statement of the transaction fails
		db.$client.exec(
			"create trigger fail_text before update of plain_text on note begin select raise(abort, 'boom'); end",
		);
		expect(() => store.saveSnapshot(p.id, bytes(7), 2, "new text")).toThrow();
		const doc = store.loadDoc(p.id);
		expect(doc.snapshot).toBeNull();
		expect(doc.updates.map((u) => u.seq)).toEqual([1, 2]);
	});

	test("the search text is lowercased and capped", () => {
		const { store, page } = setup();
		const p = page("P");
		store.appendUpdate(p.id, bytes(1));
		store.saveSnapshot(
			p.id,
			bytes(1),
			1,
			`ABC${"x".repeat(NOTES_LIMITS.maxSearchTextChars)}tail`,
		);
		expect(store.search("abc")).toHaveLength(1);
		expect(store.search("tail")).toHaveLength(0);
	});
});

describe("tombstones of notes deleted for good", () => {
	test("delete forever records every id of the subtree in the same transaction; a refused delete records nothing", () => {
		const { store, folder, page } = setup();
		const f = folder("F");
		const p = page("P", f.id);
		const other = page("Other");
		expect(code(() => store.deleteForever(f.id))).toBe("CONFLICT");
		expect(store.wasDeleted(f.id)).toBe(false);
		store.trash(f.id);
		store.deleteForever(f.id);
		expect(store.wasDeleted(f.id)).toBe(true);
		expect(store.wasDeleted(p.id)).toBe(true);
		expect(store.wasDeleted(other.id)).toBe(false);
		expect(store.wasDeleted("zzzzzzzzzzzz")).toBe(false);
	});

	test("old records are pruned, newer ones stay", () => {
		const { store, time, page } = setup();
		const a = page("A");
		const b = page("B");
		store.trash(a.id);
		store.trash(b.id);
		time.now = 1000;
		store.deleteForever(a.id);
		time.now = 5000;
		store.deleteForever(b.id);
		expect(store.pruneDeleted(3000)).toBe(1);
		expect(store.wasDeleted(a.id)).toBe(false);
		expect(store.wasDeleted(b.id)).toBe(true);
	});
});

describe("page width", () => {
	test("a page is normal until it is set, and a new page starts with the last choice", () => {
		const { store, folder, page } = setup();
		const before = page("Before");
		expect(before.fullWidth).toBe(false);
		expect(store.setWidth(before.id, true).fullWidth).toBe(true);
		const after = page("After");
		expect(after.fullWidth).toBe(true);
		expect(folder("F").fullWidth).toBe(false);
		store.setWidth(after.id, false);
		expect(page("Third").fullWidth).toBe(false);
		// a later change of the default moves no page
		expect(store.get(before.id)?.fullWidth).toBe(true);
		expect(
			store
				.tree()
				.filter((n) => n.fullWidth)
				.map((n) => n.id),
		).toEqual([before.id]);
	});

	test("setting the width writes the row and the last choice, and no column of the note", () => {
		const { db, store, time, page } = setup();
		const p = page("P");
		const rows = () => db.select().from(note).all();
		const noteBefore = rows();
		time.now = 9_000;
		store.setWidth(p.id, true);
		expect(rows()).toEqual(noteBefore);
		expect(store.get(p.id)?.updatedAt).toBe(p.updatedAt);
		expect(db.select().from(noteView).all()).toEqual([
			{ noteId: p.id, fullWidth: true },
		]);
		expect(
			db.select().from(setting).where(eq(setting.key, "notes.fullWidth")).get()
				?.value,
		).toBe(true);
	});

	test("a folder, a trashed page and a missing page are refused and nothing is written", () => {
		const { db, store, folder, page } = setup();
		const f = folder("F");
		const p = page("P");
		store.trash(p.id);
		expect(code(() => store.setWidth(f.id, true))).toBe("INVALID");
		expect(code(() => store.setWidth(p.id, true))).toBe("NOT_FOUND");
		expect(code(() => store.setWidth("zzzzzzzzzzzz", true))).toBe("NOT_FOUND");
		expect(db.select().from(noteView).all()).toEqual([]);
		expect(
			db.select().from(setting).where(eq(setting.key, "notes.fullWidth")).all(),
		).toEqual([]);
	});

	test("deleting a page for good removes its row", () => {
		const { db, store, folder, page } = setup();
		const f = folder("F");
		const p = page("P", f.id);
		store.setWidth(p.id, true);
		store.trash(f.id);
		store.deleteForever(f.id);
		expect(db.select().from(noteView).all()).toEqual([]);
	});
});
