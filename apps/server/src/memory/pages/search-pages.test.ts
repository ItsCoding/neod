import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	MemoryAppSearchReply,
	MemorySearchRequest,
	MemoryStorage,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type MemoryApp, startMemoryApp } from "../../../test/memory-app.js";
import { createNotesEvents } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
import { SecretStore } from "../../secrets/store.js";
import { createFacts } from "../facts/store.js";
import { createFactKeys, createPageKeys } from "../keys.js";
import { createSection } from "./section.js";
import { createPages } from "./store.js";
import { createDocEditor, syncPage } from "./sync.js";
import { appendBlocks } from "./test-notes.js";

// Pages in the search of Memory: for the owner and their Assistant, never for a computer. Made-up names only.

const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
const use = (name: string, input: Record<string, unknown>) => ({
	content: [{ type: "tool_use" as const, name, input }],
});

let dir: string;
let app: MemoryApp;
let dataKey: Buffer;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-page-search-"));
	dataKey = randomBytes(32);
	app = await startMemoryApp(join(dir, "memory"), {
		features: ["home", "memory", "gateway", "assistant", "notes"],
		appDeps: { dataKey },
	});
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const clock = () => app.h.clock.now;

function parts() {
	const db = app.h.db;
	const secrets = new SecretStore(db, dataKey, clock);
	const facts = createFacts({ db, keys: createFactKeys(secrets), clock });
	const store = createNotesStore(db, { clock });
	const pages = createPages({
		db,
		keys: createPageKeys(secrets),
		facts,
		clock,
	});
	const section = createSection({
		db,
		notes: { store, events: createNotesEvents() },
		pages,
	});
	const editor = createDocEditor({ store, live: () => undefined });
	const sync = (page: string) => syncPage({ pages, store, editor }, page);
	return { facts, store, pages, section, sync };
}

/** A computer with a folder it sends, and that project's id. */
async function computer() {
	const laptop = await app.computer("laptop");
	const folder = laptop.folder("shed");
	await folder.answer("yes");
	await folder.send("s1", [
		{ uuid: "u1", at: 1, kind: "message", text: "the zzword is in the talk" },
	]);
	const [project] = await app.get<{ id: string }[]>("memory.projects.list");
	return { laptop, project: project?.id as string };
}

/** Tells the index something changed: the pages here are written past the app. */
const wake = () =>
	app.run("memory.facts.add", {
		project: null,
		kind: "fact",
		text: `Nothing much ${clock()}.`,
	});

/** A paragraph on the project's page, as a run writes it. */
async function write(project: string, text: string) {
	const p = parts();
	const fact = p.facts.add({
		project,
		kind: "decision",
		text: "The shed has a door.",
		level: "owner",
		origin: "app",
		source: { type: "none" },
		happenedAt: clock(),
	}).fact;
	if (!fact) throw new Error("no fact");
	const [page] = p.section.apply(
		[
			{
				type: "add",
				page: null,
				project,
				text,
				links: [],
				facts: [fact.id],
				level: "owner",
			},
		],
		"run1",
	);
	if (!page) throw new Error("no page");
	p.sync(page);
	app.h.clock.now += 2000;
	await wake();
	const paragraph = p.pages.paragraphs({ page }).at(-1)?.id as string;
	const noteId = p.pages.page(page)?.noteId as string;
	return { page, paragraph, noteId, fact };
}

const indexed = () =>
	expect
		.poll(async () => {
			const { index } = await app.get<MemoryStorage>("memory.storage.get");
			return index.paused === null && index.rowsLeft + index.meaningLeft === 0;
		})
		.toBe(true);

const search = (request: MemorySearchRequest) =>
	app.run<MemoryAppSearchReply>("memory.search", request);
const found = async (request: MemorySearchRequest = { q: "zzword" }) =>
	(await search(request)).pages?.map((p) => [p.page, p.best.text]) ?? [];

describe("pages in the search", () => {
	test("a paragraph is found, with its page", async () => {
		const { project } = await computer();
		const own = await write(project, "The zzword hangs behind the door.");
		await indexed();
		await expect
			.poll(() => found())
			.toEqual([[own.page, "The zzword hangs behind the door."]]);
		const reply = await search({ q: "zzword" });
		expect(reply.pages?.[0]).toMatchObject({
			noteId: own.noteId,
			title: "shed",
		});
		expect(await found({ q: "zzword", project })).toHaveLength(1);
		// a page is of no computer and is no kind of row
		expect(await found({ q: "zzword", kind: "message" })).toEqual([]);
		expect(await found({ q: "zzword", kind: "fact" })).toEqual([]);
	});

	test("a computer's search never holds a page", async () => {
		const { laptop, project } = await computer();
		await write(project, "The zzword hangs behind the door.");
		await indexed();
		await expect.poll(() => found()).toHaveLength(1);
		const res = await app.h.app.inject({
			method: "POST",
			url: "/api/memory/device/mcp",
			remoteAddress: "127.0.0.1",
			headers: {
				"x-neo-listener": "internal",
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				authorization: `Bearer ${laptop.token}`,
			},
			payload: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "memory_search", arguments: { query: "zzword" } },
			}),
		});
		const text = res.json().result.content[0].text as string;
		expect(text).toContain("in the talk");
		expect(text).not.toContain("behind the door");
		expect(text).not.toContain("page");
	});

	test("the Assistant's search gives the pages", async () => {
		const { project } = await computer();
		const own = await write(project, "The zzword hangs behind the door.");
		await indexed();
		await expect.poll(() => found()).toHaveLength(1);
		const chat = await app.session.createChat();
		app.h.fake.script([
			use("memory_search", { query: "zzword" }),
			say("done"),
		] as never);
		await app.session.send(chat, { text: "where is it?", pasted: [] });
		const asked = JSON.stringify(
			(app.h.fake.requests()[1] as { body: { messages: unknown } }).body
				.messages,
		);
		expect(asked).toContain("behind the door");
		expect(asked).toContain(own.page);
	});

	test("a rewrite replaces the piece; what the owner took out or put away is not found", async () => {
		const { project } = await computer();
		const own = await write(project, "The zzword hangs behind the door.");
		await indexed();
		await expect.poll(() => found()).toHaveLength(1);
		const p = parts();
		app.h.clock.now += 2000;
		p.section.apply(
			[
				{
					type: "rewrite",
					paragraph: own.paragraph,
					version: 1,
					text: "The zzword now lies under the mat.",
					links: [],
					facts: [own.fact.id],
					level: "owner",
				},
			],
			"run2",
		);
		await wake();
		await expect
			.poll(() => found())
			.toEqual([[own.page, "The zzword now lies under the mat."]]);
		// the owner takes the reference out of the note
		createDocEditor({ store: p.store, live: () => undefined }).edit(
			own.noteId,
			(content) => content.delete(0, content.length),
		);
		appendBlocks(p.store, own.noteId, [
			{ type: "p", children: [{ text: "mine" }] },
		]);
		expect(await found()).toEqual([]);
		p.pages.unmarkInserted([own.paragraph]);
		p.sync(own.page);
		expect(await found()).toHaveLength(1);
		p.store.trash(own.noteId);
		expect(await found()).toEqual([]);
	});

	test("deleting the project takes its pages out of the index", async () => {
		const { project } = await computer();
		await write(project, "The zzword hangs behind the door.");
		await indexed();
		await expect.poll(() => found()).toHaveLength(1);
		await app.confirm();
		await app.run("memory.storage.delete", { by: "project", project });
		await indexed();
		expect(await found()).toEqual([]);
	});
});
