import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
	MemoryPageSettings,
	type MemoryProjectSummary,
	memoryPageKeyName,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { TEST_KEY } from "../../../test/assistant-app.js";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../../test/memory-app.js";
import { createUsage } from "../../assistant/usage.js";
import { noteVersion, sealedSecret } from "../../db/schema.js";
import { createNotesEvents } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
import { canonicalContent, createNoteVersions } from "../../notes/versions.js";
import { SecretStore } from "../../secrets/store.js";
import { createFacts } from "../facts/store.js";
import { createFactKeys, createPageKeys } from "../keys.js";
import { memoryDirs } from "../location.js";
import { bytesBelow, filesBelow } from "../test-support.js";
import { createBatches } from "./batches.js";
import { createCurator } from "./curator.js";
import { mayWrite, mayWriteFrom } from "./input.js";
import { createSection } from "./section.js";
import { writePageSettings } from "./settings.js";
import { createPages } from "./store.js";
import { createDocEditor } from "./sync.js";
import { appendBlocks } from "./test-notes.js";

// THE PROOF for pages: after "Forget project" with "Delete them too", nothing neod wrote for the project is anywhere: not
// in the database, the note documents, the kept versions, the copies of the notes, or a batch at Anthropic (a fake here).
// And a backup from before does not bring it back.

/** In a fact, in a paragraph and its older wording, in a topic title, and in a paragraph the owner took over. */
const M = {
	fact: "MARKERfact7qzwagtail",
	older: "MARKERolder7qzredshank",
	paragraph: "MARKERparagraph7qzlapwing",
	title: "MARKERtitle7qzgoldfinch",
	taken: "MARKERtaken7qznuthatch",
};
const KEPT = "a sentence of the other project";

let dir: string;
let dbPath: string;
let logs: string[];
let app: MemoryApp;
let dataKey: Buffer;

const boot = () =>
	startMemoryApp(join(dir, "memory"), {
		dbPath,
		logs,
		features: ["home", "memory", "gateway", "notes"],
		appDeps: {
			dataKey,
			memory: { dir: join(dir, "memory") },
			notes: { dir: join(dir, "notes") },
		},
	});

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-pages-proof-"));
	dbPath = join(dir, "neo.db");
	logs = [];
	dataKey = randomBytes(32);
	app = await boot();
});
afterEach(async () => {
	await stop();
	rmSync(dir, { recursive: true, force: true });
});

/** The server and its database, so that the file is whole and nobody writes to it. */
async function stop() {
	await app.h.close();
	app.h.db.$client.close();
}

/** A file's text, unpacked where it is packed. */
const unpacked = (bytes: Buffer) =>
	bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;

async function found() {
	const notesDir = join(dir, "notes");
	const names = await filesBelow(notesDir);
	const places: Record<string, string> = {
		"the database file": await read(dbPath),
		"the write-ahead log": await read(`${dbPath}-wal`),
		"the kept versions": app.h.db
			.select()
			.from(noteVersion)
			.all()
			.map((row) => gunzipSync(row.content).toString("utf8"))
			.join("\n"),
		"the copies of the notes": (
			await Promise.all(
				names.map(async (name) =>
					unpacked(await readFile(join(notesDir, name))).toString("utf8"),
				),
			)
		).join("\n"),
		"the names of the copies": names.join("\n"),
		"the Memory folders": (
			await Promise.all(
				Object.values(memoryDirs(join(dir, "memory"))).map(async (path) =>
					(await bytesBelow(path)).toString("latin1"),
				),
			)
		).join("\n"),
		"the logs": logs.join("\n"),
	};
	return Object.entries(places).flatMap(([place, content]) =>
		Object.entries(M)
			.filter(([, marker]) =>
				content.toLowerCase().includes(marker.toLowerCase()),
			)
			.map(([what]) => `${what} in ${place}`),
	);
}
const read = async (path: string) =>
	existsSync(path) ? (await readFile(path)).toString("latin1") : "";

/** The page run over the app's database, with the app's fake. */
function parts() {
	const db = app.h.db;
	const clock = () => app.h.clock.now;
	const secrets = new SecretStore(db, dataKey, clock);
	const facts = createFacts({ db, keys: createFactKeys(secrets), clock });
	const pages = createPages({
		db,
		keys: createPageKeys(secrets),
		facts,
		clock,
	});
	const store = createNotesStore(db, { clock });
	const section = createSection({
		db,
		notes: { store, events: createNotesEvents() },
		pages,
	});
	const curator = createCurator({
		db,
		clock,
		batches: createBatches({
			apiKey: () => TEST_KEY,
			baseURL: `${app.h.fake.url}/v1`,
		}),
		keyed: () => true,
		ready: () => true,
		settings: () => MemoryPageSettings.parse({ on: true }),
		usage: createUsage(db, clock),
		section,
		pages,
		facts,
		store,
		editor: createDocEditor({ store, live: () => undefined }),
		allowed: (project) => mayWrite(db, project),
		allowedFrom: (project, device) => mayWriteFrom(db, project, device),
		serverZone: "UTC",
	});
	return { db, clock, facts, pages, store, section, curator };
}

/** Pages as two runs and the owner leave them: every marker in place, and a batch out. */
async function write() {
	const computer = await app.computer("laptop");
	for (const name of ["marked", "keeps"]) {
		const folder = computer.folder(name);
		await folder.answer("yes");
		await folder.send(`s-${name}`, [message("u1", "hello")]);
	}
	const list = await app.get<MemoryProjectSummary[]>("memory.projects.list");
	const project = list.find((p) => p.name === "marked")?.id as string;
	const kept = list.find((p) => p.name === "keeps")?.id as string;
	const { db, clock, facts, pages, store, section, curator } = parts();
	writePageSettings(db, MemoryPageSettings.parse({ on: true }), clock());
	const fact = (of: string, text: string) => {
		const made = facts.add({
			project: of,
			kind: "decision",
			text,
			level: "owner",
			origin: "app",
			source: { type: "none" },
			happenedAt: clock(),
		}).fact;
		if (!made) throw new Error("not taken");
		return made;
	};

	const one = fact(project, `It uses ${M.fact}.`);
	const other = fact(kept, KEPT);
	app.h.fake.script(
		[
			{
				content: [
					{
						type: "text",
						text: JSON.stringify({
							paragraphs: [
								{
									page: null,
									newPage: M.title,
									replaces: null,
									text: M.older,
									sources: [1],
									links: [],
								},
								{
									page: 0,
									newPage: null,
									replaces: null,
									text: "Something of its own page.",
									sources: [1],
									links: [],
								},
							],
							drop: [],
							titles: [],
						}),
					},
				],
			},
		],
		{ match: M.fact },
	);
	app.h.fake.script([{ content: [{ type: "text", text: "{}" }] }], {
		match: KEPT,
	});
	expect(await curator.runNow()).toBe("started");
	app.h.clock.now += 5 * 60_000;
	await curator.tick();

	const written = pages.paragraphs({ project });
	const onTopic = written.find((p) => p.text === M.older);
	if (!onTopic) throw new Error("no paragraph on the topic page");
	const topic = pages.page(onTopic.page);
	if (!topic) throw new Error("no topic page");
	// a second wording, with the first kept as its older version
	pages.apply(
		[
			{
				type: "rewrite",
				paragraph: onTopic.id,
				version: onTopic.version,
				text: M.paragraph,
				links: [],
				facts: [one.id],
				level: "owner",
			},
		],
		"x",
	);
	// the other project writes on the topic page too, so that the page stays
	section.apply(
		[
			{
				type: "add",
				page: topic.id,
				project: kept,
				text: "Also on this page.",
				links: [],
				facts: [other.id],
				level: "owner",
			},
		],
		"x",
	);
	// the owner takes a paragraph over, and a version of that is kept
	appendBlocks(store, topic.noteId, [
		{ type: "p", from: onTopic.id, children: [{ text: M.taken }] },
	]);
	createNoteVersions({ db, clock }).save({
		noteId: topic.noteId,
		at: clock(),
		device: "",
		reason: "edit",
		name: "mine",
		json: canonicalContent([
			{ type: "p", from: onTopic.id, children: [{ text: M.taken }] },
		]),
	});
	// and a batch with a fact of the project is out
	app.h.fake.batches.behave("stays");
	fact(project, `And ${M.fact} again.`);
	expect(await curator.runNow()).toBe("started");
	return { project, kept, topic };
}

/** What the fake still holds. */
const batchesLeft = () =>
	app.h.fake.batches.list().filter((batch) => !batch.deleted);

/**
 * A start looks at every note, and stopping writes what the copies still wait for: after two restarts the copies show
 * what the database holds.
 */
async function restart() {
	for (let i = 0; i < 2; i += 1) {
		await stop();
		app = await boot();
	}
}

test("forgetting a project leaves nothing neod wrote for it, and an older backup does not bring it back", async () => {
	const { project, kept, topic } = await write();
	await restart();
	expect(await found()).toEqual(
		expect.arrayContaining([
			"title in the database file",
			"title in the copies of the notes",
			"taken in the kept versions",
			"taken in the copies of the notes",
		]),
	);
	expect(parts().pages.paragraphs({ project })).toHaveLength(2);
	const key = () =>
		app.h.db
			.select()
			.from(sealedSecret)
			.where(eq(sealedSecret.name, memoryPageKeyName(project)))
			.get();
	expect(key()).toBeDefined();

	// a backup of neod's database as it is now
	const backup = app.h.db.$client.serialize();

	/** `copies`: whether the copy writer has had its turn. */
	const check = async (copies: boolean) => {
		const { pages, store } = parts();
		expect(pages.paragraphs({ project })).toEqual([]);
		expect(pages.paragraphs({ project: kept }).length).toBeGreaterThan(0);
		expect(key()).toBeUndefined();
		expect(store.get(topic.noteId)?.title).toBe("Untitled topic");
		expect(
			(await found()).filter((hit) => copies || !/cop(ies|y)/.test(hit)),
		).toEqual([]);
	};

	await app.confirm();
	await app.run("memory.projects.forget", { project, takenToo: true });
	await check(false);
	await restart();
	await check(true);

	// the backup is put back: the noted deletion holds
	await stop();
	await rm(`${dbPath}-wal`, { force: true });
	await rm(`${dbPath}-shm`, { force: true });
	await writeFile(dbPath, backup);
	app = await boot();
	await expect.poll(() => parts().pages.paragraphs({ project })).toEqual([]);
	await restart();
	await check(true);
}, 120_000);

test("a batch that is out when its project goes is cancelled and deleted", async () => {
	const { project } = await write();
	expect(batchesLeft()).toHaveLength(1);
	expect(JSON.stringify(batchesLeft())).toContain(M.fact);
	await app.confirm();
	await app.run("memory.projects.forget", { project, takenToo: true });
	const { curator } = parts();
	await expect
		.poll(async () => {
			await curator.tick();
			return batchesLeft();
		})
		.toEqual([]);
}, 60_000);
