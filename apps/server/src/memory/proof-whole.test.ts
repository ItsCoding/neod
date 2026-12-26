import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import {
	fencedMemory,
	type MemoryAppSearchReply,
	type MemoryConversationNotes,
	type MemoryDeleteSize,
	type MemoryImportStatus,
	MemoryPageSettings,
	type MemoryProjectDetail,
	type MemoryProjectSummary,
	type MemoryStorage,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { TEST_KEY } from "../../test/assistant-app.js";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { createStore } from "../assistant/store.js";
import { createUsage } from "../assistant/usage.js";
import {
	memoryAnswer,
	memoryFact,
	memoryImported,
	memoryImportedDraw,
	memoryImportedFact,
	memoryLift,
	memoryNoteCounter,
	memoryNoteNumber,
	memoryNoteReplaced,
	memoryPage,
	memoryParagraph,
	memoryParagraphOff,
	memoryProject,
	memoryRunningNote,
	memoryRunningSummary,
	memorySame,
	memorySession,
	noteVersion,
} from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { buildZip } from "../files/zip-test-support.js";
import { createNotesEvents } from "../notes/events.js";
import { createNotesStore } from "../notes/store.js";
import { canonicalContent, createNoteVersions } from "../notes/versions.js";
import { SecretStore } from "../secrets/store.js";
import { createAgentFiles } from "./agent-files/store.js";
import { createPending } from "./draw/pending.js";
import { createFacts } from "./facts/store.js";
import { chatgptChat, json } from "./import/test-support.js";
import { engine, engineBuilt } from "./index/engine.js";
import { installed } from "./installation.js";
import { createFactKeys, createPageKeys } from "./keys.js";
import { memoryDirs } from "./location.js";
import { createBatches } from "./pages/batches.js";
import { createCurator } from "./pages/curator.js";
import { mayWrite, mayWriteFrom } from "./pages/input.js";
import { createSection } from "./pages/section.js";
import { writePageSettings } from "./pages/settings.js";
import { createPages } from "./pages/store.js";
import { createDocEditor, syncPage } from "./pages/sync.js";
import { appendBlocks } from "./pages/test-notes.js";
import { bytesBelow, filesBelow } from "./test-support.js";

// THE PROOF over all of Memory: one project with something of every kind from one computer (conversations, running notes and a
// summary, what claude-mem and ChatGPT brought, facts and what waits, pages and a paragraph the owner took over, reported work,
// a file for Agent files, a copy in a chat, a batch at Anthropic), beside a project that stays. Then each way of deleting:
// what the question before it counts, what is left in the database, the search index, the note documents, the kept versions,
// the copies of the notes and the folders, what a batch still holds, and whether an older backup brings anything back.

/** One marker per kind. Each is long and plain, so it would be found even in pieces of it. */
const M = {
	message: "MARKERmessage7qzheron",
	output: "MARKERoutput7qzcurlew",
	title: "MARKERtitle7qzavocet",
	noteText: "MARKERrntext7qzlinnet",
	asked: "MARKERrnasked7qztwite",
	claudeMem: "MARKERcmtext7qzbittern",
	drawn: "MARKERdrawn7qzsnipe",
	/** What neod wrote on a page from that fact. */
	fromImport: "MARKERfromimport7qzpuffin",
	claudeMemAsked: "MARKERcmasked7qzdotterel",
	chat: "MARKERimported7qzrail",
	chatTitle: "MARKERchatname7qzteal",
	fact: "MARKERfact7qzsanderling",
	waiting: "MARKERwaiting7qzruff",
	tool: "MARKERtool7qzgodwit",
	paragraph: "MARKERparagraph7qzlapwing",
	topic: "MARKERtopic7qzgoldfinch",
	/** A title neod gave a page that nothing but what goes is on. */
	loneTopic: "MARKERlonetopic7qzpipit",
	/** A title neod gave a page that the owner also wrote on: the page stays, the title does not. */
	ownedTopic: "MARKERownedtopic7qzserin",
	taken: "MARKERtaken7qznuthatch",
	/** The owner's own lines: on the project's page, and on a topic page. */
	ownLine: "MARKERownline7qzbunting",
	tankLine: "MARKERtankline7qzpochard",
	subject: "MARKERsubject7qzibis",
	timelineNote: "MARKERnote7qzdipper",
	shared: "MARKERshared7qzsmew",
	/** A sentence the developer typed, kept with a decision. */
	wish: "MARKERwish7qzplover",
};
type Marker = keyof typeof M;
const ALL = Object.keys(M) as Marker[];
const KEPT = "MARKERkeeps7qzwren";

const WISH = `Never a ${M.wish} in this pump.`;

/** Days before the tests' now: older than the three months the deletion by age asks for, younger than the keep time. */
const OLD = 200;
const DAY = 86_400_000;

let dir: string;
let dbPath: string;
let logs: string[];
let app: MemoryApp;
let dataKey: Buffer;

const homeFiles = () => {
	mkdirSync(join(dir, "files", "home", "user"), { recursive: true });
	return new FilesService({
		user: "user",
		maxUploadBytes: 8 * 1024 * 1024,
		executor: createLocalExecutor({
			root: join(dir, "files"),
			home: "/home/user",
			user: "user",
		}),
	});
};

const boot = () =>
	startMemoryApp(join(dir, "memory"), {
		dbPath,
		logs,
		features: ["home", "memory", "gateway", "notes"],
		appDeps: {
			dataKey,
			files: homeFiles(),
			memory: {
				dir: join(dir, "memory"),
				...(engineBuilt ? { store: engine } : {}),
			},
			notes: { dir: join(dir, "notes") },
		},
	});

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-whole-"));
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

/** A start looks at every note, and stopping writes what the copies wait for: after two the copies show the database. */
async function restart() {
	for (let i = 0; i < 2; i += 1) {
		await stop();
		app = await boot();
	}
}

const unpacked = (bytes: Buffer) =>
	bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
const read = async (path: string) =>
	existsSync(path) ? (await readFile(path)).toString("latin1") : "";
const textBelow = async (root: string) =>
	(
		await Promise.all(
			(
				await filesBelow(root)
			).map(async (name) =>
				unpacked(await readFile(join(root, name))).toString("latin1"),
			),
		)
	).join("\n");

function tables(): string {
	const client = app.h.db.$client;
	const names = client
		.prepare("select name from sqlite_master where type = 'table'")
		.pluck()
		.all() as string[];
	return names
		.map((name) =>
			JSON.stringify(client.prepare(`select * from "${name}"`).all(), (_, v) =>
				v?.type === "Buffer" ? Buffer.from(v.data).toString("latin1") : v,
			),
		)
		.join("\n");
}

/** Everywhere something could be left, by place. `copies` false: before the copy writer has had its turn. */
async function places(): Promise<Record<string, string>> {
	const notes = join(dir, "notes");
	const folders = memoryDirs(join(dir, "memory"));
	return {
		"the tables": tables(),
		"the database file": await read(dbPath),
		"the write-ahead log": await read(`${dbPath}-wal`),
		"the kept versions": app.h.db
			.select()
			.from(noteVersion)
			.all()
			.map((row) => gunzipSync(row.content).toString("latin1"))
			.join("\n"),
		"the copies of the notes": await textBelow(notes),
		"the names of the copies": (await filesBelow(notes)).join("\n"),
		"the search index": (await bytesBelow(folders.index)).toString("latin1"),
		"the Memory folders": (
			await Promise.all(
				Object.entries(folders)
					.filter(([kind]) => kind !== "index")
					.map(async ([, path]) => (await bytesBelow(path)).toString("latin1")),
			)
		).join("\n"),
		"the home folder": await textBelow(join(dir, "files")),
		// what is sealed cannot be searched for: the export is all that neod can still read of it
		"the export": await exported(),
		"the logs": logs.join("\n"),
	};
}

/** The kinds still readable anywhere, and where, for the message of a failure. */
async function left(): Promise<Partial<Record<Marker, string[]>>> {
	const found: Partial<Record<Marker, string[]>> = {};
	for (const [place, content] of Object.entries(await places())) {
		const lower = content.toLowerCase();
		for (const what of ALL)
			if (lower.includes(M[what].toLowerCase()))
				found[what] = [...(found[what] ?? []), place];
	}
	return found;
}
const kindsLeft = async () => Object.keys(await left()).sort();

/** What the owner said of answers of another connection, where that answer is not there any more. */
function looseLifts() {
	const answers = new Set(
		app.h.db
			.select()
			.from(memoryAnswer)
			.all()
			.map((a) => `${a.deviceId} ${a.localId}`),
	);
	return app.h.db
		.select()
		.from(memoryLift)
		.all()
		.filter((l) => !answers.has(`${l.deviceId} ${l.localId}`));
}

/** What is noted of facts drawn from imported notes (0158), where the note or the fact is not there any more. */
function looseDrawn() {
	const notes = new Set(
		app.h.db
			.select()
			.from(memoryImported)
			.all()
			.map((n) => n.id),
	);
	const facts = new Set(
		app.h.db
			.select()
			.from(memoryFact)
			.all()
			.map((f) => f.id),
	);
	return [
		...app.h.db
			.select()
			.from(memoryImportedDraw)
			.all()
			.filter((d) => !notes.has(d.importedId)),
		...app.h.db
			.select()
			.from(memoryImportedFact)
			.all()
			.filter((l) => !notes.has(l.importedId) || !facts.has(l.factId)),
	];
}

/** What neod noted of paragraphs the owner took off: ids of facts, and no words. */
const takenOff = () => app.h.db.select().from(memoryParagraphOff).all();

const indexed = () =>
	expect
		.poll(
			async () => {
				const { index } = await app.get<MemoryStorage>("memory.storage.get");
				return (
					index.paused === null && index.rowsLeft + index.meaningLeft === 0
				);
			},
			{ timeout: 30_000 },
		)
		.toBe(true);

/** The page run over the app's database, with the app's fake. */
/** The developer's words as the notes of the marked conversation hold them. */
async function noteWords(): Promise<string> {
	const session = app.h.db
		.select()
		.from(memorySession)
		.all()
		.find((s) => s.externalId === "ext-1");
	const found = await app.get<MemoryConversationNotes>(
		"memory.runningNotes.conversation",
		{ session: session?.id },
	);
	return found.notes.map((note) => note.quote ?? "").join("\n");
}

/** The short numbers of a project, and its counter. */
function numbered(project: string) {
	const db = app.h.db;
	return {
		numbers: db
			.select()
			.from(memoryNoteNumber)
			.where(eq(memoryNoteNumber.projectId, project))
			.all(),
		counter: db
			.select()
			.from(memoryNoteCounter)
			.where(eq(memoryNoteCounter.projectId, project))
			.all(),
	};
}

/** Numbers of notes and summaries that are gone, and counters of projects that are gone. */
function strayNumbers() {
	const db = app.h.db;
	const items = new Set(
		[
			...db.select().from(memoryRunningNote).all(),
			...db.select().from(memoryRunningSummary).all(),
		].map((row) => row.id),
	);
	const projects = new Set(
		db
			.select()
			.from(memoryProject)
			.all()
			.map((row) => row.id),
	);
	return [
		...db
			.select()
			.from(memoryNoteNumber)
			.all()
			.filter((row) => !items.has(row.itemId)),
		...db
			.select()
			.from(memoryNoteCounter)
			.all()
			.filter((row) => !projects.has(row.projectId)),
	];
}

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
	return { db, clock, secrets, facts, pages, store, section, curator };
}

/** One project of the laptop with everything, and one of the tower that stays. */
async function seed() {
	const laptop = await app.computer("laptop");
	const tower = await app.computer("tower");
	const folder = laptop.folder("marked");
	await folder.answer("yes");
	await folder.send(
		"ext-1",
		[
			message("u1", M.message, OLD),
			{
				...message("u2", "make release", OLD),
				kind: "command" as const,
				output: M.output,
			},
			{ ...message("u3", WISH, OLD), typed: true },
		],
		M.title,
	);
	const other = tower.folder("keeps");
	await other.answer("yes");
	await other.send("ext-2", [message("k1", `a row, ${KEPT}`)], "stays");
	const list = await app.get<MemoryProjectSummary[]>("memory.projects.list");
	const project = list.find((p) => p.name === "marked")?.id as string;
	const kept = list.find((p) => p.name === "keeps")?.id as string;

	const yesAt = async () =>
		((await folder.hello()).json() as { projects: { yesAt?: number }[] })
			.projects[0]?.yesAt;

	// running notes
	await app.confirm();
	await app.run("memory.runningNotes.set", { who: "computer" });
	const found = randomUUID();
	const noted = await app.post(
		"notes",
		{
			v: 1,
			localId: folder.localId,
			session: "ext-1",
			yesAt: await yesAt(),
			notes: [
				{
					id: found,
					at: AT - OLD * DAY,
					kind: "found",
					title: "A note",
					text: M.noteText,
					files: ["src/pump.ts"],
					first: "u1",
				},
				// one note in the place of another: the pair is a row of its own
				{
					id: randomUUID(),
					at: AT - OLD * DAY,
					kind: "change",
					title: "A later note",
					text: M.noteText,
					replaces: [found],
				},
				{
					id: randomUUID(),
					at: AT - OLD * DAY,
					kind: "decision",
					title: "The pump",
					text: "Decided for the pump.",
					quote: WISH,
					quoteRow: "u3",
				},
			],
			summary: {
				id: randomUUID(),
				at: AT - OLD * DAY,
				asked: M.asked,
				done: "done",
				learned: "",
				next: "",
			},
		},
		laptop.token,
	);
	expect(noted.json()).toMatchObject({ stored: 4, known: 0, refused: 0 });
	expect(app.h.db.select().from(memoryNoteReplaced).all()).toHaveLength(1);
	// the quote is kept, and the notes have their short numbers
	expect(await noteWords()).toContain(M.wish);
	expect(numbered(project).numbers.length).toBeGreaterThan(0);

	// what claude-mem brought: with a conversation here and without one
	const bring = (body: unknown) => app.post("import", body, laptop.token);
	await bring({
		v: 1,
		found: {
			total: 2,
			folders: [{ localId: folder.localId, notes: 2 }],
			unfiled: 0,
		},
	});
	await app.confirm();
	await app.run("memory.imports.claudeMem.start", {
		device: laptop.device,
		names: [],
	});
	const brought = await bring({
		v: 1,
		localId: folder.localId,
		yesAt: await yesAt(),
		progress: { done: 2, total: 2, leftKind: 0, leftEmpty: 0 },
		notes: [
			{
				hash: "h1",
				session: "gone-long-ago",
				at: AT - OLD * DAY,
				kind: "found",
				title: "An imported note",
				text: M.claudeMem,
				files: [],
			},
		],
		summaries: [
			{
				of: "mem-1",
				created: AT - OLD * DAY,
				session: "ext-1",
				at: AT - OLD * DAY,
				asked: M.claudeMemAsked,
				done: "done",
				learned: "",
				next: "",
			},
		],
	});
	expect(brought.json()).toMatchObject({ stored: 2 });

	// a web chat of ChatGPT, into the same project
	const status = () => app.get<MemoryImportStatus>("memory.imports.status");
	const uploaded = await app.h.app.inject({
		method: "PUT",
		url: "/api/memory/import",
		headers: { ...app.session.headers(), "content-type": "application/zip" },
		payload: buildZip([
			{
				name: "conversations.json",
				data: json([
					chatgptChat("c1", [{ id: "a", text: M.chat }], {
						title: M.chatTitle,
					}),
				]),
			},
		]),
	});
	expect(uploaded.statusCode, uploaded.body).toBe(200);
	await expect.poll(async () => (await status()).state).toBe("ready");
	await app.run("memory.imports.start", {
		id: (await status()).id,
		project,
	});
	await expect.poll(async () => (await status()).state).toBe("done");

	// facts of the conversation, what waits to be drawn, and a copy in a chat of the Assistant
	const { db, clock, secrets, facts, pages, store, section, curator } = parts();
	const [session] = db
		.select()
		.from(memorySession)
		.all()
		.filter((s) => s.projectId === project && s.externalId === "ext-1");
	const source = {
		type: "session" as const,
		session: session?.id as string,
		number: 1,
		device: laptop.device,
		stored: true,
	};
	const fact = (text: string, of = project, from = source) => {
		const made = facts.add({
			project: of,
			kind: "decision",
			level: "seen",
			origin: "session",
			source: from,
			text,
			happenedAt: AT - OLD * DAY,
		}).fact;
		if (!made) throw new Error("not taken");
		return made;
	};
	const one = fact(`The pump uses ${M.fact}.`);
	// a fact drawn from an imported note, linked to it as "Draw facts" links it (0158)
	const [imported] = db
		.select()
		.from(memoryImported)
		.where(eq(memoryImported.projectId, project))
		.all()
		.filter((row) => row.type === "note");
	const drawn = facts.add({
		project,
		kind: "lesson",
		level: "guess",
		origin: "import",
		source: { type: "none", device: laptop.device },
		text: `Learned there: ${M.drawn}.`,
		happenedAt: AT - OLD * DAY,
	}).fact;
	if (!imported || !drawn) throw new Error("nothing to draw from");
	db.insert(memoryImportedDraw)
		.values({ importedId: imported.id, drawnAt: clock() })
		.run();
	db.insert(memoryImportedFact)
		.values({ factId: drawn.id, importedId: imported.id })
		.run();
	const [keptSession] = db
		.select()
		.from(memorySession)
		.all()
		.filter((s) => s.projectId === kept);
	const stays = fact(`The other one is ${KEPT}.`, kept, {
		...source,
		session: keptSession?.id as string,
		device: tower.device,
	});
	await createPending({
		db,
		keys: createFactKeys(secrets),
		dir: memoryDirs(join(dir, "memory")).pending,
		// they came in as long ago as the rest
		clock: () => clock() - OLD * DAY,
	}).append(
		{ project, device: laptop.device, external: "waits", interactive: true },
		[message("w1", M.waiting, OLD)],
	);
	const chats = createStore(db);
	const chat = chats.createChat({
		model: "claude-sonnet-5-5",
		level: "normal",
	});
	chats.appendMany(chat.id, null, [
		{
			role: "assistant",
			status: "complete",
			content: [
				{
					type: "tool-memory_search",
					toolCallId: "c1",
					toolName: "memory_search",
					state: "output-available",
					input: { query: "pump" },
					output: { text: fencedMemory("t4g", [project], [M.tool]) },
				},
			],
		},
	]);

	// reported work, a note of the owner on the timeline, a shared file
	const reported = await app.post(
		"activity",
		{
			v: 1,
			localId: folder.localId,
			session: "ext-1",
			yesAt: await yesAt(),
			events: [
				{
					type: "usage",
					key: "t1:main:0",
					at: AT - OLD * DAY,
					model: "claude-opus-5-6",
					agent: false,
					input: 1,
					output: 2,
					cacheRead: 3,
					cacheWrite: 4,
				},
				{
					type: "commit",
					at: AT - OLD * DAY,
					sha: "c".repeat(40),
					author: "0123456789abcdef",
					nth: 0,
					branch: "main",
					added: 1,
					removed: 0,
					files: 1,
					subject: M.subject,
					byClaude: false,
				},
			],
		},
		laptop.token,
	);
	expect(reported.json().stored).toBe(2);
	await app.run("memory.timeline.noteAdd", {
		project,
		at: AT,
		text: M.timelineNote,
	});
	await createAgentFiles({ db, files: homeFiles(), clock }).write(
		"pump.md",
		M.shared,
		{ by: "computer", device: laptop.device, project },
		false,
	);

	// pages: a paragraph on the project's page and on a topic page, one the owner took over, and a batch that is out
	writePageSettings(db, MemoryPageSettings.parse({ on: true }), clock());
	const answer = (paragraphs: object[]) => [
		{
			content: [
				{
					type: "text" as const,
					text: JSON.stringify({ paragraphs, drop: [], titles: [] }),
				},
			],
		},
	];
	const paragraph = (
		page: number | null,
		newPage: string | null,
		text: string,
	) => ({
		page,
		newPage,
		replaces: null,
		text,
		sources: [1],
		links: [],
	});
	app.h.fake.script(
		answer([
			paragraph(null, M.topic, "About the pump on a topic page."),
			paragraph(0, null, M.paragraph),
			paragraph(0, null, "The owner takes this one off."),
			paragraph(null, M.loneTopic, "About the valve on a page of its own."),
			paragraph(null, M.ownedTopic, "About the tank on a page of its own."),
		]),
		{ match: M.fact },
	);
	app.h.fake.script([{ content: [{ type: "text", text: "{}" }] }], {
		match: "The other one is",
	});
	expect(await curator.runNow()).toBe("started");
	app.h.clock.now += 5 * 60_000;
	await curator.tick();
	// the owner takes a paragraph off the project's page: neod notes the facts behind it, by id
	const off = pages
		.paragraphs({ project })
		.find((p) => p.text.startsWith("The owner takes"));
	if (!off) throw new Error("no paragraph to take off");
	pages.takeOff(off.id);
	const onTopic = pages
		.paragraphs({ project })
		.find((p) => p.text.startsWith("About the pump"));
	const topic = onTopic && pages.page(onTopic.page);
	if (!onTopic || !topic) throw new Error("no topic page");
	// the other project writes there too
	section.apply(
		[
			{
				type: "add",
				page: topic.id,
				project: kept,
				text: `Also on this page: ${KEPT}.`,
				links: [],
				facts: [stays.id],
				level: "seen",
			},
		],
		"x",
	);
	const taken = [
		{ type: "p", from: onTopic.id, children: [{ text: M.taken }] },
	];
	appendBlocks(store, topic.noteId, taken);
	createNoteVersions({ db, clock }).save({
		noteId: topic.noteId,
		at: clock(),
		device: "",
		reason: "edit",
		name: "mine",
		json: canonicalContent(taken),
	});
	const owned = pages
		.paragraphs({ project })
		.find((p) => p.text.startsWith("About the tank"));
	const tank = owned && pages.page(owned.page);
	if (!tank) throw new Error("no page for the owner's own line");
	appendBlocks(store, tank.noteId, [
		{ type: "p", children: [{ text: M.tankLine }] },
	]);
	const onOwn = pages
		.paragraphs({ project })
		.find((p) => p.text === M.paragraph);
	const own = onOwn && pages.page(onOwn.page);
	if (own?.project !== project) throw new Error("no page of the project");
	appendBlocks(store, own.noteId, [
		{ type: "p", children: [{ text: M.ownLine }] },
	]);
	// and a paragraph that rests on the fact drawn from the imported note alone. On the tank's page: nothing was taken
	// off there (a fact taken off a page is not written on it again, and the runs cite the facts in no fixed order)
	section.apply(
		[
			{
				type: "add",
				page: tank.id,
				project,
				text: M.fromImport,
				links: [],
				facts: [drawn.id],
				level: "guess",
			},
		],
		"x",
	);
	// put into the note here, not whenever the server next looks at the page
	syncPage(
		{
			pages,
			store,
			editor: createDocEditor({ store, live: () => undefined }),
		},
		tank.id,
	);
	app.h.fake.batches.behave("stays");
	fact(`And ${M.fact} again, after ${one.id}.`);
	expect(await curator.runNow()).toBe("started");

	// the laptop was connected again: the owner named both the same, and counted the new one's answer for one folder
	const again = await app.computer("laptop again");
	const answered = db
		.select()
		.from(memoryAnswer)
		.where(
			and(
				eq(memoryAnswer.deviceId, laptop.device),
				eq(memoryAnswer.projectId, project),
			),
		)
		.get();
	if (!answered) throw new Error("the laptop has no folder there");
	installed(db, laptop.device, "an installation");
	installed(db, again.device, "an installation");
	db.insert(memorySame)
		.values({ deviceId: again.device, asId: laptop.device })
		.run();
	db.insert(memoryLift)
		.values({
			deviceId: laptop.device,
			localId: answered.localId,
			byDevice: again.device,
			level: 1,
			revision: answered.revision,
		})
		.run();

	await indexed();
	return { project, kept, laptop, tower };
}

const batchesLeft = () =>
	app.h.fake.batches.list().filter((batch) => !batch.deleted);

/** The batch ends and neod's look after it takes it away at Anthropic. */
async function batchesGo() {
	app.h.fake.batches.behave("ends");
	const { curator } = parts();
	await expect
		.poll(
			async () => {
				app.h.clock.now += 60_000;
				await curator.tick();
				return batchesLeft().length;
			},
			{ timeout: 20_000 },
		)
		.toBe(0);
}

async function exported(): Promise<string> {
	await app.confirm();
	const { url } = await app.run<{ url: string }>("memory.storage.export");
	const sent = await app.h.app.inject({
		method: "GET",
		url,
		headers: app.session.headers(),
	});
	expect(sent.statusCode, sent.body.slice(0, 200)).toBe(200);
	const file = join(dir, "export.zip");
	const out = join(dir, "export");
	await rm(out, { recursive: true, force: true });
	await writeFile(file, sent.rawPayload);
	await mkdir(out, { recursive: true });
	await promisify(execFile)("/usr/bin/unzip", ["-q", "-o", file, "-d", out]);
	return textBelow(out);
}

/** The two boxes of a dialog that takes a whole project or everything, as they start. */
const AS_OFFERED = { keepMine: true, takenToo: false };
/** Both changed: nothing of the owner's about the project is to stay. */
const ALL_OF_IT = { keepMine: false, takenToo: true };

interface Way {
	/** What the owner deletes. */
	delete(ids: { project: string; laptop: string }): {
		by: string;
		[key: string]: unknown;
	};
	/** "Forget project" instead, with these boxes. */
	forget?: { keepMine: boolean; takenToo: boolean };
	/** What is left of the markers: what this way does not delete. */
	stays: Marker[];
}

const WAYS: Record<string, Way> = {
	// lines the owner typed on a topic page stay in every way: that page is about more than one project
	"forgetting the project, the boxes as offered": {
		delete: ({ project }) => ({ by: "project", project }),
		forget: AS_OFFERED,
		stays: ["ownLine", "taken", "tankLine"],
	},
	"forgetting the project, all of it": {
		delete: ({ project }) => ({ by: "project", project }),
		forget: ALL_OF_IT,
		stays: ["tankLine"],
	},
	"deleting the project's data, the boxes as offered": {
		delete: ({ project }) => ({ by: "project", project, ...AS_OFFERED }),
		stays: ["ownLine", "taken", "tankLine"],
	},
	"deleting everything": {
		delete: () => ({ by: "everything", ...ALL_OF_IT }),
		stays: ["tankLine"],
	},
	"deleting by computer": {
		delete: ({ laptop }) => ({ by: "device", device: laptop }),
		// the web chat is of no computer; the owner's own words stay
		stays: [
			"chat",
			"chatTitle",
			"ownLine",
			"taken",
			"tankLine",
			"timelineNote",
			"topic",
		],
	},
	"deleting by age": {
		delete: () => ({ by: "age", months: 3 }),
		// reported work and shared files are not deleted by age; the owner's own words stay
		stays: [
			"ownLine",
			"shared",
			"subject",
			"taken",
			"tankLine",
			"timelineNote",
			"topic",
		],
	},
};

/** What there is of each thing the dialogs give a number for. */
function counted() {
	const db = app.h.db;
	const sessions = db.select().from(memorySession).all();
	const imported = db.select().from(memoryImported).all();
	return {
		sessions: sessions.filter((s) => s.rows > 0).length,
		bytes: sessions.reduce((sum, s) => sum + s.bytes, 0),
		facts: db.select().from(memoryFact).all().length,
		notes:
			db.select().from(memoryRunningNote).all().length +
			imported.filter((row) => row.type === "note").length,
		summaries:
			db.select().from(memoryRunningSummary).all().length +
			imported.filter((row) => row.type === "summary").length,
		paragraphs: db.select().from(memoryParagraph).all().length,
	};
}

/** The pages a project's deletion reaches: its own, and those with a paragraph of it. */
function pagesOf(project?: string): string[] {
	const db = app.h.db;
	const paragraphs = db
		.select()
		.from(memoryParagraph)
		.all()
		.filter((p) => project === undefined || p.projectId === project);
	const own = db
		.select()
		.from(memoryPage)
		.all()
		.filter((p) => p.kind === "project")
		.filter((p) => project === undefined || p.projectId === project);
	return [
		...new Set([...paragraphs.map((p) => p.pageId), ...own.map((p) => p.id)]),
	];
}

test.each(Object.keys(WAYS))(
	"%s leaves nothing of what goes, anywhere, and an older backup does not bring it back",
	async (name) => {
		const way = WAYS[name] as Way;
		const { project, kept, laptop } = await seed();
		// (no restart yet: the fake that holds the batch goes with its app)
		// all of it is there (what waits to be drawn is sealed, and no part of an export), and the export holds every
		// kind of Memory
		expect(await kindsLeft()).toEqual(
			ALL.filter((kind) => kind !== "waiting").sort(),
		);
		const waiting = memoryDirs(join(dir, "memory")).pending;
		expect(await filesBelow(waiting)).toHaveLength(1);
		expect(JSON.stringify(batchesLeft())).toContain(M.fact);
		expect(takenOff().map((r) => r.projectId)).toContain(project);
		expect(app.h.db.select().from(memoryLift).all()).toHaveLength(1);
		expect(app.h.db.select().from(memoryImportedFact).all()).toHaveLength(1);
		expect(looseDrawn()).toEqual([]);
		const zip = await exported();
		for (const what of [
			"message",
			"output",
			"title",
			"noteText",
			"asked",
			"claudeMem",
			"drawn",
			"claudeMemAsked",
			"chat",
			"chatTitle",
			"fact",
			"paragraph",
			"subject",
			"timelineNote",
			"wish",
		] as const)
			expect(zip, what).toContain(M[what]);

		// a backup of neod as it is now: the database, and the folder of the conversations
		const backup = app.h.db.$client.serialize();
		const files = join(dir, "snapshot");
		await cp(join(dir, "memory"), files, { recursive: true });

		const what = way.delete({ project, laptop: laptop.device });
		const size = await app.get<MemoryDeleteSize>(
			"memory.storage.deleteSize",
			what,
		);
		// the question counts all that has a number: conversations, facts, notes and summaries, and pages
		expect(size.sessions).toBeGreaterThan(0);
		expect(size.facts).toBeGreaterThan(0);
		expect(size.notes).toBeGreaterThan(0);
		expect(size.summaries).toBeGreaterThan(0);
		// a project's dialog takes its conversations and bytes from the project's computers
		if (what.by === "project") {
			const { computers } = await app.get<MemoryProjectDetail>(
				"memory.projects.get",
				{ project },
			);
			expect({
				sessions: computers.reduce((n, c) => n + c.sessions, 0),
				bytes: computers.reduce((n, c) => n + c.bytes, 0),
			}).toEqual({ sessions: size.sessions, bytes: size.bytes });
		}
		const whole = what.by === "project" || what.by === "everything";
		const before = counted();
		const pagesGoing = pagesOf(what.by === "everything" ? undefined : project);
		await app.confirm();
		if (way.forget) {
			await app.run("memory.projects.forget", { project, ...way.forget });
		} else {
			expect(await app.run("memory.storage.delete", what)).toEqual(size);
		}
		// what the question said is what went
		const after = counted();
		expect({
			sessions: before.sessions - after.sessions,
			bytes: before.bytes - after.bytes,
			facts: before.facts - after.facts,
			notes: before.notes - after.notes,
			summaries: before.summaries - after.summaries,
		}).toEqual({
			sessions: size.sessions,
			bytes: size.bytes,
			facts: size.facts,
			notes: size.notes,
			summaries: size.summaries,
		});
		if (whole) {
			expect({
				paragraphs: before.paragraphs - after.paragraphs,
				pages: pagesGoing.length,
				// one page of the project with the owner's line, and one paragraph they took over
				mine: 1,
				taken: 1,
			}).toEqual({
				paragraphs: size.paragraphs,
				pages: size.pages,
				mine: size.mine,
				taken: size.taken,
			});
			expect(
				pagesOf(what.by === "everything" ? undefined : project).filter((page) =>
					pagesGoing.includes(page),
				),
			).toEqual([]);
		}
		await batchesGo();
		await restart();

		const check = async () => {
			expect(await left(), name).toEqual(
				Object.fromEntries(way.stays.map((s) => [s, expect.any(Array)])),
			);
			expect(batchesLeft()).toEqual([]);
			expect(await filesBelow(waiting)).toEqual([]);
			// every note of the marked project went, and its numbers and what replaced what with it
			expect(numbered(project).numbers).toEqual([]);
			expect(app.h.db.select().from(memoryNoteReplaced).all()).toEqual([]);
			expect(strayNumbers()).toEqual([]);
			const facts = new Set(
				app.h.db
					.select()
					.from(memoryFact)
					.all()
					.map((f) => f.id),
			);
			expect(takenOff().filter((r) => !facts.has(r.factId))).toEqual([]);
			if (whole)
				expect(takenOff().filter((r) => r.projectId === project)).toEqual([]);
			// the links of connections hold ids only; what was said of an answer goes with it
			expect(looseLifts()).toEqual([]);
			// every way takes the imported note, and with it its fact and both notes of the drawing
			expect(looseDrawn()).toEqual([]);
			expect(app.h.db.select().from(memoryImportedDraw).all()).toEqual([]);
			expect(app.h.db.select().from(memoryImportedFact).all()).toEqual([]);
			if (way.forget)
				expect(app.h.db.select().from(memoryLift).all()).toEqual([]);
			// what was not deleted is still there
			const list = await app.get<MemoryProjectSummary[]>(
				"memory.projects.list",
			);
			if (what.by !== "everything")
				expect(list.map((p) => p.id)).toContain(kept);
			if (way.forget) expect(list.map((p) => p.id)).not.toContain(project);
		};
		await check();

		// the older backup is put back: the noted deletion holds
		await stop();
		await rm(`${dbPath}-wal`, { force: true });
		await rm(`${dbPath}-shm`, { force: true });
		await writeFile(dbPath, backup);
		await cp(files, `${join(dir, "memory")}-restored`, { recursive: true });
		app = await boot();
		await expect
			.poll(async () => await filesBelow(`${join(dir, "memory")}-restored`), {
				timeout: 30_000,
			})
			.toEqual([]);
		await indexed();
		await restart();
		await restart();
		await check();
	},
	240_000,
);

/** What only the import from claude-mem brought, and what was made of it. */
const OF_THE_IMPORT: Marker[] = [
	"claudeMem",
	"claudeMemAsked",
	"drawn",
	"fromImport",
];

// Not deletions by a dialog of a project: the imported notes go, and with each the facts drawn from it, at once.
test.each([
	[
		"removing everything imported from claude-mem",
		() => app.run("memory.imports.claudeMem.remove", {}),
	],
	[
		"a shorter keep time",
		() => app.run("memory.storage.setKeep", { keepMonths: 3 }),
	],
])(
	"%s takes the facts drawn from the imported notes, and what neod wrote from them on a page",
	async (_name, run) => {
		const { project } = await seed();
		const written = () =>
			parts()
				.pages.paragraphs({ project })
				.map((p) => p.text);
		expect(written()).toContain(M.fromImport);
		const paragraph = parts()
			.pages.paragraphs({ project })
			.find((p) => p.text === M.fromImport)?.id as string;
		const sealed = () =>
			app.h.db
				.select()
				.from(memoryParagraph)
				.where(eq(memoryParagraph.id, paragraph))
				.all();
		expect(sealed()).toHaveLength(1);
		await app.confirm();
		await run();
		// no restart and no night in between: not read, and its sealed text is gone too
		expect(written()).not.toContain(M.fromImport);
		expect(sealed()).toEqual([]);
		const found = Object.keys(await left());
		expect(found.filter((k) => OF_THE_IMPORT.includes(k as Marker))).toEqual(
			[],
		);
	},
	120_000,
);

test("deleting a conversation's notes takes the developer's words from them and from the search, and their numbers", async () => {
	const { project } = await seed();
	const [session] = app.h.db
		.select()
		.from(memorySession)
		.all()
		.filter((s) => s.externalId === "ext-1");
	/** Whether a note or summary the search gives holds the words. */
	const inNotes = async () => {
		const found = await app.run<MemoryAppSearchReply>("memory.search", {
			q: M.wish,
			kind: "note",
		});
		return JSON.stringify([found.notes, found.summaries]).includes(M.wish);
	};
	await expect.poll(inNotes).toBe(true);
	expect(numbered(project).numbers.length).toBeGreaterThan(0);
	await app.confirm();
	await app.run("memory.runningNotes.deleteAll", { session: session?.id });
	expect(await noteWords()).toBe("");
	await expect.poll(inNotes).toBe(false);
	expect(numbered(project).numbers).toEqual([]);
	expect(strayNumbers()).toEqual([]);
}, 120_000);
