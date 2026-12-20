import type { DiskNode } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { compare, compareDeep } from "./compare.js";

const leaf = (name: string, disk: number): DiskNode => ({
	name,
	disk,
	size: disk,
	dir: false,
});
const folder = (name: string, children: DiskNode[], extra = 0): DiskNode => ({
	name,
	disk: children.reduce((s, c) => s + c.disk, extra),
	size: children.reduce((s, c) => s + c.size, extra),
	dir: true,
	children,
});
const other = (count: number, disk: number): DiskNode => ({
	name: `${count} smaller items`,
	disk,
	size: disk,
	dir: false,
	other: { count },
});

const BEFORE = folder("/srv", [
	folder("docker", [leaf("img", 50), leaf("vol", 20)]),
	leaf("same", 7),
	leaf("shrunk", 40),
	leaf("gone", 15),
	other(3, 6),
]);
const AFTER = folder("/srv", [
	folder("docker", [leaf("img", 50), leaf("vol", 90), leaf("new", 4)]),
	leaf("same", 7),
	leaf("shrunk", 10),
	leaf("fresh", 30),
	other(9, 60),
]);

describe("compare", () => {
	test("children of a path: added, removed and changed, sorted by the size of the change, unchanged left out", () => {
		expect(compare(BEFORE, AFTER, "/srv")).toEqual([
			{
				path: "/srv/docker",
				name: "docker",
				before: 70,
				after: 144,
				delta: 74,
				status: "changed",
			},
			{
				path: "/srv/fresh",
				name: "fresh",
				before: 0,
				after: 30,
				delta: 30,
				status: "added",
			},
			{
				path: "/srv/shrunk",
				name: "shrunk",
				before: 40,
				after: 10,
				delta: -30,
				status: "changed",
			},
			{
				path: "/srv/gone",
				name: "gone",
				before: 15,
				after: 0,
				delta: -15,
				status: "removed",
			},
		]);
	});

	test("a deeper path compares that folder's children", () => {
		expect(compare(BEFORE, AFTER, "/srv/docker")).toEqual([
			{
				path: "/srv/docker/vol",
				name: "vol",
				before: 20,
				after: 90,
				delta: 70,
				status: "changed",
			},
			{
				path: "/srv/docker/new",
				name: "new",
				before: 0,
				after: 4,
				delta: 4,
				status: "added",
			},
		]);
	});

	test("`other` nodes are not compared (they are not a stable set of things)", () => {
		const names = compare(BEFORE, AFTER, "/srv").map((d) => d.name);
		expect(names.some((n) => n.includes("smaller"))).toBe(false);
	});

	test("a path missing in one scan compares against nothing: everything is added or removed", () => {
		expect(compare(BEFORE, AFTER, "/srv/fresh")).toEqual([]);
		const noDocker = folder("/srv", [leaf("same", 7)]);
		expect(compare(BEFORE, noDocker, "/srv/docker")).toEqual([
			{
				path: "/srv/docker/img",
				name: "img",
				before: 50,
				after: 0,
				delta: -50,
				status: "removed",
			},
			{
				path: "/srv/docker/vol",
				name: "vol",
				before: 20,
				after: 0,
				delta: -20,
				status: "removed",
			},
		]);
		expect(
			compare(noDocker, BEFORE, "/srv/docker").map((d) => d.status),
		).toEqual(["added", "added"]);
	});

	test("a path outside both trees is empty, and identical trees have no change", () => {
		expect(compare(BEFORE, AFTER, "/etc")).toEqual([]);
		expect(compare(BEFORE, BEFORE, "/srv")).toEqual([]);
	});

	test("ties are ordered by name, so the answer is stable", () => {
		const a = folder("/", [leaf("b", 1), leaf("a", 1)]);
		const b = folder("/", [leaf("b", 11), leaf("a", 11)]);
		expect(compare(a, b, "/").map((d) => d.name)).toEqual(["a", "b"]);
		expect(compare(a, b, "/").map((d) => d.path)).toEqual(["/a", "/b"]);
	});
});

describe("compareDeep", () => {
	test("every changed node of the whole tree with its full path, folders and what is inside them", () => {
		const deep = compareDeep(BEFORE, AFTER);
		const byPath = Object.fromEntries(deep.map((d) => [d.path, d]));
		expect(byPath["/srv"]).toMatchObject({
			before: 138,
			after: 251,
			delta: 113,
			status: "changed",
		});
		expect(byPath["/srv/docker/vol"]).toMatchObject({
			before: 20,
			after: 90,
			delta: 70,
		});
		expect(byPath["/srv/docker/new"]).toMatchObject({
			status: "added",
			after: 4,
		});
		expect(byPath["/srv/gone"]).toMatchObject({
			status: "removed",
			before: 15,
		});
		expect(byPath["/srv/same"]).toBeUndefined();
		expect(deep.some((d) => d.name.includes("smaller"))).toBe(false);
	});

	test("is sorted by the size of the change, and an added folder reports its parts as added too", () => {
		const a = folder("/", [leaf("x", 1)]);
		const b = folder("/", [leaf("x", 1), folder("newdir", [leaf("f", 9)])]);
		expect(compareDeep(a, b).map((d) => [d.path, d.status])).toEqual([
			["/", "changed"],
			["/newdir", "added"],
			["/newdir/f", "added"],
		]);
	});
});
