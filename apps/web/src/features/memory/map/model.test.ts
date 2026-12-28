import type { MapNode } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { FIXTURE_NOW, fixtureDots, fixtureServer } from "./fixtures";
import {
	badges,
	counts,
	foundIn,
	hrefOf,
	indexMap,
	linkedOf,
	nameOf,
	openFor,
	sectionsOf,
	stateLine,
	toggleOpen,
} from "./model";

const node = (patch: Partial<MapNode>): MapNode => ({
	id: "f1",
	kind: "fact",
	label: "The build uses pnpm.",
	project: "p0",
	x: 0,
	y: 0,
	...patch,
});
const words = (patch: Partial<MapNode>) =>
	badges(node(patch)).map((b) => b.text);
const ALL = {
	kinds: ["page", "fact", "conversation"] as (
		| "page"
		| "fact"
		| "conversation"
	)[],
	old: true,
};

describe("what an item says about itself", () => {
	test("a fact says how sure it is, in the words the other screens use", () => {
		expect(words({ level: "owner" })).toEqual(["You said"]);
		expect(words({ level: "said" })).toEqual(["You said", "Not confirmed"]);
		expect(words({ level: "seen" })).toEqual(["Seen in a conversation"]);
		expect(words({ level: "guess" })).toEqual(["Guess"]);
	});

	test("replaced, wrong, old and doubted are said", () => {
		expect(words({ level: "said", replaced: true })).toEqual([
			"You said",
			"Replaced",
		]);
		expect(words({ level: "seen", replaced: true, wrong: true })).toEqual([
			"Seen in a conversation",
			"Wrong",
		]);
		expect(words({ level: "owner", old: true, doubt: true })).toEqual([
			"You said",
			"Old",
			"Check this",
		]);
		expect(stateLine(node({ old: true, date: FIXTURE_NOW }))).toMatch(
			/Nothing has confirmed it since/,
		);
		expect(stateLine(node({ replaced: true, wrong: true }))).toMatch(/wrong/);
		expect(stateLine(node({}))).toBe("");
	});

	test("other kinds carry no label", () => {
		expect(words({ kind: "page", level: undefined })).toEqual([]);
		expect(words({ kind: "conversation" })).toEqual([]);
	});

	test("a name is one line, and unseen characters are shown", () => {
		expect(nameOf(node({ label: "one\ntwo\t three" }))).toBe("one two three");
		expect(nameOf(node({ label: "abc\u202Edef\u0000" }))).toBe(
			"abc⟨U+202E⟩def⟨U+0000⟩",
		);
		expect(nameOf(node({ label: "   " }))).toBe("Untitled");
		expect(nameOf(node({ kind: "group", id: "g_none", label: "" }))).toBe(
			"No project",
		);
		expect(
			nameOf(node({ kind: "group", id: "m_p0_202612", label: "2026-12" })),
		).toBe("Dec 2026");
	});

	test("open goes to an address made of ids only", () => {
		expect(hrefOf(node({ id: "f1" }))).toBe("/memory/facts/f1");
		expect(hrefOf(node({ id: "c1", kind: "conversation" }))).toBe(
			"/memory/c/c1",
		);
		expect(hrefOf(node({ id: "t1", kind: "topic" }))).toBe("/memory/topics/t1");
		expect(hrefOf(node({ id: "p0", kind: "project" }))).toBe(
			"/memory/projects/p0",
		);
		expect(hrefOf(node({ id: "pg", kind: "page", note: "abcdefabcdef" }))).toBe(
			"/notes/abcdefabcdef",
		);
		// without its note a page cannot be opened, and a bubble is opened on the map
		expect(hrefOf(node({ id: "pg", kind: "page" }))).toBeNull();
		expect(hrefOf(node({ id: "g_p0", kind: "group" }))).toBeNull();
	});
});

describe("the map read as a list", () => {
	const server = fixtureServer(
		fixtureDots({ projects: 2, facts: 12, conversations: 4, pages: 2 }),
	);
	const index = indexMap(server(ALL));

	test("every dot stands in exactly one section", () => {
		const listed = sectionsOf(index).flatMap((s) => [
			...(s.projectNode ? [s.projectNode.id] : []),
			...s.kinds.flatMap((k) => k.items.map((n) => n.id)),
		]);
		expect(listed.sort()).toEqual(index.map.nodes.map((n) => n.id).sort());
	});

	test("newest first, under the project's name", () => {
		const [first] = sectionsOf(index);
		expect(first?.name).toBe("garden-planner");
		expect(first?.kinds.map((k) => k.title)).toEqual([
			"Pages",
			"Facts",
			"Conversations",
		]);
		const dates = first?.kinds[1]?.items.map((n) => n.date as number) ?? [];
		expect(dates).toEqual([...dates].sort((a, b) => b - a));
		expect(first?.total).toBe(18);
	});

	test("a topic across projects has a section of its own, before the projects", () => {
		const topic = (id: string, project: string | null) => ({
			id,
			kind: "topic" as const,
			label: id,
			project,
			x: 0,
			y: 0,
		});
		const sections = sectionsOf(
			indexMap({
				...index.map,
				nodes: [
					topic("t-shared", null),
					topic("t-own", "p0"),
					...index.map.nodes,
				],
			}),
		);
		const holding = (id: string) =>
			sections.find((s) =>
				s.kinds.some((k) => k.items.some((n) => n.id === id)),
			)?.name;
		expect(holding("t-shared")).toBe("Topics across projects");
		expect(holding("t-own")).toBe("garden-planner");
		expect(sections[0]?.name).toBe("Topics across projects");
	});

	test("the links of an item are the lines of the map", () => {
		const linked = linkedOf(index, "f0_0").map((l) => l.node.id);
		expect(linked[0]).toBe("p0");
		expect(linked).toContain("c0_0");
		expect(linked).toContain("g0x0");
	});

	test("it counts the dots and the projects", () => {
		expect(counts(index.map)).toEqual({ items: 36, projects: 2 });
	});
});

describe("a large map in bubbles", () => {
	const dots = fixtureDots({
		projects: 5,
		facts: 700,
		conversations: 290,
		pages: 10,
	});
	const server = fixtureServer(dots);
	const closed = indexMap(server(ALL));

	test("a closed project is one section with its bubble", () => {
		const sections = sectionsOf(closed);
		expect(sections).toHaveLength(5);
		expect(sections[0]).toMatchObject({
			name: "garden-planner",
			total: 1000,
			projectNode: null,
			group: { id: "g_p0" },
			kinds: [],
		});
		expect(counts(closed.map)).toEqual({ items: 5000, projects: 5 });
	});

	test("an open project has its items and its months", () => {
		const open = indexMap(server({ ...ALL, open: ["g_p0"] }));
		const [first] = sectionsOf(open);
		expect(first?.group).toBeNull();
		expect(first?.projectNode?.id).toBe("p0");
		expect(first?.months.length).toBeGreaterThan(1);
		expect(first?.months[0]?.id).toMatch(/^m_p0_\d{6}$/);
		// newest month first
		expect(first?.months[0]?.id.localeCompare(first.months[1]?.id ?? "")).toBe(
			1,
		);
	});

	test("opening and closing keeps a list of the open bubbles", () => {
		expect(toggleOpen([], "g_p0", true)).toEqual(["g_p0"]);
		expect(toggleOpen(["g_p0"], "g_p0", true)).toEqual(["g_p0"]);
		expect(toggleOpen(["g_p0", "m_p0_202612", "g_p1"], "g_p0", false)).toEqual([
			"g_p1",
		]);
		expect(toggleOpen(["g_p0", "m_p0_202612"], "m_p0_202612", false)).toEqual([
			"g_p0",
		]);
		// the server takes no more than 50
		const many = Array.from({ length: 50 }, (_, i) => `g_${i}`);
		const next = toggleOpen(many, "g_new", true);
		expect(next).toHaveLength(50);
		expect(next.at(-1)).toBe("g_new");
	});

	test("a search result inside a bubble is counted there and can be revealed", () => {
		const fact = dots.find((d) => d.id === "c0_0");
		const result = {
			id: "c0_0",
			project: "p0",
			date: fact?.date as number,
		};
		const found = foundIn(closed, [result]);
		expect(found.ids.size).toBe(0);
		expect(found.inside.get("g_p0")).toBe(1);
		expect(openFor(closed, result)).toEqual(["g_p0"]);
		const open = indexMap(server({ ...ALL, open: ["g_p0"] }));
		const months = openFor(open, result);
		expect(months).toHaveLength(1);
		expect(months[0]).toMatch(/^m_p0_\d{6}$/);
		expect(foundIn(open, [result]).inside.get(months[0] as string)).toBe(1);
		const all = indexMap(
			server({ ...ALL, open: ["g_p0", months[0] as string] }),
		);
		expect(openFor(all, result)).toEqual([]);
		expect(foundIn(all, [result]).ids.has("c0_0")).toBe(true);
	});
});
