import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	memoryAnswer,
	memoryDevice,
	memoryFact,
	memoryProject,
	memoryTopic,
} from "../../db/schema.js";
import { createTopicKey } from "../keys.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import { createTopics, type Topics } from "./topics.js";

// Made-up projects and subjects only.

let h: StorageHarness;
let topics: Topics;
beforeEach(async () => {
	h = await makeStorage();
	let n = 0;
	topics = createTopics({
		db: h.db,
		key: createTopicKey(h.secrets),
		clock: h.clock,
		newId: () => `t${++n}`,
	});
	for (const [id, name] of [
		["garden", "garden-planner"],
		["recipes", "recipe-box"],
		["diary", "weather-diary"],
	] as const) {
		h.db.insert(memoryProject).values({ id, name, createdAt: 1 }).run();
		for (const n of [1, 2])
			h.db
				.insert(memoryFact)
				.values({
					id: `${id}-${n}`,
					projectId: id,
					kind: "fact",
					level: "seen",
					state: "current",
					origin: "session",
					sealed: Buffer.alloc(1),
					hash: `${id}-${n}`,
					happenedAt: 1,
					createdAt: 1,
					updatedAt: 1,
				})
				.run();
	}
});
afterEach(async () => {
	await h.cleanup();
});

const all = ["garden", "recipes", "diary"];
const namesOf = (fact: string, sight: string[] | null = null) =>
	(topics.of([fact], sight).get(fact) ?? []).map((t) => t.name);
const apart = (project: string, on: boolean) => {
	h.db
		.update(memoryProject)
		.set({ apart: on })
		.where(eq(memoryProject.id, project))
		.run();
	topics.setApart(project);
};
const remove = (project: string) => {
	h.db.delete(memoryProject).where(eq(memoryProject.id, project)).run();
	topics.sweep();
};
const id = (name: string) =>
	topics.list().find((t) => t.name === name)?.id ?? "";

describe("topics", () => {
	test("one name is one topic across projects, in any spelling", () => {
		topics.assign("garden-1", ["Backups"], "neod");
		topics.assign("recipes-1", ["backup"], "neod");
		expect(namesOf("recipes-1")).toEqual(["Backups"]);
		expect(topics.list()).toMatchObject([
			{
				name: "Backups",
				projects: [
					{ project: "garden", facts: 1 },
					{ project: "recipes", facts: 1 },
				],
			},
		]);
	});

	test("a name is sealed in the database", () => {
		topics.assign("garden-1", ["Zeppelin mooring"], "neod");
		const [row] = h.db.select().from(memoryTopic).all();
		expect(row?.sealed.toString("latin1")).not.toContain("Zeppelin");
		expect(row?.hash).not.toContain("zeppelin");
	});

	test("a fact has at most three, and no project's name is one", () => {
		topics.assign(
			"garden-1",
			[
				"Recipe box",
				"weather diary",
				"src/a",
				"Backups",
				"Builds",
				"Tests",
				"Four",
			],
			"neod",
		);
		expect(namesOf("garden-1").sort()).toEqual(["Backups", "Builds", "Tests"]);
		expect(() => topics.assign("garden-1", ["More"], "owner")).toThrow(
			/at most/,
		);
	});

	test("a computer is told a name only if it may see where it came from", () => {
		topics.assign("garden-1", ["Backups"], "neod");
		topics.assign("recipes-1", ["Backups"], "neod");
		expect(namesOf("recipes-1", ["recipes"])).toEqual([]);
		expect(namesOf("recipes-1", all)).toEqual(["Backups"]);
		expect(topics.names("recipes", ["recipes"])).toEqual([]);
		expect(topics.names("recipes", ["recipes", "garden"])).toEqual(["Backups"]);
		topics.rename(id("Backups"), "Safety copies");
		expect(namesOf("recipes-1", ["recipes"])).toEqual(["Safety copies"]);
	});

	test("says how many facts other projects have, of those the viewer sees", () => {
		topics.assign("garden-1", ["Backups"], "neod");
		topics.assign("recipes-1", ["Backups"], "neod");
		topics.assign("recipes-2", ["Backups"], "neod");
		topics.assign("diary-1", ["Backups"], "neod");
		expect(topics.about("garden-1", ["garden", "recipes"])).toEqual([
			{ name: "Backups", others: 2 },
		]);
		expect(topics.about("garden-1", ["garden"])).toEqual([
			{ name: "Backups", others: 0 },
		]);
	});

	test("what the owner took off stays off", () => {
		topics.assign("garden-1", ["Backups"], "neod");
		topics.remove("garden-1", id("Backups"));
		topics.assign("garden-1", ["Backups"], "neod");
		expect(namesOf("garden-1")).toEqual([]);
		topics.assign("garden-1", ["Backups"], "owner");
		expect(namesOf("garden-1")).toEqual(["Backups"]);
	});

	test("joining, hiding and undoing both", () => {
		topics.assign("garden-1", ["Backups"], "neod");
		topics.assign("recipes-1", ["Restores"], "neod");
		const [a, b] = [id("Backups"), id("Restores")];
		topics.merge(b, a);
		expect(namesOf("recipes-1")).toEqual(["Backups"]);
		topics.assign("diary-1", ["restore"], "neod");
		expect(namesOf("diary-1")).toEqual(["Backups"]);
		expect(topics.list()[0]?.joined).toEqual([{ id: b, name: "Restores" }]);
		topics.hide(a, true);
		expect(namesOf("garden-1")).toEqual([]);
		expect(topics.list()[0]?.hidden).toBe(true);
		topics.hide(a, false);
		topics.unmerge(b);
		expect(namesOf("recipes-1")).toEqual(["Restores"]);
	});

	test("a project kept to itself has topics of its own", () => {
		topics.assign("garden-1", ["Sourdough", "Backups"], "neod");
		topics.assign("recipes-1", ["Backups"], "neod");
		apart("garden", true);
		expect(namesOf("garden-1").sort()).toEqual(["Backups", "Sourdough"]);
		// nobody else's facts are on a topic of it, and no other computer is told a name it gave
		for (const sight of [["recipes"], ["recipes", "diary"]]) {
			expect(namesOf("recipes-1", sight)).toEqual([]);
			expect(topics.names("recipes", sight)).toEqual([]);
		}
		expect(topics.about("garden-1", all)).toContainEqual({
			name: "Backups",
			others: 0,
		});
		expect(topics.names("garden", ["garden", "recipes"]).sort()).toEqual([
			"Backups",
			"Sourdough",
		]);
		topics.assign("diary-1", ["Sourdough"], "neod");
		expect(
			topics.about("garden-1", all).find((t) => t.name === "Sourdough"),
		).toEqual({ name: "Sourdough", others: 0 });
		// its facts gave the name themselves, so that computer may hear it
		expect(namesOf("diary-1", ["diary"])).toEqual(["Sourdough"]);

		apart("garden", false);
		expect(topics.about("garden-1", all)).toContainEqual({
			name: "Sourdough",
			others: 1,
		});
		expect(topics.list().filter((t) => t.name === "Sourdough")).toHaveLength(1);
	});

	test("forgetting a project takes the names only it used", () => {
		topics.assign("garden-1", ["Sourdough", "Backups"], "neod");
		topics.assign("recipes-1", ["Backups"], "neod");
		remove("garden");
		expect(topics.list().map((t) => t.name)).toEqual(["Backups"]);
		expect(h.db.select().from(memoryTopic).all()).toHaveLength(1);
		expect(namesOf("recipes-1", ["recipes"])).toEqual(["Backups"]);
	});
});

describe("names that are not topics, and names no fact is on", () => {
	test("a folder's name is none, nor a project's inside a longer one", () => {
		h.db
			.insert(memoryDevice)
			.values({
				id: "d1",
				name: "laptop",
				platform: "linux",
				tokenId: "tok1",
				createdAt: 1,
			})
			.run();
		h.db
			.insert(memoryAnswer)
			.values({
				deviceId: "d1",
				localId: "local-1",
				projectId: "garden",
				answer: "yes",
				folder: "~/code/shed-notes",
			})
			.run();
		topics.assign(
			"garden-1",
			["shed-notes", "recipe-box deploy", "name.co.uk", "Watering"],
			"neod",
		);
		expect(namesOf("garden-1")).toEqual(["Watering"]);
	});

	test("a name with no current fact is told to no call", () => {
		topics.assign("garden-1", ["Watering"], "neod");
		expect(topics.names("garden", all)).toEqual(["Watering"]);
		h.db
			.update(memoryFact)
			.set({ state: "replaced" })
			.where(eq(memoryFact.id, "garden-1"))
			.run();
		expect(topics.names("garden", all)).toEqual([]);
	});

	test("what the owner joined or hid is kept without facts", () => {
		topics.assign("garden-1", ["Watering"], "neod");
		topics.assign("garden-2", ["Irrigation"], "neod");
		topics.merge(id("Irrigation"), id("Watering"));
		topics.assign("recipes-1", ["Proving"], "neod");
		topics.hide(id("Proving"), true);
		h.db.delete(memoryFact).run();
		topics.sweep();
		// the joined pair stays joined, and the hidden name stays hidden
		expect(h.db.select().from(memoryTopic).all()).toHaveLength(3);
		h.db.delete(memoryProject).run();
		topics.sweep();
		expect(h.db.select().from(memoryTopic).all()).toEqual([]);
	});

	test("a forgotten project's name that was joined into another goes too", () => {
		topics.assign("garden-1", ["Falcon Launch"], "neod");
		topics.assign("recipes-1", ["Launches"], "neod");
		topics.merge(id("Falcon Launch"), id("Launches"));
		apart("garden", true);
		remove("garden");
		expect(h.db.select().from(memoryTopic).all()).toHaveLength(1);
		expect(topics.list().map((t) => t.name)).toEqual(["Launches"]);
	});

	test("what a run gave and the owner then adds by name is the owner's", () => {
		topics.assign("garden-1", ["Watering"], "neod", "run1");
		topics.assign("garden-1", ["Watering"], "owner");
		topics.unsort("run1");
		expect(namesOf("garden-1")).toEqual(["Watering"]);
	});

	test("a name only a blocked project uses is in no call, the owner's too", () => {
		topics.assign("garden-1", ["Falcon Launch"], "owner");
		topics.assign("recipes-1", ["Proving"], "neod");
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "garden"))
			.run();
		expect(topics.names("recipes", ["recipes"])).toEqual(["Proving"]);
		expect(topics.names(null, null)).toEqual(["Proving"]);
	});

	test("a hidden topic stays hidden for a project that is then kept to itself", () => {
		topics.assign("garden-1", ["Watering"], "neod");
		topics.hide(id("Watering"), true);
		apart("garden", true);
		expect(namesOf("garden-1")).toEqual([]);
		expect(topics.list().map((t) => t.hidden)).toEqual([true]);
	});
});
