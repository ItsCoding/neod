import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MEMORY_TOOL_NAMES,
	type MemoryProjectSummary,
	type SummaryReply,
} from "@neo/shared";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import {
	memoryFact,
	memoryFactApart,
	memoryFactTopic,
	memoryGrant,
	memoryTopic,
} from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { createApartList } from "./apart-list.js";
import { createTopics } from "./facts/topics.js";
import { createTopicKey } from "./keys.js";
import { createProjects } from "./projects.js";

// "Keep to itself" as connected computers meet it: every memory tool and the start of a session, after a project was
// kept to itself. Made-up projects and words only; `zeppelin` marks everything of the kept one.

const dataKey = randomBytes(32);
let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-apart-"));
	app = await startMemoryApp(join(dir, "memory"), { appDeps: { dataKey } });
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

async function call(
	token: string,
	name: string,
	args: Record<string, unknown> = {},
) {
	const res = await app.h.app.inject({
		method: "POST",
		url: "/api/memory/device/mcp",
		remoteAddress: "127.0.0.1",
		headers: {
			"x-neo-listener": "internal",
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${token}`,
		},
		payload: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	const { result } = res.json() as {
		result: { content: { text: string }[]; isError: boolean };
	};
	return result.content[0]?.text ?? "";
}

test("forgetting a project takes its facts, their links and the names only it used", async () => {
	const laptop = await app.computer("laptop");
	const garden = laptop.folder("garden-planner");
	const invoice = laptop.folder("invoice-tool");
	await garden.answer("yes");
	await invoice.answer("yes");
	const list = await app.get<MemoryProjectSummary[]>("memory.projects.list");
	const [g, i] = ["garden-planner", "invoice-tool"].map(
		(name) => list.find((p) => p.name === name)?.id as string,
	) as [string, string];
	for (const [project, text] of [
		[g, "The zeppelin hose is in the shed"],
		[g, "The zeppelin hose hangs in the shed"],
		[i, "Invoices are sent monthly"],
	])
		await call(laptop.token, "memory_remember", { project, text });
	const facts = () => app.h.db.select().from(memoryFact).all();
	const secrets = new SecretStore(app.h.db, dataKey, () => AT);
	const topics = createTopics({
		db: app.h.db,
		key: createTopicKey(secrets),
		clock: () => AT,
	});
	const [first, second] = facts().filter((f) => f.projectId === g);
	const other = facts().find((f) => f.projectId === i)?.id as string;
	topics.assign(first?.id as string, ["Zeppelins", "Watering"], "neod");
	topics.assign(other, ["Watering"], "neod");
	app.h.db
		.insert(memoryFactApart)
		.values({ a: first?.id as string, b: second?.id as string })
		.run();

	await app.confirm();
	await app.run("memory.projects.forget", { project: g });

	expect(facts().map((f) => f.id)).toEqual([other]);
	expect(app.h.db.select().from(memoryFactApart).all()).toEqual([]);
	expect(app.h.db.select().from(memoryFactTopic).all()).toMatchObject([
		{ factId: other },
	]);
	expect(topics.list().map((t) => t.name)).toEqual(["Watering"]);
	expect(app.h.db.select().from(memoryTopic).all()).toHaveLength(1);
	expect(secrets.get(`memory/facts/${g}`)).toBeFalsy();
	// and so does the last fact of a topic, deleted by itself
	await app.run("memory.facts.delete", { ids: [other] });
	expect(app.h.db.select().from(memoryTopic).all()).toEqual([]);
});

test("nothing of a project kept to itself reaches another", async () => {
	const laptop = await app.computer("laptop");
	const tower = await app.computer("tower");
	const garden = laptop.folder("garden-planner");
	const invoice = laptop.folder("invoice-tool");
	await garden.answer("yes");
	await invoice.answer("yes");
	await tower.folder("recipe-box").answer("yes");
	await garden.send("ext-g", [message("g1", "the zeppelin hose leaks")]);
	await invoice.send("ext-i", [message("i1", "invoices go out monthly")]);
	const list = await app.get<MemoryProjectSummary[]>("memory.projects.list");
	const id = (name: string) => list.find((p) => p.name === name)?.id as string;
	const [g, i] = [id("garden-planner"), id("invoice-tool")];
	for (const [project, text] of [
		[g, "The zeppelin hose is in the shed"],
		[i, "Invoices are sent monthly"],
	])
		await call(laptop.token, "memory_remember", { project, text });
	await app.run("memory.timeline.noteAdd", {
		project: g,
		at: AT,
		text: "a zeppelin day",
	});
	const factOf = (project: string) =>
		app.h.db
			.select()
			.from(memoryFact)
			.all()
			.find((f) => f.projectId === project)?.id as string;

	const topics = createTopics({
		db: app.h.db,
		key: createTopicKey(new SecretStore(app.h.db, dataKey, () => AT)),
		clock: () => AT,
	});
	topics.assign(factOf(g), ["Zeppelins", "Watering"], "neod");
	topics.assign(factOf(i), ["Watering"], "neod");
	const projects = createProjects({
		db: app.h.db,
		clock: () => AT,
		moveActivity: () => {},
		apart: createApartList(dir),
		apartChanged: (project) => topics.setApart(project),
	});
	// before: the other project's session reaches it
	expect(
		await call(laptop.token, "memory_search", {
			query: "zeppelin",
			from_project: i,
		}),
	).toContain("zeppelin");
	projects.keepApart(g, true);
	// a grant does not open it either
	app.h.db
		.insert(memoryGrant)
		.values({ deviceId: tower.device, projectId: g })
		.run();

	const range = { from: day(AT - 86_400_000), to: day(AT + 86_400_000) };
	const asked: [string, Record<string, unknown>][] = [
		["memory_search", { query: "zeppelin hose shed" }],
		["memory_search", { query: "zeppelin", project: g }],
		["memory_read", { fact: factOf(g) }],
		["memory_read", { fact: factOf(i) }],
		["memory_read", { address: "#1", project: g }],
		["memory_project", {}],
		["memory_project", { project: g }],
		["memory_project", { project: i }],
		["memory_timeline", range],
		["memory_timeline", { ...range, project: g }],
		["memory_remember", { project: g, text: "from outside" }],
		["memory_remember", { project: i, text: "x", replaces: factOf(g) }],
		["agent_files_list", {}],
		["agent_files_read", { name: "notes.md" }],
		["agent_files_write", { name: "notes.md", text: "x", project: i }],
		["agent_files_delete", { name: "notes.md", project: i }],
	];
	// every tool is asked: a new one has to be added here
	expect(new Set(asked.map(([name]) => name))).toEqual(
		new Set(MEMORY_TOOL_NAMES),
	);
	// from another project of the same computer, from a plugin that says no project, and from a computer that claims to
	// be in it
	for (const [token, from] of [
		[laptop.token, { from_project: i }],
		[laptop.token, {}],
		[tower.token, { from_project: g }],
	] as const)
		for (const [name, args] of asked) {
			const text = await call(token, name, { ...args, ...from });
			expect(text, `${name} ${JSON.stringify(args)}`).not.toMatch(
				/zeppelin|garden-planner/i,
			);
		}

	const start = await app.post(
		"summary",
		{ v: 1, localId: invoice.localId },
		laptop.token,
	);
	expect((start.json() as SummaryReply).text).not.toMatch(/zeppelin|garden/i);

	// from inside, it is all there
	for (const [name, args, has] of [
		["memory_search", { query: "zeppelin hose" }, "zeppelin hose"],
		["memory_read", { fact: factOf(g) }, "Zeppelins"],
		["memory_project", { project: g }, "Nothing yet"],
	] as const)
		expect(
			await call(laptop.token, name, { ...args, from_project: g }),
		).toContain(has);
	// and the topic it shared says nothing of the other side
	expect(
		await call(laptop.token, "memory_read", {
			fact: factOf(g),
			from_project: g,
		}),
	).not.toContain("more in other projects");
});
