import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryProject } from "../../db/schema.js";
import { createFactKeys, createTopicKey } from "../keys.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import { createLinksView, type LinksView } from "./links-view.js";
import { createFacts, type Facts } from "./store.js";
import { createTopics, type Topics } from "./topics.js";

// What the screens about topics are given. Made-up projects and sentences only.

let h: StorageHarness;
let facts: Facts;
let topics: Topics;
let links: LinksView;

beforeEach(async () => {
	h = await makeStorage();
	facts = createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
		record: () => true,
	});
	topics = createTopics({
		db: h.db,
		key: createTopicKey(h.secrets),
		clock: h.clock,
	});
	links = createLinksView({
		db: h.db,
		facts,
		topics,
		rows: {
			row: (fact) => ({ ...fact, doubt: null }),
		},
	});
	for (const [id, name] of [
		["p1", "garden-planner"],
		["p2", "recipe-box"],
		["p3", "weather-diary"],
	] as const)
		h.db.insert(memoryProject).values({ id, name, createdAt: 1 }).run();
});
afterEach(async () => {
	await h.cleanup();
});

const add = (project: string, text: string, ...names: string[]) => {
	h.now.value += 1;
	const made = facts.add({
		project,
		kind: "fact",
		text,
		level: "seen",
		origin: "session",
		source: { type: "none" },
		happenedAt: h.now.value,
	});
	if (!made.fact) throw new Error(made.outcome);
	topics.assign(made.fact.id, names, "neod");
	return made.fact.id;
};

describe("the map of topics", () => {
	test("links nothing of a project kept to itself to another", () => {
		add("p1", "The beds are watered at night", "Watering");
		add("p2", "The starter is watered daily", "Watering");
		add("p3", "The gauge fills slowly", "Watering");
		h.db
			.update(memoryProject)
			.set({ apart: true })
			.where(eq(memoryProject.id, "p3"))
			.run();
		topics.setApart("p3");
		const map = links.map();
		for (const topic of map.topics) {
			const on = topic.projects.map((p) => p.project);
			if (on.includes("p3")) expect(on).toEqual(["p3"]);
		}
		expect(map.topics).toHaveLength(2);
		expect(map.projects.find((p) => p.id === "p3")?.apart).toBe(true);
		expect(links.ofProject("p3")).toMatchObject({
			apart: true,
			topics: [{ name: "Watering", others: 0 }],
		});
	});

	test("draws the facts of a small memory, and of one project alone", () => {
		add("p1", "The beds are watered at night", "Watering");
		add("p2", "The starter is watered daily", "Watering");
		expect(links.map().facts).toHaveLength(2);
		expect(links.map("p1").facts.map((f) => f.project)).toEqual(["p1"]);
	});
});

describe("the list and one topic", () => {
	test("draws one project's facts however many newer ones others have on the topic", () => {
		for (let n = 0; n < 3; n++) add("p1", `The shed door ${n} sticks`, "Sheds");
		for (let n = 0; n < 205; n++)
			add("p2", `Recipe ${n} wants a shed`, "Sheds");
		const drawn = links.map("p1").facts;
		expect(drawn.map((f) => f.project)).toEqual(["p1", "p1", "p1"]);
	});

	test("counts by project, says which names look alike, and lists what has not faded", () => {
		add("p1", "Rain is logged at noon", "Logging");
		add("p1", "The log rolls over weekly", "Logs");
		add("p2", "Errors are logged apart", "Logs");
		const list = links.list();
		expect(list.topics.map((t) => [t.name, t.facts])).toEqual([
			["Logs", 2],
			["Logging", 1],
		]);
		expect(list.alike).toHaveLength(0);
		add("p3", "One log for each day", "Logbook");
		add("p3", "The logbook is kept", "Logbooks");
		const logs = list.topics[0]?.id as string;
		const page = links.get(logs);
		expect(page.facts.map((f) => f.project).sort()).toEqual(["p1", "p2"]);
		expect(page.faded).toBe(0);
		expect(page.topic.projects.map((p) => p.name).sort()).toEqual([
			"garden-planner",
			"recipe-box",
		]);
	});

	test("names that begin alike are offered to be joined, the smaller into the larger", () => {
		add("p1", "Certificates renew in May", "Certificate");
		add("p2", "One certificate for all", "Certificates");
		add("p1", "Deploys run on Monday", "Deploy");
		add("p2", "The deployer has a key", "Deployer");
		add("p3", "A second deployer exists", "Deployer");
		const list = links.list();
		const id = (name: string) => list.topics.find((t) => t.name === name)?.id;
		expect(list.alike).toEqual([{ from: id("Deploy"), into: id("Deployer") }]);
	});

	test("refuses a name that is none when the owner adds it", () => {
		const fact = add("p1", "The shed is red");
		expect(() => links.add(fact, "a/b")).toThrow(/plain text/);
		links.add(fact, "Sheds");
		expect(links.ofFact(fact)).toMatchObject([{ name: "Sheds", others: 0 }]);
	});
});
