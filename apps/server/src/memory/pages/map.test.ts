import { MemoryMap, type MemoryMapFilter } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	memoryMapPlace,
	memoryProject,
	memorySession,
} from "../../db/schema.js";
import { createTopics, type Topics } from "../facts/topics.js";
import { createTopicKey } from "../keys.js";
import { createMemoryMap } from "./map.js";
import { makePages, type PagesHarness } from "./test-support.js";

let h: PagesHarness;
let notes: Map<string, string>;
let topics: Topics;
beforeEach(async () => {
	h = await makePages();
	notes = new Map();
	topics = createTopics({
		db: h.db,
		key: createTopicKey(h.secrets),
		clock: h.clock,
	});
});
afterEach(async () => {
	await h.cleanup();
});

const everything: MemoryMapFilter = {
	kinds: ["page", "topic", "fact", "conversation"],
	old: false,
};
const draw = (over: Partial<MemoryMapFilter> = {}) =>
	createMemoryMap({
		db: h.db,
		facts: h.facts,
		topics,
		pages: h.pages,
		note: (id) => {
			const title = notes.get(id);
			return title === undefined ? null : { title };
		},
		clock: h.clock,
	}).memoryMap({ ...everything, ...over });

const own = (project: string) => {
	const page = h.own(project);
	notes.set(page.noteId, `Notes on ${project}`);
	return page;
};
const conversation = (project: string, title: string, lastAt = h.now.value) => {
	const { id } = h.session(project);
	h.db.$client
		.prepare("update memory_session set title = ?, last_at = ? where id = ?")
		.run(title, lastAt, id);
	return id;
};
const from = (session: string) => ({
	origin: "session" as const,
	level: "guess" as const,
	source: {
		type: "session" as const,
		session,
		number: 1,
		device: "dev1",
		stored: true,
	},
});
const node = (map: MemoryMap, id: string) => map.nodes.find((n) => n.id === id);
const places = (map: MemoryMap) =>
	new Map(map.nodes.map((n) => [n.id, `${n.x} ${n.y}`]));
const lines = (map: MemoryMap) => map.lines.map(([a, b]) => `${a} ${b}`).sort();
const ids = (map: MemoryMap) => map.nodes.map((n) => n.id).sort();

/** `count` facts of a project, in one go. */
const many = (project: string, count: number) =>
	h.db.transaction(() => {
		for (let i = 0; i < count; i++) h.fact(project, `Fact ${i} of ${project}`);
	});
const conversations = (project: string, count: number) => {
	const first = h.session(project);
	const insert = h.db.$client.prepare(
		"insert into memory_session (id, project_id, device_id, external_id, title, started_at, last_at) values (?, ?, 'dev1', ?, 'Talk', 1, ?)",
	);
	for (let i = 1; i < count; i++)
		insert.run(
			`${project}-s${i}`,
			project,
			`x${i}`,
			// three months
			Date.UTC(2026, i % 3, 10),
		);
	h.db.$client
		.prepare("update memory_session set last_at = ? where id = ?")
		.run(Date.UTC(2026, 0, 10), first.id);
};

describe("the map of a small memory", () => {
	test("shows projects, pages, facts and conversations, with lines from data only", () => {
		h.project("p1");
		const talk = conversation("p1", "Releases");
		const page = own("p1");
		const topic = h.topic("t", "Pond", "p1");
		notes.set(topic.noteId, "Pond");
		const said = h.fact(
			"p1",
			"Releases are made with make release",
			from(talk),
		);
		const typed = h.fact("p1", "The pond is filled in May");
		h.paragraph(page.id, "p1", "About releases.", [said], [topic.id]);
		h.paragraph(topic.id, "p1", "About the pond.", [typed], [page.id]);
		const map = draw();
		expect(MemoryMap.parse(map)).toEqual(map);
		expect(map).toMatchObject({ grouped: false, total: 6 });
		expect(node(map, "p1")).toMatchObject({
			kind: "project",
			label: "garden-planner",
			project: "p1",
		});
		expect(node(map, page.id)).toMatchObject({
			kind: "page",
			label: "Notes on p1",
			project: "p1",
		});
		expect(node(map, topic.id)).toMatchObject({ project: null });
		expect(node(map, said.id)).toMatchObject({
			kind: "fact",
			label: "Releases are made with make release",
			level: "guess",
		});
		expect(node(map, talk)).toMatchObject({
			kind: "conversation",
			label: "Releases",
		});
		expect(lines(map)).toEqual(
			[
				`${page.id} p1`,
				`${said.id} p1`,
				`${typed.id} p1`,
				`${talk} p1`,
				`${said.id} ${talk}`,
				`${page.id} ${said.id}`,
				`${topic.id} ${typed.id}`,
				// linked both ways: one line that counts two
				[page.id, topic.id].sort().join(" "),
			].sort(),
		);
		expect(map.lines.find(([, , n]) => n === 2)).toBeDefined();
	});

	test("a long fact's label is cut", () => {
		h.project("p1");
		const fact = h.fact("p1", "word ".repeat(100).trim());
		expect([...(node(draw(), fact.id)?.label ?? "")]).toHaveLength(81);
	});

	test("old, replaced and doubtful facts say so; replaced ones are shown only when asked", () => {
		h.project("p1");
		const old = h.fact("p1", "The hedge is cut in June", {
			happenedAt: h.now.value - 200 * 86_400_000,
		});
		const first = h.fact("p1", "The pond is filled in May");
		h.facts.correct(first.id, "The pond is filled in April");
		const doubt = h.fact("p1", "The hedge is cut in July", {
			level: "guess",
			origin: "session",
		});
		h.db.$client
			.prepare("update memory_fact set contradicts = ? where id = ?")
			.run(old.id, doubt.id);
		const map = draw();
		expect(node(map, old.id)).toMatchObject({ old: true });
		expect(node(map, doubt.id)).toMatchObject({ doubt: true });
		expect(node(map, first.id)).toBeUndefined();
		expect(node(draw({ old: true }), first.id)).toMatchObject({
			replaced: true,
		});
		expect(lines(draw()).join()).not.toContain(first.id);
	});

	test("says when each item last happened or changed, a page's note, and what was marked wrong", () => {
		h.project("p1");
		const page = own("p1");
		const talkedAt = h.now.value - 1000;
		const talk = conversation("p1", "Pond", talkedAt);
		const old = h.fact("p1", "The hedge is cut in June");
		const wrong = h.fact("p1", "The pond is filled in May");
		h.facts.markWrong([wrong.id]);
		h.paragraph(page.id, "p1", "About the hedge.", [old]);
		const map = draw({ old: true });
		expect(node(map, "p1")).toMatchObject({ date: 1 });
		expect(node(map, talk)).toMatchObject({ date: talkedAt });
		expect(node(map, old.id)).toMatchObject({ date: old.happenedAt });
		expect(node(map, page.id)).toMatchObject({
			date: h.now.value,
			note: page.noteId,
		});
		expect(node(map, wrong.id)).toMatchObject({ replaced: true, wrong: true });
		expect(node(map, old.id)?.wrong).toBeUndefined();
		expect(MemoryMap.parse(map)).toEqual(map);
	});

	test("a page with nothing on it has no date", () => {
		h.project("p1");
		const page = own("p1");
		expect(node(draw(), page.id)?.date).toBeUndefined();
	});

	test("a filter moves nothing", () => {
		h.project("p1");
		h.project("p2", "other-project");
		const talk = conversation("p1", "Releases", 1000);
		const a = h.fact("p1", "One", from(talk));
		const b = h.fact("p2", "Two");
		own("p1");
		const all = places(draw());
		for (const filter of [
			{ kinds: [] },
			{ kinds: ["fact" as const] },
			{ project: "p1" },
			{ since: h.now.value },
		]) {
			const some = draw(filter);
			for (const [id, place] of places(some)) expect(all.get(id)).toBe(place);
		}
		expect(ids(draw({ kinds: [] }))).toEqual(["p1", "p2"]);
		expect(ids(draw({ kinds: ["fact"] }))).toEqual(
			["p1", "p2", a.id, b.id].sort(),
		);
		expect(ids(draw({ project: "p2" }))).toEqual(["p2", b.id].sort());
		expect(ids(draw({ since: 2000 }))).not.toContain(talk);
		expect(draw({ project: "p2" }).total).toBe(draw().total);
	});

	test("a project's map keeps a topic page its facts are on", () => {
		h.project("p1");
		h.project("p2", "other-project");
		const topic = h.topic("t", "Pond", "p1");
		notes.set(topic.noteId, "Pond");
		const fact = h.fact("p1", "The pond is filled in May");
		h.paragraph(topic.id, "p1", "About the pond.", [fact]);
		expect(ids(draw({ project: "p1" }))).toContain(topic.id);
		expect(ids(draw({ project: "p2" }))).toEqual(["p2"]);
	});

	test("a dot keeps its place; a new one moves no old one", () => {
		h.project("p1");
		for (let i = 0; i < 30; i++) h.fact("p1", `Fact ${i}`);
		const before = places(draw());
		for (let i = 30; i < 80; i++) h.fact("p1", `Fact ${i}`);
		h.project("p2", "other-project");
		h.fact("p2", "Of another");
		const after = places(draw());
		for (const [id, place] of before) expect(after.get(id)).toBe(place);
		expect(after.size).toBe(before.size + 52);
	});

	test("a deleted item leaves no place and no line", () => {
		h.project("p1");
		const talk = conversation("p1", "Releases");
		const page = own("p1");
		const fact = h.fact("p1", "One", from(talk));
		h.paragraph(page.id, "p1", "About one.", [fact]);
		draw();
		h.facts.delete([fact.id]);
		h.db.delete(memorySession).run();
		notes.delete(page.noteId);
		const map = draw();
		expect(ids(map)).toEqual(["p1"]);
		expect(map.lines).toEqual([]);
		expect(
			h.db
				.select()
				.from(memoryMapPlace)
				.all()
				.map((row) => row.ref)
				// the page is still there, in the trash: it keeps its place
				.sort(),
		).toEqual(["p1", page.id].sort());
	});

	test("a project that goes takes its places with it", () => {
		h.project("p1");
		h.fact("p1", "One");
		draw();
		h.db.$client.prepare("delete from memory_project where id = 'p1'").run();
		expect(h.db.select().from(memoryMapPlace).all()).toEqual([]);
		expect(draw()).toMatchObject({ nodes: [], lines: [], total: 0 });
	});
});

describe("the map of a large memory", () => {
	test("comes as a bubble per project, whose lines are counted; an opened one shows its dots", () => {
		h.project("p1");
		h.project("p2", "other-project");
		many("p1", 500);
		many("p2", 300);
		const topic = h.topic("t", "Pond", "p1");
		notes.set(topic.noteId, "Pond");
		const cited = h.fact("p1", "The pond");
		const more = h.fact("p1", "The hedge");
		h.paragraph(topic.id, "p1", "About both.", [cited, more]);
		const map = draw();
		expect(map).toMatchObject({ grouped: true, total: 805 });
		expect(map.nodes).toMatchObject([
			{ id: "g_p1", kind: "group", label: "garden-planner", count: 502 },
			{ id: "g_p2", kind: "group", label: "other-project", count: 300 },
			{ id: topic.id, kind: "page" },
		]);
		expect(map.lines).toEqual([[topic.id, "g_p1", 2]]);

		const open = draw({ open: ["g_p2"] });
		expect(open.nodes.filter((n) => n.kind === "fact")).toHaveLength(300);
		expect(node(open, "p2")?.kind).toBe("project");
		expect(node(open, "g_p2")).toBeUndefined();
		expect(node(open, "g_p1")).toEqual(node(map, "g_p1"));
		// the bubble stood where its project's dot stands
		expect(places(open).get("p2")).toBe(places(map).get("g_p2"));
		// and everything keeps its place when it is opened again
		expect(places(draw({ open: ["g_p2"] }))).toEqual(places(open));
	});

	test("more than 200 conversations of an opened project come as months", () => {
		h.project("p1");
		many("p1", 500);
		conversations("p1", 300);
		const map = draw({ open: ["g_p1"] });
		const months = map.nodes.filter((n) => n.kind === "group");
		expect(months.map((n) => n.id).sort()).toEqual([
			"m_p1_202601",
			"m_p1_202602",
			"m_p1_202603",
		]);
		expect(months.reduce((sum, n) => sum + (n.count ?? 0), 0)).toBe(300);
		expect(map.nodes.filter((n) => n.kind === "conversation")).toEqual([]);
		expect(map.nodes.filter((n) => n.kind === "fact")).toHaveLength(500);
		const one = draw({ open: ["g_p1", "m_p1_202602"] });
		expect(one.nodes.filter((n) => n.kind === "conversation")).toHaveLength(
			months.find((n) => n.id === "m_p1_202602")?.count ?? 0,
		);
		expect(places(one).get("m_p1_202601")).toBe(places(map).get("m_p1_202601"));
	});

	test("facts of no project are a bubble of their own", () => {
		h.project("p1");
		many("p1", 700);
		h.fact("p1", "Of none", { project: null });
		expect(draw().nodes.map((n) => [n.id, n.count])).toEqual([
			["g_p1", 700],
			["g_none", 1],
		]);
		expect(draw({ open: ["g_none"] }).nodes.map((n) => n.kind)).toContain(
			"fact",
		);
	});

	test("5,000 facts come as bubbles, at most 1,500 nodes, quickly", () => {
		for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
			h.project(id, id);
			many(id, 1000);
		}
		draw();
		// what makes it quick: no fact behind a bubble is opened
		const opened = vi.spyOn(h.facts, "list");
		const started = performance.now();
		const map = draw();

		// wide, for a busy machine: it takes tens of milliseconds
		expect(performance.now() - started).toBeLessThan(5000);
		expect(opened).not.toHaveBeenCalled();
		expect(map.total).toBe(5005);
		expect(map.nodes.length).toBeLessThanOrEqual(1500);
		expect(draw({ open: ["g_p1"] }).nodes.length).toBeLessThanOrEqual(1500);
	}, 60_000);
});

describe("topics on the map", () => {
	const on = (project: string, text: string, ...names: string[]) => {
		const { id } = h.fact(project, text);
		topics.assign(id, names, "neod");
		return id;
	};
	const idOf = (name: string) =>
		topics.list().find((t) => t.name === name)?.id ?? "";
	const count = (map: MemoryMap, from: string, to: string) =>
		map.lines.find(([a, b]) => a === from && b === to)?.[2];
	beforeEach(() => {
		h.project("p1", "garden-planner");
		h.project("p2", "recipe-box");
	});

	test("a topic is linked to its facts and its projects; one of a single project is of that project", () => {
		const night = on("p1", "The beds are watered at night", "Watering");
		on("p2", "The starter is watered daily", "Watering");
		on("p1", "The shed door sticks", "Sheds");
		const map = draw();
		expect(MemoryMap.parse(map)).toEqual(map);
		expect(node(map, idOf("Watering"))).toMatchObject({
			kind: "topic",
			label: "Watering",
			project: null,
		});
		expect(node(map, idOf("Sheds"))).toMatchObject({ project: "p1" });
		expect(lines(map)).toEqual(
			expect.arrayContaining([
				`${idOf("Watering")} ${night}`,
				`${idOf("Watering")} p1`,
				`${idOf("Watering")} p2`,
			]),
		);
		expect(
			draw({ kinds: ["fact"] }).nodes.some((n) => n.kind === "topic"),
		).toBe(false);
	});

	test("a hidden topic is not on it, and a joined one counts a fact once", () => {
		on("p1", "The beds are watered at night", "Watering", "Irrigation");
		on("p1", "The shed door sticks", "Sheds");
		topics.hide(idOf("Sheds"), true);
		topics.merge(idOf("Irrigation"), idOf("Watering"));
		const map = draw({ topics: true });
		expect(
			map.nodes.filter((n) => n.kind === "topic").map((n) => n.label),
		).toEqual(["Watering"]);
		expect(count(map, idOf("Watering"), "p1")).toBe(1);
	});

	test("in a large memory a shared topic stays a dot, with a line to each bubble", () => {
		many("p1", 700);
		on("p1", "The beds are watered at night", "Watering");
		on("p1", "The beds are watered twice in July", "Watering");
		on("p2", "The starter is watered daily", "Watering");
		on("p1", "The shed door sticks", "Sheds");
		const map = draw();
		expect(map.grouped).toBe(true);
		expect(ids(map)).toEqual(["g_p1", "g_p2", idOf("Watering")].sort());
		expect(count(map, idOf("Watering"), "g_p1")).toBe(2);
		expect(count(map, idOf("Watering"), "g_p2")).toBe(1);
		expect(ids(draw({ open: ["g_p1"] }))).toContain(idOf("Sheds"));
	});

	test("projects and topics alone are drawn whole, in the places they have", () => {
		many("p1", 700);
		on("p1", "The beds are watered at night", "Watering");
		on("p2", "The starter is watered daily", "Watering");
		on("p1", "The shed door sticks", "Sheds");
		const all = draw({ open: ["g_p1"] });
		const map = draw({ topics: true, kinds: ["topic"] });
		expect(map.grouped).toBe(false);
		expect(ids(map)).toEqual(
			["p1", "p2", idOf("Watering"), idOf("Sheds")].sort(),
		);
		expect(count(map, idOf("Watering"), "p2")).toBe(1);
		for (const id of ["p1", idOf("Watering"), idOf("Sheds")])
			expect(places(map).get(id)).toBe(places(all).get(id));
	});

	test("one project comes with the facts on its topics, and no other's", () => {
		const mine = on("p1", "The beds are watered at night", "Watering");
		h.fact("p1", "On no topic");
		on("p2", "The starter is watered daily", "Watering");
		on("p2", "Bread rests a night", "Bread");
		const map = draw({ topics: true, kinds: ["topic"], project: "p1" });
		expect(ids(map)).toEqual(["p1", mine, idOf("Watering")].sort());
		expect(node(map, mine)).toMatchObject({
			label: "The beds are watered at night",
		});
	});

	test("a project's faded facts are left out of its topics", () => {
		const id = on("p1", "The build is red", "Builds");
		h.db.$client
			.prepare(
				"update memory_fact set kind = 'fact', level = 'seen', origin = 'session', pinned = 0, lasting = 0 where id = ?",
			)
			.run(id);
		const alone = () =>
			ids(draw({ topics: true, kinds: ["topic"], project: "p1" }));
		expect(alone()).toContain(id);
		h.now.value += 15 * 24 * 3600_000;
		expect(alone()).not.toContain(id);
	});

	test("nothing of a project kept to itself is linked to another", () => {
		on("p1", "The beds are watered at night", "Watering");
		on("p2", "The starter is watered daily", "Watering");
		h.db
			.update(memoryProject)
			.set({ apart: true })
			.where(eq(memoryProject.id, "p2"))
			.run();
		topics.setApart("p2");
		const map = draw({ topics: true, kinds: ["topic"] });
		const its = map.nodes.filter((n) => n.kind === "topic");
		expect(its.map((n) => n.project).sort()).toEqual(["p1", "p2"]);
		expect(map.lines).toHaveLength(2);
	});
});
