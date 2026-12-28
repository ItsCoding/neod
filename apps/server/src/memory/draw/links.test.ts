import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryRow } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../../api-tokens/service.js";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { memoryDevice, memoryProject, memoryTopic } from "../../db/schema.js";
import { SecretStore } from "../../secrets/store.js";
import { NOW } from "../test-support.js";
import { createMemory, type Memory } from "../wiring.js";
import type { DrawModel } from "./model.js";
import { drawPrompt, drawRequest } from "./prompt.js";
import { writeDrawSettings } from "./settings.js";
import type { DrawCall, DrawnFact } from "./types.js";

// What a call that draws facts is told about topics, and what comes of its answer. Made-up projects and sentences only.

let dir: string;
let db: Db;
let memory: Memory;
let calls: DrawCall[];
/** What the model says of the one row of the next call. */
let answer: Partial<DrawnFact>;
const now = { value: NOW };
const dataKey = randomBytes(32);

const model: DrawModel = {
	ready: () => "ready",
	keyed: () => true,
	affords: () => true,
	async draw(call) {
		calls.push(call);
		return {
			ok: true,
			facts: call.rows.map((row) => ({
				kind: "fact" as const,
				text: row.text,
				quote: row.text,
				row: row.number,
				replaces: null,
				...answer,
			})),
		};
	},
};

/** Memory over the same database file and folders: a second call is a start of neod. */
function start() {
	const clock = () => now.value;
	return createMemory({
		db,
		secrets: new SecretStore(db, dataKey, clock),
		tokens: createTokenService(db, clock),
		clock,
		dir: join(dir, "memory"),
		draw: {
			apiKey: () => "test-key",
			usage: {
				reserveMemory: () => ({ settle() {}, drop() {} }),
				sourceMonthMicros: () => 0,
			},
			model,
		},
	});
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-memory-links-"));
	db = openDb(join(dir, "neo.db"));
	runMigrations(db);
	calls = [];
	answer = {};
	now.value = NOW;
	writeDrawSettings(
		db,
		{ on: true, model: "claude-sonnet-5-6", limitUsd: 10, chats: true },
		1,
	);
	memory = start();
	db.insert(memoryDevice)
		.values({
			id: "dev1",
			name: "laptop",
			platform: "linux",
			tokenId: "tok1",
			createdAt: NOW,
		})
		.run();
	memory.decisions.begin(NOW);
});
afterEach(async () => {
	memory.stop();
	db.$client.close();
	await rm(dir, { recursive: true, force: true });
});

const folders = new Map<string, string>();
/** An "Only facts" folder of the computer; its project. */
function project(name: string) {
	const local = folders.get(name) ?? randomUUID();
	folders.set(name, local);
	memory.projects.answer("dev1", {
		v: 1,
		localId: local,
		name,
		answer: "facts",
	});
	return memory.projects.approved("dev1", local)?.id as string;
}

/** One sentence of the owner in a session of the project, drawn. */
async function drawn(id: string, text: string) {
	const rows: MemoryRow[] = [
		{ uuid: randomUUID(), at: now.value, kind: "message", text },
	];
	await memory.pending.append(
		{
			project: id,
			device: "dev1",
			external: randomUUID(),
			interactive: true,
		},
		rows,
	);
	now.value += 20 * 60_000;
	calls = [];
	await memory.draw.queue.tick();
	return calls.at(-1) as DrawCall;
}

const facts = (id: string) =>
	memory.facts.list({ projects: [id], everywhere: false }).facts;
const topicsOf = (id: string) =>
	[
		...memory.topics
			.of(
				facts(id).map((f) => f.id),
				null,
			)
			.values(),
	]
		.flat()
		.map((t) => t.name)
		.sort();

describe("drawing facts with topics", () => {
	test("asks for topics, joins and what lasts, and keeps what it is told", async () => {
		const garden = project("garden-planner");
		answer = {
			topics: ["Watering", "garden-planner", "src/server"],
			lasting: false,
		};
		const first = await drawn(garden, "The drip line runs at two");
		expect(first.topics).toBeUndefined();
		const request = drawRequest(first);
		expect(request.system).toContain("topics:");
		expect(JSON.stringify(request.schema)).toContain('"lasting"');
		// a project's own name and a path are no topics
		expect(topicsOf(garden)).toEqual(["Watering"]);

		answer = { topics: ["waterings"], same: 1 };
		const second = await drawn(garden, "The beds are watered in the night");
		expect(second.topics).toEqual(["Watering"]);
		// a name collected from text is data beside the rows, never part of the instruction
		expect(drawPrompt(second)).toContain('"topics":["Watering"]');
		expect(drawRequest(second).system).not.toContain("Watering");
		expect(facts(garden).map((f) => f.said)).toEqual([2, 2]);
		expect(topicsOf(garden)).toEqual(["Watering", "Watering"]);
	});

	test("a database a restore brought back keeps to itself what was, topics and all", async () => {
		const garden = project("garden-planner");
		answer = { topics: ["Sourdough"] };
		await drawn(garden, "The starter is fed every morning");
		memory.projects.keepApart(garden, true);
		// as a backup from before the switch holds it
		db.update(memoryProject).set({ apart: false }).run();
		db.update(memoryTopic).set({ ownProject: null }).run();
		memory.stop();
		memory = start();
		expect(db.select().from(memoryProject).all()).toMatchObject([
			{ id: garden, apart: true },
		]);
		expect(db.select().from(memoryTopic).all()).toMatchObject([
			{ ownProject: garden },
		]);
	});

	test("never names another project's facts or topics of one kept to itself", async () => {
		const garden = project("garden-planner");
		const recipes = project("recipe-box");
		answer = { topics: ["Sourdough"] };
		await drawn(garden, "The starter is fed every morning");
		memory.projects.keepApart(garden, true);

		answer = { topics: ["Releases"] };
		const other = await drawn(recipes, "Releases go out on Friday");
		expect(JSON.stringify(other)).not.toContain("Sourdough");
		expect(JSON.stringify(other)).not.toContain("starter");

		// from inside, its own names alone
		const own = await drawn(garden, "The starter rests at night");
		expect(own.topics).toEqual(["Sourdough"]);
		expect(JSON.stringify(own)).not.toContain("Releases");
		expect(topicsOf(recipes)).toEqual(["Releases"]);
	});
});

describe("a damaged list of switches", () => {
	test("keeps everything to itself, says so on the Overview, and starts anew when confirmed", async () => {
		const garden = project("garden-planner");
		const ids = () => memory.attention().map((item) => item.id);
		expect(ids()).not.toContain("memory-apart-unknown");
		memory.projects.keepApart(garden, true);
		const list = join(dir, "memory-deletions", "apart.jsonl");
		await appendFile(list, "\n{broken\n");
		memory.stop();
		memory = start();
		expect(ids()).toContain("memory-apart-unknown");
		expect(await memory.receiving.state()).toMatchObject({
			open: false,
			reason: "list-damaged",
		});
		memory.receiving.confirm();
		expect(ids()).not.toContain("memory-apart-unknown");
		expect((await memory.receiving.state()).reason).not.toBe("list-damaged");
	});
});
