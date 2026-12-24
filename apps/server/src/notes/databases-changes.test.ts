// The list of changes of each entry and the deleted entries of a database, through the router.

import type { DbCommand } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { cid, entry, MINUTE, nid, setup } from "../../test/notes-databases.js";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import { createDbChanges } from "./db-changes.js";

const DAY = 24 * 60 * MINUTE;

async function one() {
	const t = await setup();
	const id = await t.make();
	const note = await t.column(id, "text");
	const entryId = await t.add(id, "One");
	const set = (value: unknown, column = note) =>
		t.apply(id, { op: "entry.set", entry: entryId, column, value });
	/** Oldest first, without the line of the adding. */
	const lines = async () =>
		(await t.dbs.history.entry({ id, entryId }))
			.reverse()
			.filter((l) => l.field !== "entry")
			.map((l) => [l.field, l.before, l.after]);
	return { ...t, id, note, entryId, set, lines };
}

describe("the changes of an entry", () => {
	test("say which field was changed from what to what, when and by which device", async () => {
		const t = await one();
		t.app.clock.now += MINUTE;
		await t.set("hello");
		const list = await t.dbs.history.entry({ id: t.id, entryId: t.entryId });
		expect(list).toEqual([
			expect.objectContaining({
				field: t.note,
				before: null,
				after: "hello",
				at: t.app.clock.now,
				device: expect.any(String),
			}),
			expect.objectContaining({ field: "entry", before: null, after: true }),
		]);
	});

	test("typing in one field within ten minutes is one line", async () => {
		const t = await one();
		for (const value of ["h", "he", "hel"]) {
			t.app.clock.now += MINUTE;
			await t.set(value);
		}
		await t.set("Changed", "title");
		await t.set("hello");
		expect(await t.lines()).toEqual([
			[t.note, null, "hello"],
			["title", "One", "Changed"],
		]);
		// ten minutes after the line began it is a new one, so that a long afternoon does not end as one line
		t.app.clock.now += 9 * MINUTE;
		await t.set("later");
		expect((await t.lines()).at(-1)).toEqual([t.note, "hello", "later"]);
		expect(await t.lines()).toHaveLength(3);
	});

	test("clearing a field, or going back to what was there, keeps what was typed in the list", async () => {
		const t = await one();
		await t.set("important");
		await t.set(null);
		expect(await t.lines()).toEqual([
			[t.note, null, "important"],
			[t.note, "important", null],
		]);
		await t.set("x", "title");
		await t.set("One", "title");
		expect((await t.lines()).slice(2)).toEqual([
			["title", "One", "x"],
			["title", "x", "One"],
		]);
	});

	test("an undo is a line of its own, and moving an entry or setting what is there writes none", async () => {
		const t = await one();
		const done = await t.set("a");
		await t.dbs.change({
			id: t.id,
			commandId: cid(),
			commands: done.inverses,
			undo: true,
		});
		await t.apply(t.id, { op: "entry.move", entry: t.entryId, sort: "z1" });
		await t.set(null);
		expect(await t.lines()).toEqual([
			[t.note, null, "a"],
			[t.note, "a", null],
		]);
	});

	test("include deleting, restoring and a title taken from the entry's page", async () => {
		const t = await one();
		const { pageId } = await t.dbs.openPage({ id: t.id, entryId: t.entryId });
		await t.notes.rename({ id: pageId, title: "From the page" });
		await t.apply(t.id, { op: "entry.delete", entry: t.entryId, at: 0 });
		await t.apply(t.id, { op: "entry.restore", entry: t.entryId });
		const at = t.app.clock.now;
		expect(await t.lines()).toEqual([
			["title", "One", "From the page"],
			["deleted", null, at],
			["deleted", at, null],
		]);
	});

	test("are at most 200 per entry", async () => {
		const t = await one();
		for (let i = 0; i < 210; i++) {
			t.app.clock.now += 11 * MINUTE;
			await t.set(`v${i}`);
		}
		expect(t.count("note_entry_change")).toBe(200);
		expect((await t.lines()).at(-1)).toEqual([t.note, "v208", "v209"]);
	});

	test("of one entry hold at most 256 KB of values, the oldest going first", async () => {
		const t = await one();
		const long = (c: string) => c.repeat(20_000);
		const size = () =>
			t.db.$client
				.prepare(
					"select sum(length(cast(what as blob))) from note_entry_change",
				)
				.pluck()
				.get() as number;
		for (let i = 0; i < 20; i++) {
			t.app.clock.now += 11 * MINUTE;
			await t.set(long(String.fromCharCode(97 + i)));
		}
		expect(size()).toBeLessThanOrEqual(256 * 1024);
		// a line holds the value before and after: six of them fit
		const lines = await t.lines();
		expect(lines).toHaveLength(6);
		expect(lines.at(-1)).toEqual([t.note, long("s"), long("t")]);
		expect(lines[0]).toEqual([t.note, long("n"), long("o")]);
	});

	test("keep the newest line, however large it is", async () => {
		const t = await one();
		// more than a device can send; a later limit, or a longer value, must not empty the list
		const lists = createDbChanges({ db: t.db, clock: () => t.app.clock.now });
		const write = (after: string) =>
			lists.record(
				t.id,
				[{ entry: t.entryId, field: t.note, before: null, after }],
				"",
				false,
			);
		write("small");
		write("z".repeat(300_000));
		expect(t.count("note_entry_change")).toBe(1);
		expect(lists.list(t.id, t.entryId)[0]?.after).toHaveLength(300_000);
		write("after");
		expect(lists.list(t.id, t.entryId).map((l) => l.after)).toEqual(["after"]);
	});

	test("also when typing makes one line grow", async () => {
		const t = await one();
		for (let i = 0; i < 7; i++) {
			t.app.clock.now += 11 * MINUTE;
			await t.set(String.fromCharCode(97 + i).repeat(20_000));
		}
		t.app.clock.now += 11 * MINUTE;
		await t.set("x");
		await t.set("\u20ac".repeat(20_000));
		const bytes = t.db.$client
			.prepare("select sum(length(cast(what as blob))) from note_entry_change")
			.pluck()
			.get() as number;
		expect(bytes).toBeLessThanOrEqual(256 * 1024);
		expect((await t.lines()).at(-1)?.[2]).toBe("\u20ac".repeat(20_000));
	});

	test("go after a year, and not at once when the clock jumps", async () => {
		const t = await one();
		await t.set("old");
		await t.databases.housekeeping();
		t.app.clock.now += 3 * 365 * DAY;
		await t.databases.housekeeping();
		expect(t.count("note_entry_change")).toBe(2);
		for (let i = 0; i < 400; i++) await t.databases.housekeeping();
		expect(t.count("note_entry_change")).toBe(0);
		expect(t.databases.entry(t.id, t.entryId).values).toEqual({
			[t.note]: "old",
		});
	}, 60_000);

	test("go when their entry is deleted for good", async () => {
		const t = await one();
		await t.set("secret");
		const other = await t.add(t.id, "Two");
		await t.apply(t.id, { op: "entry.delete", entry: t.entryId, at: 0 });
		await t.apply(t.id, { op: "entry.purge", entry: t.entryId });
		expect(t.count("note_entry_change", `entry_id = '${t.entryId}'`)).toBe(0);
		expect(t.count("note_entry_change", `entry_id = '${other}'`)).toBe(1);
		await expect(
			t.dbs.history.entry({ id: t.id, entryId: t.entryId }),
		).rejects.toThrow(/not there/);
	});

	test("are written with the change or not at all", async () => {
		const t = await one();
		await expect(
			t.apply(
				t.id,
				{ op: "entry.set", entry: t.entryId, column: t.note, value: "x" },
				{ op: "entry.set", entry: nid(), column: t.note, value: "y" },
			),
		).rejects.toThrow();
		expect(await t.lines()).toEqual([]);
	});
});

describe("deleted entries", () => {
	test("are listed newest first in pages, can be restored and deleted for good", async () => {
		const t = await setup();
		const id = await t.make();
		const all = Array.from({ length: 150 }, (_, i) => entry(`E${i}`));
		await t.apply(
			id,
			...all.map((e): DbCommand => ({ op: "entry.add", entry: e })),
		);
		for (const half of [all.slice(0, 75), all.slice(75)]) {
			t.app.clock.now += MINUTE;
			await t.apply(
				id,
				...half.map(
					(e): DbCommand => ({ op: "entry.delete", entry: e.id, at: 0 }),
				),
			);
		}
		const first = await t.dbs.history.deleted({ id });
		expect(first.entries).toHaveLength(100);
		expect(first.entries[0]?.deletedAt).toBe(t.app.clock.now);
		// one of the first page is restored meanwhile: the next page still holds the rest
		await t.apply(id, {
			op: "entry.restore",
			entry: first.entries[0]?.id as string,
		});
		const second = await t.dbs.history.deleted({
			id,
			cursor: first.next as string,
		});
		expect(second.next).toBeNull();
		expect(
			new Set([...first.entries, ...second.entries].map((e) => e.id)).size,
		).toBe(150);
		await t.apply(id, {
			op: "entry.purge",
			entry: second.entries[0]?.id as string,
		});
		expect(t.count("note_entry")).toBe(149);
	});

	test("reading the history needs view only", () => {
		for (const [path, type, kind] of [
			["notes.db.history.versions", "query", "view"],
			["notes.db.history.versionContent", "query", "view"],
			["notes.db.history.entry", "query", "view"],
			["notes.db.history.deleted", "query", "view"],
			["notes.db.history.keepVersion", "mutation", "change"],
			["notes.db.history.restoreVersion", "mutation", "change"],
		] as const) {
			expect(
				appOfProcedure(path, undefined, { targetOf: () => undefined }),
			).toBe("notes");
			expect(kindOfProcedure(path, type), path).toBe(kind);
		}
	});
});
