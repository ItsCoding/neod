import { describe, expect, test } from "vitest";
import { pageOfGroups, pageOfList } from "./notes-db-page.js";
import type { DbGroup } from "./notes-db-query.js";
import type { DbEntry } from "./notes-db-types.js";

const entry = (id: string): DbEntry => ({
	id,
	title: id,
	values: {},
	sort: "m1",
	createdAt: 0,
	deletedAt: null,
	pageId: null,
});
const group = (key: string | null, ...ids: string[]): DbGroup => ({
	key,
	label: key ?? "",
	entries: ids.map(entry),
});
const ids = (entries: DbEntry[]) => entries.map((e) => e.id);

const groups = [group("a", "1", "2", "3"), group("b"), group(null, "4", "5")];

describe("a page of one list", () => {
	test("is cut and goes on from its cursor", () => {
		const list = ["1", "2", "3"].map((id) => ({ entry: entry(id), key: id }));
		const first = pageOfList(list, undefined, 2);
		expect(ids(first.entries)).toEqual(["1", "2"]);
		const rest = pageOfList(list, first.next as string, 2);
		expect(ids(rest.entries)).toEqual(["3"]);
		expect(rest.next).toBeNull();
	});
});

describe("a page of groups", () => {
	test("so many of every group, each with its own cursor", () => {
		const page = pageOfGroups(groups, { perGroup: 2 });
		expect(ids(page.entries)).toEqual(["1", "2", "4", "5"]);
		expect(page.groups.map((g) => [g.key, g.count, g.shown])).toEqual([
			["a", 3, 2],
			["b", 0, 0],
			[null, 2, 2],
		]);
		expect(page.groups[0]?.next).toEqual(expect.any(String));
		expect(page.groups[2]?.next).toBeNull();
	});

	test("more of one group, also after the entries before it left", () => {
		const cursor = pageOfGroups(groups, { perGroup: 2 }).groups[0]
			?.next as string;
		const more = pageOfGroups([group("a", "2", "3"), group(null, "1")], {
			groupKey: "a",
			cursor,
			limit: 50,
		});
		expect(ids(more.entries)).toEqual(["3"]);
		expect(more.groups.map((g) => [g.key, g.count, g.shown])).toEqual([
			["a", 2, 1],
			[null, 1, 0],
		]);
	});

	test("the empty group is asked for with null; an unknown one has nothing", () => {
		expect(
			ids(pageOfGroups(groups, { groupKey: null, limit: 1 }).entries),
		).toEqual(["4"]);
		expect(pageOfGroups(groups, { groupKey: "zz", limit: 1 }).entries).toEqual(
			[],
		);
	});

	test("a cursor that is none is refused", () => {
		expect(() =>
			pageOfGroups(groups, { groupKey: "a", cursor: "x", limit: 1 }),
		).toThrow(/Bad cursor/);
	});
});
