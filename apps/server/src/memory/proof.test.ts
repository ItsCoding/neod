import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { chmod, cp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fencedMemory,
	type MemoryImportStatus,
	type MemoryProjectSummary,
	type MemoryStorage,
	memoryActivityKeyName,
	memoryFactKeyName,
	memoryKeyName,
	memoryNoteKeyName,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { createStore } from "../assistant/store.js";
import {
	memoryFact,
	memoryImported,
	memoryRunningNote,
	memoryRunningSummary,
	memorySession,
	sealedSecret,
	setting,
} from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { buildZip } from "../files/zip-test-support.js";
import { SecretStore } from "../secrets/store.js";
import type { NasStorage } from "../stacks/nas.js";
import { createAgentFiles } from "./agent-files/store.js";
import { createPending } from "./draw/pending.js";
import { createFacts } from "./facts/store.js";
import { chatgptChat, claudeChat, json } from "./import/test-support.js";
import { engine, engineBuilt } from "./index/engine.js";
import { createFactKeys } from "./keys.js";
import { memoryDirs } from "./location.js";
import { bytesBelow, fakeNas, filesBelow } from "./test-support.js";

// THE PROOF: what is deleted is nowhere any more. Marker texts go in through the real receiving route, the owner deletes
// through the app's calls, and then every table of the database file, the file's bytes (free pages and write-ahead log),
// every file below Memory's folders, the secret store, the logs and the audit lines are searched.
//
// Whatever later keeps something of a conversation (the search index, facts, pages) is added to `places` below, unless it
// is in the database or below one of Memory's folders, which are searched as a whole.

/** One marker per way a text comes in. Each is long and plain, so it would be found even in pieces of it. */
const CONTENT = {
	message: "MARKERmessage7qzheron",
	answer: "MARKERanswer7qzplover",
	command: "MARKERcommand7qzstork",
	output: "MARKERoutput7qzcurlew",
	change: "MARKERchange7qzsnipe",
	file: "MARKERfile7qzdunlin",
	title: "MARKERtitle7qzavocet",
};
/** What names the project: it goes only with the project itself. */
const NAMES = {
	name: "MARKERname7qzbittern",
	folder: "MARKERfolder7qzgrebe",
	repository: "MARKERrepo7qzpetrel",
};

/** What a model wrote about the sessions of the project: notes and a summary, as a computer sends them. */
const NOTES = {
	noteTitle: "MARKERrntitle7qzpipit",
	noteText: "MARKERrntext7qzlinnet",
	noteFile: "MARKERrnfile7qzsiskin",
	asked: "MARKERrnasked7qztwite",
	done: "MARKERrndone7qzserin",
	learned: "MARKERrnlearned7qzwagtail",
	next: "MARKERrnnext7qzdipper",
};

/** Those of the project that stays. */
const KEPT_NOTES: typeof NOTES = {
	noteTitle: "a title that stays",
	noteText: "a note that stays",
	noteFile: "stays",
	asked: "what stays",
	done: "it stays",
	learned: "what stayed",
	next: "staying",
};

/** One note and a summary of a session, through the route. */
async function sendNotes(
	computer: { token: string },
	folder: { localId: string; hello(): Promise<{ json(): unknown }> },
	session: string,
	text: typeof NOTES,
) {
	const heard = (await folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	const res = await app.post(
		"notes",
		{
			v: 1,
			localId: folder.localId,
			session,
			yesAt: heard.projects[0]?.yesAt,
			notes: [
				{
					id: randomUUID(),
					at: AT - 1000,
					kind: "found",
					title: text.noteTitle,
					text: text.noteText,
					files: [`src/${text.noteFile}.ts`],
					first: "u1",
				},
			],
			summary: {
				id: randomUUID(),
				at: AT - 1000,
				asked: text.asked,
				done: text.done,
				learned: text.learned,
				next: text.next,
			},
		},
		computer.token,
	);
	expect(res.json()).toMatchObject({ stored: 2, known: 0, refused: 0 });
}

const notesOn = async () => {
	await app.confirm();
	await app.run("memory.runningNotes.set", { who: "computer" });
};

/** The notes and summaries of a project that the database holds. */
const notesOf = (project: string) =>
	[memoryRunningNote, memoryRunningSummary].flatMap((table) =>
		app.h.db.select().from(table).where(eq(table.projectId, project)).all(),
	);
const noteKey = (project: string) =>
	app.h.db
		.select()
		.from(sealedSecret)
		.where(eq(sealedSecret.name, memoryNoteKeyName(project)))
		.get();

interface Place {
	name: string;
	read(): Promise<Buffer | string>;
}

let dir: string;
let dbPath: string;
let logs: string[];
let app: MemoryApp;
/** The share the conversations can be moved to; it is used once a test sets it up. */
let nas: ReturnType<typeof fakeNas>;
let dataKey: Buffer;

/** The login user's home, for the shared folder. */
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

/** neod over this test's database and folders; a second call is a restart. */
const boot = () =>
	startMemoryApp(join(dir, "memory"), {
		dbPath,
		logs,
		appDeps: {
			dataKey,
			files: homeFiles(),
			services: { nasStorage: nas as unknown as NasStorage },
			// with the search database of a real host, so that the proof is about its files
			memory: {
				dir: join(dir, "memory"),
				...(engineBuilt ? { store: engine } : {}),
			},
		},
	});

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-proof-"));
	dbPath = join(dir, "neo.db");
	logs = [];
	nas = fakeNas(join(dir, "nas"));
	dataKey = randomBytes(32);
	app = await boot();
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Every row of every table. */
function tables(): string {
	const client = app.h.db.$client;
	const names = client
		.prepare("select name from sqlite_master where type = 'table'")
		.pluck()
		.all() as string[];
	expect(names).toContain("memory_session");
	expect(names).toContain("audit");
	return names
		.map((name) => {
			const rows = client.prepare(`select * from "${name}"`).all();
			return `${name} ${JSON.stringify(rows, (_, value) =>
				value?.type === "Buffer"
					? Buffer.from(value.data).toString("latin1")
					: value,
			)}`;
		})
		.join("\n");
}

function places(extra: Place[] = []): Place[] {
	const folders = memoryDirs(join(dir, "memory"));
	const file = (name: string, path: string): Place => ({
		name,
		read: async () => (existsSync(path) ? readFile(path) : ""),
	});
	return [
		{ name: "the tables", read: async () => tables() },
		file("the database file", dbPath),
		file("the write-ahead log", `${dbPath}-wal`),
		file("the shared memory file", `${dbPath}-shm`),
		...Object.entries(folders).map(([kind, path]) => ({
			name: `the ${kind} folder`,
			read: () => bytesBelow(path),
		})),
		...Object.entries(folders).map(([kind, path]) => ({
			name: `the file names of the ${kind} folder`,
			read: async () => (await filesBelow(path)).join("\n"),
		})),
		{ name: "the NAS", read: () => bytesBelow(join(dir, "nas")) },
		{
			name: "the file names on the NAS",
			read: async () => (await filesBelow(join(dir, "nas"))).join("\n"),
		},
		{ name: "the logs", read: async () => logs.join("\n") },
		...extra,
	];
}

/** "<marker> in <place>" for every one that is found, in any way of writing it: a word index holds lower case. */
async function found(markers: Record<string, string>, extra: Place[] = []) {
	const hits: string[] = [];
	for (const place of places(extra)) {
		const content = (await place.read()).toString("latin1").toLowerCase();
		for (const [what, marker] of Object.entries(markers))
			if (content.includes(marker.toLowerCase()))
				hits.push(`${what} in ${place.name}`);
	}
	return hits;
}

/** The project with every marker, sent by two computers, and one project that stays. */
async function send() {
	const laptop = await app.computer("laptop");
	const tower = await app.computer("tower");
	const repository = `https://git.example.com/user/${NAMES.repository}`;
	const rows = [
		message("u1", CONTENT.message),
		{ ...message("u2", CONTENT.answer), kind: "answer" as const },
		{
			...message("u3", CONTENT.command),
			kind: "command" as const,
			output: CONTENT.output,
		},
		{
			...message("u4", CONTENT.change),
			kind: "change" as const,
			file: `src/${CONTENT.file}.ts`,
		},
	];
	const folders = [
		{ computer: laptop, folder: laptop.folder(NAMES.name) },
		{ computer: tower, folder: tower.folder(NAMES.name) },
	] as const;
	for (const [{ folder }, session] of [
		[folders[0], "ext-1"],
		[folders[1], "ext-9"],
	] as const) {
		const answered = await folder.answer("yes", {
			repository,
			folder: `~/code/${NAMES.folder}`,
		});
		expect(answered.statusCode).toBe(200);
		// two deliveries, the second with a new title, as a session goes on
		await folder.send(session, rows.slice(0, 2), CONTENT.title);
		const sent = await folder.send(session, rows, `${CONTENT.title} again`);
		expect(sent.statusCode).toBe(200);
	}
	const other = laptop.folder("keeps");
	await other.answer("yes");
	await other.send("ext-2", [message("k1", "a row that stays")], "stays");
	await notesOn();
	await sendNotes(laptop, folders[0].folder, "ext-1", NOTES);
	await sendNotes(tower, folders[1].folder, "ext-9", NOTES);
	await sendNotes(laptop, other, "ext-2", KEPT_NOTES);
	const list = await app.get<MemoryProjectSummary[]>("memory.projects.list");
	const project = list.find((p) => p.name === NAMES.name)?.id as string;
	const kept = list.find((p) => p.name === "keeps")?.id as string;
	await indexed();
	// the notes and summaries are in the search index too
	await expect
		.poll(async () => (await inTheIndex(NOTES)).length)
		.toBe(Object.keys(NOTES).length);
	return { project, kept, laptop, folders };
}

/** Words and vectors of everything sent are in the search index. */
const indexed = () =>
	expect
		.poll(async () => {
			const { index } = await app.get<MemoryStorage>("memory.storage.get");
			return index.paused === null && index.rowsLeft + index.meaningLeft === 0;
		})
		.toBe(true);

/** The markers that stand readable in the search index now. */
const inTheIndex = async (markers: Record<string, string>) =>
	(await found(markers)).filter((hit) => hit.endsWith("in the index folder"));

/** The sealed key of a project as the database holds it. */
const sealedKey = (project: string) =>
	app.h.db
		.select()
		.from(sealedSecret)
		.where(eq(sealedSecret.name, memoryKeyName(project)))
		.get();
test("deleting a project's conversations leaves no text of them anywhere; forgetting it leaves nothing at all", async () => {
	const { project, kept } = await send();
	// read and searched as the owner would, so that a logged query or answer would show
	const [newest] = (
		await app.get<{ latest: { id: string }[] }>("memory.projects.get", {
			project,
		})
	).latest;
	await app.get("memory.conversations.get", { session: newest?.id });
	await app.session.mutate("memory.search", { q: CONTENT.message });
	const raw = join(dir, "memory");
	expect(
		(await filesBelow(raw)).filter((f) => f.startsWith(project)),
	).toHaveLength(2);
	/** The sealed key, as the database holds it. */
	const key = sealedKey(project)?.blob as string;
	expect(key.length).toBeGreaterThan(40);
	// the notes are there, sealed under a key of their own
	expect(notesOf(project)).toHaveLength(4);
	const sealedNotes = notesOf(project).map((row) => row.sealed);
	const notesKey = noteKey(project)?.blob as string;
	expect(notesKey.length).toBeGreaterThan(40);
	expect((await databaseBytes()).includes(sealedNotes[0] as Buffer)).toBe(true);
	// the search does find what is there: names and the title are readable in the database
	expect(await found({ title: CONTENT.title, ...NAMES })).toEqual(
		expect.arrayContaining([
			"title in the tables",
			"name in the tables",
			"folder in the tables",
			"repository in the tables",
		]),
	);

	// the index holds the text itself: what is deleted has to leave it
	const { title, ...rows } = CONTENT;
	expect(await inTheIndex(rows)).toHaveLength(Object.keys(rows).length);

	await app.confirm();
	await app.run("memory.storage.delete", { by: "project", project });

	expect(await found({ ...CONTENT, ...NOTES })).toEqual([]);
	expect((await filesBelow(raw)).filter((f) => f.startsWith(project))).toEqual(
		[],
	);
	expect(sealedKey(project)).toBeUndefined();
	// no byte of a note is left: not a row, not its sealed bytes in a free page or the log, not its key
	expect(notesOf(project)).toEqual([]);
	expect(noteKey(project)).toBeUndefined();
	const after_ = await databaseBytes();
	for (const bytes of sealedNotes) expect(after_.includes(bytes)).toBe(false);
	expect(after_.includes(notesKey)).toBe(false);
	expect(after_.includes(memoryNoteKeyName(project))).toBe(false);
	const database = Buffer.concat(
		await Promise.all(
			[dbPath, `${dbPath}-wal`].map(async (path) =>
				existsSync(path) ? readFile(path) : Buffer.alloc(0),
			),
		),
	);
	// not only the row: the sealed key is not in a free page or the log either
	expect(database.includes(key)).toBe(false);
	expect(database.includes(memoryKeyName(project))).toBe(false);
	// the project and its Yes stay, with their names
	const after = await app.get<MemoryProjectSummary[]>("memory.projects.list");
	expect(after.find((p) => p.id === project)).toMatchObject({
		name: NAMES.name,
		sessions: 0,
		computers: [{ answer: "yes" }, { answer: "yes" }],
	});

	await app.confirm();
	await app.run("memory.projects.forget", { project });

	expect(await found({ ...CONTENT, ...NOTES, ...NAMES })).toEqual([]);
	// what was not deleted is still there
	expect(sealedKey(kept)).toBeDefined();
	expect(notesOf(kept)).toHaveLength(2);
	expect(noteKey(kept)).toBeDefined();
	expect(
		(await filesBelow(raw)).filter((f) => f.startsWith(kept)),
	).toHaveLength(1);
}, 60_000);

/** What computers report about their work, a note, and what they put into the shared folder. */
const WORK = {
	subject: "MARKERsubject7qzibis",
	branch: "MARKERbranch7qzteal",
	note: "MARKERnote7qzrail",
	shared: "MARKERshared7qzsmew",
	trashed: "MARKERtrashed7qzruff",
};
/** A shared file's name, and the pull request's address. */
const WORK_NAMES = {
	file: "MARKERfile7qzwhimbrel.md",
	trashedFile: "MARKERold7qzgodwit.md",
	pull: "MARKERpull7qzsanderling",
};

/** How many rows of the project each table of reported work holds. */
const workRows = (project: string) =>
	Object.fromEntries(
		["usage", "commit", "pr", "pr_seen", "note"].map((table) => [
			table,
			app.h.db.$client
				.prepare(`select count(*) from memory_${table} where project_id = ?`)
				.pluck()
				.get(project) as number,
		]),
	);

const activityKey = (project: string) =>
	app.h.db
		.select()
		.from(sealedSecret)
		.where(eq(sealedSecret.name, memoryActivityKeyName(project)))
		.get();

/** The work of both computers in the project and in the one that stays, through the receiving route and the app's calls. */
async function work(sent: Awaited<ReturnType<typeof send>>) {
	for (const { computer, folder } of sent.folders) {
		const heard = (await folder.hello()).json() as {
			projects: { yesAt?: number }[];
		};
		const res = await app.post(
			"activity",
			{
				v: 1,
				localId: folder.localId,
				session: "ext-1",
				yesAt: heard.projects[0]?.yesAt,
				events: [
					{
						type: "usage",
						key: "t1:main:0",
						at: AT - 1000,
						model: "claude-opus-5-6",
						agent: false,
						input: 1,
						output: 2,
						cacheRead: 3,
						cacheWrite: 4,
					},
					{
						type: "commit",
						at: AT - 1000,
						sha: "c".repeat(40),
						author: "0123456789abcdef",
						nth: 0,
						branch: WORK.branch,
						added: 1,
						removed: 0,
						files: 1,
						subject: WORK.subject,
						byClaude: false,
					},
					{
						type: "pr",
						at: AT - 1000,
						number: 4,
						action: "created",
						url: `https://git.example.com/user/${WORK_NAMES.pull}/pull/4`,
					},
				],
			},
			computer.token,
		);
		// the second computer's commit and pull request are the same ones: known, not stored again
		expect(res.json().stored).toBeGreaterThanOrEqual(1);
	}
	for (const project of [sent.project, sent.kept])
		await app.run("memory.timeline.noteAdd", {
			project,
			at: AT,
			text: project === sent.project ? WORK.note : "a note that stays",
		});
	const shared = createAgentFiles({
		db: app.h.db,
		files: homeFiles(),
		clock: () => app.h.clock.now,
	});
	const [first, second] = sent.folders;
	await shared.write(
		WORK_NAMES.trashedFile,
		WORK.trashed,
		{ by: "computer", device: first.computer.device, project: sent.project },
		false,
	);
	await shared.delete(WORK_NAMES.trashedFile);
	await shared.write(
		WORK_NAMES.file,
		WORK.shared,
		{ by: "computer", device: second.computer.device, project: sent.project },
		false,
	);
	await shared.write("stays.md", "of no project", { by: "assistant" }, false);
}

const homeFolder = () => join(dir, "files");

test.each(["delete its data", "forget it"] as const)(
	"a project's reported work and shared files go when the owner says %s",
	async (how) => {
		const sent = await send();
		await work(sent);
		const { project, kept } = sent;
		const home: Place[] = [
			{ name: "the home folder", read: () => bytesBelow(homeFolder()) },
			{
				name: "the file names of the home folder",
				read: async () => (await filesBelow(homeFolder())).join("\n"),
			},
		];
		expect(
			await found({ shared: WORK.shared, trashed: WORK.trashed }, home),
		).toEqual(["shared in the home folder", "trashed in the home folder"]);
		expect(workRows(project)).toMatchObject({ usage: 2, commit: 1, note: 1 });
		expect(activityKey(project)).toBeDefined();

		await app.confirm();
		if (how === "forget it")
			await app.run("memory.projects.forget", { project });
		else await app.run("memory.storage.delete", { by: "project", project });

		expect(workRows(project)).toEqual({
			usage: 0,
			commit: 0,
			pr: 0,
			pr_seen: 0,
			note: 0,
		});
		expect(await found(WORK, home)).toEqual([]);
		expect(await found(WORK_NAMES, home)).toEqual([]);
		if (how === "forget it") expect(activityKey(project)).toBeUndefined();
		// what is of no project, and of the other one, stays
		expect((await filesBelow(homeFolder())).join()).toContain("stays.md");
		expect(workRows(kept).note).toBe(1);
	},
	60_000,
);

test("deleting by computer and by age, and forgetting, leave no text in the search index", async () => {
	const laptop = await app.computer("laptop");
	const tower = await app.computer("tower");
	const site = laptop.folder("site");
	await site.answer("yes");
	await site.send("ext-1", [message("u1", "MARKERlaptop7qzibis")]);
	const other = tower.folder("other");
	await other.answer("yes");
	await other.send("ext-2", [message("u1", "MARKERold7qzegret", 400)]);
	await other.send("ext-3", [message("u1", "MARKERnew7qzcrane")]);
	const markers = {
		laptop: "MARKERlaptop7qzibis",
		old: "MARKERold7qzegret",
		new: "MARKERnew7qzcrane",
	};
	await indexed();
	expect(await inTheIndex(markers)).toHaveLength(3);

	await app.confirm();
	await app.run("memory.storage.delete", {
		by: "device",
		device: laptop.device,
	});
	expect(await inTheIndex(markers)).toEqual([
		"old in the index folder",
		"new in the index folder",
	]);

	await app.confirm();
	await app.run("memory.storage.delete", { by: "age", months: 6 });
	expect(await inTheIndex(markers)).toEqual(["new in the index folder"]);

	const [project] = (
		await app.get<MemoryProjectSummary[]>("memory.projects.list")
	).filter((p) => p.name === "other");
	await app.confirm();
	await app.run("memory.projects.forget", { project: project?.id as string });
	expect(await inTheIndex(markers)).toEqual([]);
}, 60_000);

test.each([
	[
		"by computer",
		(ids: { laptop: string }) => ({ by: "device", device: ids.laptop }),
	],
	["by age", () => ({ by: "age", months: 6 })],
	["everything", () => ({ by: "everything" })],
])(
	"deleting %s takes the notes of what goes, and no other",
	async (how, what) => {
		const laptop = await app.computer("laptop");
		const tower = await app.computer("tower");
		const site = laptop.folder("site");
		await site.answer("yes");
		await site.send("ext-1", [message("u1", "a row", 400)]);
		const other = tower.folder("other");
		await other.answer("yes");
		await other.send("ext-2", [message("u1", "a row")]);
		await notesOn();
		await sendNotes(laptop, site, "ext-1", NOTES);
		await sendNotes(tower, other, "ext-2", KEPT_NOTES);
		await expect
			.poll(async () => (await inTheIndex(NOTES)).length)
			.toBe(Object.keys(NOTES).length);
		const stored = () =>
			[memoryRunningNote, memoryRunningSummary].flatMap((table) =>
				app.h.db.select().from(table).all(),
			);
		const of = (device: string) =>
			stored().filter((r) => r.deviceId === device);
		const gone = of(laptop.device).map((r) => r.sealed);
		expect(gone).toHaveLength(2);

		await app.confirm();
		await app.run("memory.storage.delete", what({ laptop: laptop.device }));

		expect(of(laptop.device)).toEqual([]);
		expect(of(tower.device)).toHaveLength(how === "everything" ? 0 : 2);
		const bytes = await databaseBytes();
		for (const sealed of gone) expect(bytes.includes(sealed)).toBe(false);
		// the markers stood in the deleted computer's notes alone
		expect(await found(NOTES)).toEqual([]);
	},
	60_000,
);

/** What is made of conversations: facts with their history, what waits to be drawn, and a copy in an Assistant chat. */
const DRAWN = {
	fact: "MARKERfact7qzsanderling",
	quote: "MARKERquote7qzturnstone",
	older: "MARKERolder7qzwhimbrel",
	waiting: "MARKERwaiting7qzruff",
	tool: "MARKERtool7qzgodwit",
	command: "MARKERcommand7qzdunlin",
	asked: "MARKERasked7qzplover",
	own: "MARKERown7qzcurlew",
};

/** Puts one of each into the project, as drawing and the memory tools would. */
async function draw(project: string, device: string) {
	const clock = () => AT;
	const keys = createFactKeys(new SecretStore(app.h.db, dataKey, clock));
	const facts = createFacts({
		db: app.h.db,
		keys,
		clock,
		record: () => true,
		log: () => {},
	});
	const [session] = app.h.db
		.select()
		.from(memorySession)
		.where(eq(memorySession.projectId, project))
		.all();
	const source = {
		type: "session" as const,
		session: session?.id as string,
		number: 1,
		device,
		stored: true,
	};
	const fact = {
		project,
		kind: "decision" as const,
		level: "said" as const,
		origin: "session" as const,
		source,
	};
	const older = facts.add({ ...fact, text: DRAWN.older, happenedAt: AT - 2 });
	facts.add({
		...fact,
		text: DRAWN.fact,
		quote: DRAWN.quote,
		happenedAt: AT - 1,
		replaces: older.fact?.id,
	});
	// what the owner asked neod to remember in that conversation, and what they wrote in the app
	facts.add({
		...fact,
		origin: "command",
		text: DRAWN.command,
		quote: DRAWN.asked,
		happenedAt: AT - 1,
	});
	facts.add({
		...fact,
		level: "owner",
		origin: "app",
		source: { type: "none" },
		text: DRAWN.own,
		happenedAt: AT,
	});
	await createPending({
		db: app.h.db,
		keys,
		dir: memoryDirs(join(dir, "memory")).pending,
		clock,
	}).append({ project, device, external: "waits", interactive: true }, [
		message("w1", DRAWN.waiting),
	]);
	const chats = createStore(app.h.db);
	const chat = chats.createChat({
		model: "claude-sonnet-5-6",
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
					input: { query: "gate" },
					output: {
						text: fencedMemory("t4g", [project], [DRAWN.fact, DRAWN.tool]),
					},
				},
			],
		},
	]);
}

const factsOf = (project: string) =>
	app.h.db
		.select()
		.from(memoryFact)
		.where(eq(memoryFact.projectId, project))
		.all();
const factKey = (project: string) =>
	app.h.db
		.select()
		.from(sealedSecret)
		.where(eq(sealedSecret.name, memoryFactKeyName(project)))
		.get();

test.each(["delete its data", "forget it"] as const)(
	"facts, their history, what waits and the copy in a chat go when the owner chooses to %s",
	async (how) => {
		const { project, laptop } = await send();
		await draw(project, laptop.device);
		const waiting = memoryDirs(join(dir, "memory")).pending;
		// all of it is there before: sealed where it is kept, readable in the chat
		expect(factsOf(project)).toHaveLength(4);
		const sealed = factsOf(project).map((f) => f.sealed);
		expect(factKey(project)).toBeDefined();
		expect(await filesBelow(waiting)).toHaveLength(1);
		expect(await found(DRAWN)).toEqual(
			expect.arrayContaining(["tool in the tables", "fact in the tables"]),
		);
		const key = factKey(project)?.blob as string;

		await app.confirm();
		if (how === "forget it")
			await app.run("memory.projects.forget", { project });
		else await app.run("memory.storage.delete", { by: "project", project });

		expect(await found({ ...CONTENT, ...DRAWN })).toEqual([]);
		expect(factsOf(project)).toEqual([]);
		expect(await filesBelow(waiting)).toEqual([]);
		expect(factKey(project)).toBeUndefined();
		const database = Buffer.concat(
			await Promise.all(
				[dbPath, `${dbPath}-wal`].map(async (path) =>
					existsSync(path) ? readFile(path) : Buffer.alloc(0),
				),
			),
		);
		expect(database.includes(key)).toBe(false);
		for (const bytes of sealed) expect(database.includes(bytes)).toBe(false);
	},
	60_000,
);

const databaseBytes = async () =>
	Buffer.concat(
		await Promise.all(
			[dbPath, `${dbPath}-wal`].map(async (path) =>
				existsSync(path) ? readFile(path) : Buffer.alloc(0),
			),
		),
	);

test("a computer's deletion keeps what was asked for, without its link and its quote", async () => {
	const { project, laptop } = await send();
	await draw(project, laptop.device);
	const before = factsOf(project);
	const sealed = new Map(before.map((f) => [f.id, f.sealed]));
	expect((await databaseBytes()).includes(before[0]?.sealed as Buffer)).toBe(
		true,
	);

	await app.confirm();
	await app.run("memory.storage.delete", {
		by: "device",
		device: laptop.device,
	});

	const left = factsOf(project);
	expect(left.map((f) => f.origin).sort()).toEqual(["app", "command"]);
	for (const fact of left)
		expect(fact).toMatchObject({
			sessionId: null,
			number: null,
			deviceId: null,
		});
	expect(factKey(project)).toBeDefined();
	// the texts that stay can be read; no quote is left in them
	const list = await app.get<{
		facts: { text: string; quote: string | null }[];
	}>("memory.facts.list", { project });
	expect(list.facts.map((f) => [f.text, f.quote]).sort()).toEqual([
		[DRAWN.command, null],
		[DRAWN.own, null],
	]);
	const database = await databaseBytes();
	// what was drawn is gone, and so is the sealed form that still held the quote
	const command = left.find((f) => f.origin === "command");
	expect(database.includes(sealed.get(command?.id as string) as Buffer)).toBe(
		false,
	);
	for (const fact of before)
		if (!left.some((f) => f.id === fact.id))
			expect(database.includes(fact.sealed)).toBe(false);
	// the two that stay are searched, so the index may hold their text, and nothing else holds any of it
	expect(
		(await found(DRAWN)).filter(
			(hit) => !/^(command|own) in the index folder$/.test(hit),
		),
	).toEqual([]);
}, 60_000);

/** neod's neo share, as Storage notes it. */
function setUpShare() {
	const value = {
		v: 1,
		neoShare: "nas1",
		homeShare: null,
		labels: {},
		boxFolders: { local: "box1" },
	};
	app.h.db
		.insert(setting)
		.values({ key: "storage.layout", value, updatedAt: 1 })
		.run();
}

async function moveTo(to: "disk" | "nas") {
	await app.run("memory.storage.move", { to });
	await expect
		.poll(async () => {
			const { move, settings } =
				await app.get<MemoryStorage>("memory.storage.get");
			return move === null && settings.location === to;
		})
		.toBe(true);
}

/**
 * A move back to neod's disk that could copy everything and remove nothing: the old files stay on the share, and neod
 * keeps the share noted as a place it still has to clean.
 */
async function moveBackLeavingCopies(share: string) {
	const folders = (await readdir(share, { withFileTypes: true })).filter(
		(entry) => entry.isDirectory(),
	);
	const writable = (mode: number) =>
		Promise.all(folders.map((f) => chmod(join(share, f.name), mode)));
	await writable(0o500);
	await moveTo("disk");
	await writable(0o700);
}

test.each([
	["on the share", async (_share: string) => {}],
	["left behind on the share by a move", moveBackLeavingCopies],
])(
	"deleted while the NAS is away, conversations %s: neod restarts and nothing of them is left there",
	async (_, arrange) => {
		const { project, kept } = await send();
		setUpShare();
		await moveTo("nas");
		const share = join(dir, "nas", "nas1", "box1", "memory");
		const of = async (id: string) =>
			(await filesBelow(share)).filter((f) => f.startsWith(id));
		expect(await of(project)).toHaveLength(2);
		// what a copy cut off and a copy that met something else leave beside a file
		const [first = "", second = ""] = await of(project);
		await cp(join(share, first), join(share, `${first}.part`));
		await writeFile(
			join(share, `${second}.kept`),
			await readFile(join(share, second)),
		);
		await arrange(share);
		expect(await of(project)).toHaveLength(4);

		nas.state.gone = true;
		await app.confirm();
		await app.run("memory.storage.delete", { by: "project", project });
		expect(await found(CONTENT)).toEqual([]);
		expect(sealedKey(project)).toBeUndefined();
		// the share was away: they are still there, sealed with a key that is gone
		expect(await of(project)).toHaveLength(4);

		await app.h.close();
		nas.state.gone = false;
		app = await boot();
		await expect.poll(() => of(project), { timeout: 10_000 }).toEqual([]);
		// what was not deleted has its file where the conversations are now
		expect(
			[...(await of(kept)), ...(await filesBelow(join(dir, "memory")))].filter(
				(f) => f.startsWith(kept) && f.endsWith(".mem"),
			),
		).not.toEqual([]);

		await app.confirm();
		await app.run("memory.projects.forget", { project });
		expect(await found({ ...CONTENT, ...NAMES })).toEqual([]);
	},
	60_000,
);

test("imported web chats are nowhere once deleted, and what is left out is never anywhere", async () => {
	const secret = `sk-ant-api03-${"MARKERsecret7qz".repeat(6)}`;
	const gpt = {
		message: "MARKERimported7qzrail",
		answer: "MARKERreply7qzcrake",
		title: "MARKERchatname7qzteal",
	};
	const claude = {
		message: "MARKERwebask7qzsmew",
		title: "MARKERwebname7qzcoot",
	};
	const never = { secret, file: "MARKERattached7qzgarganey" };
	// stored unpacked: an uploaded file that stayed would show
	const zip = (chats: unknown[]) =>
		buildZip([{ name: "conversations.json", data: json(chats) }]);
	const chatgpt = zip([
		chatgptChat(
			"c1",
			[
				{ id: "a", text: `${gpt.message} my key is ${secret}` },
				{ id: "b", role: "assistant", text: gpt.answer },
			],
			{ title: gpt.title },
		),
	]);
	const claudeWeb = zip([
		claudeChat(
			"k1",
			[
				{
					id: "m",
					text: claude.message,
					more: {
						attachments: [
							{ file_name: "a.txt", extracted_content: never.file },
						],
					},
				},
			],
			{ title: claude.title },
		),
	]);

	const status = () => app.get<MemoryImportStatus>("memory.imports.status");
	const upload = async (file: Buffer) => {
		const sent = await app.h.app.inject({
			method: "PUT",
			url: "/api/memory/import",
			headers: {
				...app.session.headers(),
				"content-type": "application/zip",
			},
			payload: file,
		});
		expect(sent.statusCode, sent.body).toBe(200);
		await expect
			.poll(async () => ["ready", "refused"].includes((await status()).state))
			.toBe(true);
		return status();
	};
	const importInto = async (file: Buffer, project: string | null) => {
		const { id } = await upload(file);
		await app.run("memory.imports.start", { id, project });
		await expect.poll(async () => (await status()).state).toBe("done");
	};

	const laptop = await app.computer("laptop");
	const folder = laptop.folder("garden");
	await folder.answer("yes");
	await folder.send("ext-1", [message("u1", "a row that stays")]);
	const garden = (
		await app.get<MemoryProjectSummary[]>("memory.projects.list")
	)[0]?.id as string;

	await importInto(chatgpt, null);
	await importInto(claudeWeb, garden);
	await indexed();
	expect(await found(never)).toEqual([]);
	expect(await inTheIndex({ a: gpt.message, b: claude.message })).toHaveLength(
		2,
	);
	const chats = (
		await app.get<MemoryProjectSummary[]>("memory.projects.list")
	).find((p) => p.name === "Web chats")?.id as string;

	// the project's conversations, imported ones among them
	await app.confirm();
	await app.run("memory.storage.delete", { by: "project", project: garden });
	expect(await found({ ...claude, ...never })).toEqual([]);
	expect(await found(gpt)).not.toEqual([]);

	await app.confirm();
	await app.run("memory.projects.forget", { project: chats });
	expect(await found({ ...gpt, ...claude, ...never })).toEqual([]);
	expect(sealedKey(chats)).toBeUndefined();

	// what is only uploaded, looked through, or refused leaves nothing either
	const other = zip([
		chatgptChat("c2", [{ id: "z", text: gpt.message }], { title: gpt.title }),
	]);
	await upload(other);
	expect(await found({ staged: gpt.message })).toEqual([
		"staged in the import folder",
	]);
	await app.run("memory.imports.cancel");
	expect(await found(gpt)).toEqual([]);
	const refused = zip([
		chatgptChat("c3", [{ id: "z", text: gpt.message }]),
		{ title: gpt.title, mapping: {} },
	]);
	expect((await upload(refused)).state).toBe("refused");
	expect(await found(gpt)).toEqual([]);
}, 60_000);

/** What claude-mem said of the project, with a conversation and without. */
const IMPORTED = {
	title: "MARKERcmtitle7qzavocet",
	text: "MARKERcmtext7qzbittern",
	file: "MARKERcmfile7qzcorncrake",
	asked: "MARKERcmasked7qzdotterel",
	done: "MARKERcmdone7qzeider",
	learned: "MARKERcmlearned7qzfulmar",
	next: "MARKERcmnext7qzgadwall",
	orphan: "MARKERcmorphan7qzharrier",
};

test("what was imported from claude-mem is nowhere once its project's conversations are deleted", async () => {
	const laptop = await app.computer("laptop");
	const folder = laptop.folder("site");
	await folder.answer("yes");
	await folder.send("ext-1", [message("u1", "a row")]);
	const post = (body: unknown) => app.post("import", body, laptop.token);
	await post({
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
	const yesAt = (
		(await folder.hello()).json() as { projects: { yesAt?: number }[] }
	).projects[0]?.yesAt;
	const note = (hash: string, session: string, text: string) => ({
		hash,
		session,
		at: AT - 1000,
		kind: "found",
		title: IMPORTED.title,
		text,
		files: [`src/${IMPORTED.file}.ts`],
	});
	const sent = await post({
		v: 1,
		localId: folder.localId,
		yesAt,
		progress: { done: 2, total: 2, leftKind: 0, leftEmpty: 0 },
		notes: [
			note("h1", "ext-1", IMPORTED.text),
			note("h2", "gone-long-ago", IMPORTED.orphan),
		],
		summaries: [
			{
				of: "mem-1",
				created: AT - 1000,
				session: "ext-1",
				at: AT - 1000,
				asked: IMPORTED.asked,
				done: IMPORTED.done,
				learned: IMPORTED.learned,
				next: IMPORTED.next,
			},
		],
	});
	expect(sent.json()).toMatchObject({ stored: 3 });
	const rows = app.h.db.select().from(memoryImported).all();
	const project = rows[0]?.projectId as string;
	const sealed = rows.map((row) => row.sealed);
	const readable = Object.keys(IMPORTED).length;
	// it is in the search index, and nowhere else as words
	await expect
		.poll(async () => (await inTheIndex(IMPORTED)).length)
		.toBe(readable);
	expect(await found(IMPORTED)).toHaveLength(readable);
	expect((await databaseBytes()).includes(sealed[0] as Buffer)).toBe(true);

	// the conversations of the project: the one without a conversation here goes with them
	await app.confirm();
	await app.run("memory.storage.delete", { by: "project", project });

	expect(await found(IMPORTED)).toEqual([]);
	expect(app.h.db.select().from(memoryImported).all()).toEqual([]);
	// the database is what a backup of neod takes
	const bytes = await databaseBytes();
	for (const of of sealed) expect(bytes.includes(of)).toBe(false);
	expect(noteKey(project)).toBeUndefined();
}, 60_000);
