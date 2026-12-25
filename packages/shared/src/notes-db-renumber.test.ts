import { describe, expect, it } from "vitest";
import { applyAll, type DbCommand, dbState } from "./notes-db-apply.js";
import { orderBetween } from "./notes-db-map.js";
import { LONG_SORT_KEY, shortenSorts } from "./notes-db-renumber.js";
import { type DbEntry, DbSortKey } from "./notes-db-types.js";

const id = (n: number) => `e${String(n).padStart(11, "0")}`;
const entry = (n: number, sort: string, deletedAt: number | null = null) => ({
	id: id(n),
	title: `${n}`,
	values: {},
	sort,
	createdAt: 0,
	deletedAt,
	pageId: null,
});
const inOrder = (entries: Iterable<DbEntry>) =>
	[...entries]
		.sort((a, b) =>
			a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : a.id < b.id ? -1 : 1,
		)
		.map((e) => e.id);
const schema = { titleName: "Name", columns: [], views: [], roles: {} };

const keyOf = (entries: DbEntry[], n: number) =>
	entries.find((e) => e.id === id(n))?.sort as string;

/** As the server does it: the commands, then new keys for what got too long. */
function change(entries: DbEntry[], commands: DbCommand[], undo = false) {
	const done = applyAll(dbState(schema, entries), commands, { undo });
	if (!done.ok) throw new Error(done.message);
	expect(done.skipped).toEqual([]);
	const state = new Map([...done.state.entries.values()].map((e) => [e.id, e]));
	const short = shortenSorts(state.values(), done.inverses);
	for (const e of short.moved) state.set(e.id, e);
	return { entries: [...state.values()], inverses: short.inverses };
}

describe("shortenSorts", () => {
	it("keeps every key short while entries go into one spot, and undo goes back", () => {
		let entries: DbEntry[] = [entry(1, "a1"), entry(2, "a2", 5)];
		entries.push(entry(3, "a3"), entry(4, "a4"));
		let next = "a2";
		for (let n = 10; n < 900; n++) {
			next = orderBetween(keyOf(entries, 1), next);
			const before = inOrder(entries);
			const done = change(entries, [
				{ op: "entry.add", entry: entry(n, next) },
			]);
			entries = done.entries;
			const after = inOrder(entries);
			expect(after).toEqual([before[0], id(n), ...before.slice(1)]);
			for (const e of entries) {
				expect(e.sort.length).toBeLessThanOrEqual(LONG_SORT_KEY);
				expect(DbSortKey.safeParse(e.sort).success).toBe(true);
			}
			// the next one goes before this one, by the keys there are now
			next = entries.find((e) => e.id === id(n))?.sort as string;
			if (n % 50 === 0) {
				const undone = change(entries, done.inverses, true);
				expect(inOrder(undone.entries)).toEqual(before);
				const redone = change(undone.entries, undone.inverses, true);
				expect(inOrder(redone.entries)).toEqual(after);
			}
		}
	});

	it("puts a moved entry back between its old neighbours", () => {
		const long = `a1${"0".repeat(110)}1`;
		const entries = [
			entry(1, "a1"),
			entry(2, "a2"),
			entry(3, "a3", 7),
			entry(4, "a4"),
		];
		const done = change(entries, [
			{ op: "entry.move", entry: id(4), sort: long },
		]);
		expect(inOrder(done.entries)).toEqual([id(1), id(4), id(2), id(3)]);
		expect(Math.max(...done.entries.map((e) => e.sort.length))).toBeLessThan(
			41,
		);
		const undone = change(done.entries, done.inverses, true);
		expect(inOrder(undone.entries)).toEqual([id(1), id(2), id(3), id(4)]);
		const redone = change(undone.entries, undone.inverses, true);
		expect(inOrder(redone.entries)).toEqual([id(1), id(4), id(2), id(3)]);
	});

	it("changes nothing while the keys are short", () => {
		const done = shortenSorts([entry(1, "a1"), entry(2, "a2")], []);
		expect(done.moved).toEqual([]);
	});

	it("manages ten thousand entries with one long key", () => {
		let key = "a";
		const entries: DbEntry[] = [];
		for (let n = 0; n < 10_000; n++) {
			key = orderBetween(key === "a" ? null : key, null);
			entries.push(entry(n, key));
		}
		entries.push(entry(10_000, `${entries[5000]?.sort}${"0".repeat(120)}1`));
		const before = inOrder(entries);
		const { moved } = shortenSorts(entries, []);
		const by = new Map(entries.map((e) => [e.id, e]));
		for (const e of moved) by.set(e.id, e);
		expect(inOrder(by.values())).toEqual(before);
		expect(moved.length).toBeLessThan(50);
	});
});
