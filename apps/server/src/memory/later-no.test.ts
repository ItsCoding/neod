import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	MemoryAnswer,
	MemoryConversationNotes,
	MemoryProjectSummary,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { audit, memoryFact, memoryImported } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { createFacts } from "./facts/store.js";
import { createFactKeys, createPageKeys } from "./keys.js";
import { createPages } from "./pages/store.js";

// The owner's rule for a later answer, at every door through which neod gives something to Claude Code: once a computer's
// answer for a project is No, nothing that came from it goes to any computer; "Only facts" gives its facts and no words of
// its conversations. What the owner typed in neod always goes, and the owner finds everything. Made-up content only; every
// thing a computer gave carries its own word, so that one that slips through is seen.

let dir: string;
let app: MemoryApp;
let dataKey: Buffer;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-later-no-"));
	dataKey = randomBytes(32);
	app = await startMemoryApp(join(dir, "memory"), {
		features: ["home", "memory", "gateway", "notes"],
		appDeps: {
			dataKey,
			memory: { dir: join(dir, "memory") },
			notes: { dir: join(dir, "notes") },
		},
	});
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const REPOSITORY = "https://git.example.com/u/garden";
/** The id the first computer's installation keeps. */
const INSTALLATION = "0123456789abcdef0123456789abcdef";

/** What is a fact of the first computer: given while it says Yes or Only facts. */
const FACTS = ["ALDERFACT", "BIRCHSAID"];
/** What is words of its conversations: given while it says Yes, and only then. */
const WORDS = [
	"CEDARROW",
	"DOGWOODTITLE",
	"ELMNOTE",
	"FIRSUMMARY",
	"GINKGOCOMMIT",
	// imported from claude-mem
	"KELPIMPORT",
	"LARCHSUMMARY",
	"MAPLEIMPORT",
];
/** What always goes: typed in neod, and what the asking computer gave itself. */
const ALWAYS = ["HAZELOWNER", "IVYROW", "JUNIPERFACT"];
/** A paragraph of a page, written from a fact of the first computer: pages are the owner's, whatever it says. */
const PAGE = "NUTMEGPAGE";

// The search index takes what is written in the background, and nothing neod says tells when a fact, a note or an imported
// one is in it. The indexer itself does.
const indexers = vi.hoisted((): { settled(): Promise<void> }[] => []);
vi.mock("./index/indexer.js", async (original) => {
	const real = await original<typeof import("./index/indexer.js")>();
	return {
		...real,
		createIndexer(deps: Parameters<typeof real.createIndexer>[0]) {
			const made = real.createIndexer(deps);
			indexers.push(made);
			return made;
		},
	};
});
/** Resolves once the index of the running app holds all that was written. */
async function indexed() {
	const indexer = indexers.at(-1);
	if (!indexer) throw new Error("the app has no search index");
	await indexer.settled();
}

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
	expect(res.statusCode).toBe(200);
	const { result } = res.json() as {
		result: { content: { text: string }[]; isError: boolean };
	};
	return result.content[0]?.text ?? "";
}

/** A paragraph neod wrote on the project's page, from a fact the first computer gave. */
function writePage(project: string) {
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
	const page = pages.add({
		noteId: "a-page-note",
		kind: "project",
		project,
		madeBy: null,
	});
	const source = db
		.select({ id: memoryFact.id })
		.from(memoryFact)
		.where(eq(memoryFact.projectId, project))
		.all()[0];
	pages.apply(
		[
			{
				type: "add",
				page: page.id,
				project,
				text: `heron ${PAGE}`,
				links: [],
				facts: [source?.id as string],
				level: "seen",
			},
		],
		"a-run",
	);
	expect(pages.paragraphs({ project })).toHaveLength(1);
}

/**
 * The computer whose answer changes (`laptop`) with one of everything in a project, and the one that asks (`tower`), which
 * the owner gave that project.
 */
async function world() {
	await app.confirm();
	await app.run("memory.runningNotes.set", { who: "computer" });
	const laptop = await app.computer("laptop", INSTALLATION);
	const tower = await app.computer("tower");
	const from = laptop.folder("garden");
	const to = tower.folder("garden");
	await from.answer("yes", { repository: REPOSITORY });
	await to.answer("yes", { repository: REPOSITORY });
	const yesAt = async (folder: typeof from) =>
		((await folder.hello()).json() as { projects: { yesAt?: number }[] })
			.projects[0]?.yesAt;
	await from.send(
		"ext-from",
		[
			message("u1", "heron CEDARROW hose"),
			message("u2", "We water the BIRCHSAID beds at dawn."),
		],
		"heron DOGWOODTITLE",
	);
	await to.send("ext-to", [message("t1", "heron IVYROW shed")]);
	const post = async (route: string, body: object) => {
		const res = await app.post(route, body, laptop.token);
		expect(res.statusCode).toBe(200);
		return res.json();
	};
	const about = {
		v: 1,
		localId: from.localId,
		session: "ext-from",
		yesAt: await yesAt(from),
	};
	await post("notes", {
		...about,
		notes: [
			{
				id: randomUUID(),
				at: AT - 1000,
				kind: "found",
				title: "heron ELMNOTE",
				text: "heron ELMNOTE text",
			},
		],
		summary: {
			id: randomUUID(),
			at: AT - 1000,
			asked: "heron FIRSUMMARY",
			done: "",
			learned: "",
			next: "",
		},
	});
	// and what it brought of claude-mem: a note of that conversation, a note and a summary of none neod holds
	await post("import", {
		v: 1,
		found: {
			total: 2,
			folders: [{ localId: from.localId, notes: 2 }],
			unfiled: 0,
		},
	});
	await app.confirm();
	await app.run("memory.imports.claudeMem.start", {
		device: laptop.device,
		names: [],
	});
	const brought = (hash: string, word: string, session?: string) => ({
		hash,
		session,
		at: AT - 1000,
		kind: "found",
		title: `heron ${word}`,
		text: `heron ${word} text`,
		files: [],
	});
	await post("import", {
		v: 1,
		localId: from.localId,
		yesAt: about.yesAt,
		progress: { done: 2, total: 2, leftKind: 0, leftEmpty: 0 },
		notes: [
			brought("h-1", "KELPIMPORT", "ext-from"),
			brought("h-2", "MAPLEIMPORT"),
		],
		summaries: [
			{
				of: "mem-1",
				created: AT - 1000,
				at: AT - 1000,
				asked: "heron LARCHSUMMARY",
				done: "",
				learned: "",
				next: "",
			},
		],
	});
	await post("activity", {
		...about,
		events: [
			{
				type: "commit",
				at: AT - 1000,
				sha: "c".repeat(40),
				author: "0123456789abcdef",
				nth: 0,
				branch: "main",
				added: 1,
				removed: 0,
				files: 1,
				subject: "heron GINKGOCOMMIT",
				byClaude: true,
			},
		],
	});
	await post("remember", {
		v: 1,
		localId: from.localId,
		session: "ext-from",
		by: "command",
		kind: "decision",
		text: "heron ALDERFACT",
	});
	await post("remember", {
		v: 1,
		localId: from.localId,
		session: "ext-from",
		by: "claude",
		kind: "decision",
		text: "water the BIRCHSAID beds",
		quote: "We water the BIRCHSAID beds at dawn.",
		around: "We water the BIRCHSAID beds at dawn.",
		typedAgo: 1000,
	});
	const own = await app.post(
		"remember",
		{
			v: 1,
			localId: to.localId,
			by: "command",
			kind: "decision",
			text: "heron JUNIPERFACT",
		},
		tower.token,
	);
	expect(own.statusCode).toBe(200);
	const [project] = await app.get<MemoryProjectSummary[]>(
		"memory.projects.list",
	);
	const id = project?.id as string;
	writePage(id);
	await app.run("memory.facts.add", {
		project: id,
		kind: "decision",
		text: "heron HAZELOWNER",
	});
	await app.confirm();
	await app.run("memory.computers.setGrants", {
		device: tower.device,
		projects: [id],
	});
	// what the owner reads in neod names the things a computer can ask for by id
	const facts = await app.get<{ facts: { id: string; text: string }[] }>(
		"memory.facts.list",
		{},
	);
	const fact = (word: string) =>
		facts.facts.find((f) => f.text.includes(word))?.id as string;
	const sessions = (
		await app.get<{ latest: { id: string; device: string }[] }>(
			"memory.projects.get",
			{ project: id },
		)
	).latest;
	const session = sessions.find((s) => s.device === laptop.device)
		?.id as string;
	const notes = await app.get<MemoryConversationNotes>(
		"memory.runningNotes.conversation",
		{ session },
	);
	const reads = [
		{ fact: fact("ALDERFACT") },
		{ fact: fact("BIRCHSAID") },
		{ fact: fact("HAZELOWNER") },
		{ address: `note:${notes.notes[0]?.id}` },
		{ address: `summary:${notes.summary?.id}` },
		{ address: `${session}#1` },
		// each imported note and summary by its own address
		...app.h.db
			.select({ id: memoryImported.id, type: memoryImported.type })
			.from(memoryImported)
			.all()
			.map((row) => ({ address: `${row.type}:${row.id}` })),
	];
	const answer = (to_: MemoryAnswer) =>
		app.run("memory.projects.setAnswer", {
			project: id,
			device: laptop.device,
			answer: to_,
		});
	const day = (at: number) => new Date(at).toISOString().slice(0, 10);
	/** Every door of the other computer, and what came out of each. */
	async function doors(): Promise<Record<string, string>> {
		const start = (
			await app.post("summary", { v: 1, localId: to.localId }, tower.token)
		).json() as { text: string; notes?: string };
		const out: Record<string, string> = {
			"the facts at the start": start.text,
			"the notes at the start": start.notes ?? "",
			memory_search: await call(tower.token, "memory_search", {
				query: "heron",
			}),
			memory_project: await call(tower.token, "memory_project", {
				project: id,
			}),
			memory_timeline: await call(tower.token, "memory_timeline", {
				from: day(AT - 2 * 86_400_000),
				to: day(AT + 86_400_000),
			}),
		};
		for (const args of reads)
			out[`memory_read ${JSON.stringify(args)}`] = await call(
				tower.token,
				"memory_read",
				args,
			);
		return out;
	}
	// every door that searches is asked with all of it there, so that what it leaves out it leaves out on purpose
	await indexed();
	return { answer, doors, id, session, fact, laptop, from };
}

const all = (doors: Record<string, string>) => Object.values(doors).join("\n");
const found = (text: string, words: string[]) =>
	words.filter((word) => text.includes(word));

describe("what a computer is given of another one", () => {
	test("while that one says Yes: everything", async () => {
		const { doors } = await world();
		const told = all(await doors());
		expect(found(told, [...FACTS, ...WORDS, ...ALWAYS])).toEqual([
			...FACTS,
			...WORDS,
			...ALWAYS,
		]);
		expect(told).toContain("In these words:");
		expect(told).toContain("From the conversation at");
		expect(told).not.toContain(PAGE);
	});

	test("once it says Only facts: its facts, and no word of its conversations", async () => {
		const { answer, doors } = await world();
		await answer("facts");
		const given = await doors();
		for (const [door, text] of Object.entries(given)) {
			expect(found(text, [...WORDS, PAGE]), door).toEqual([]);
			expect(text, door).not.toContain("In these words:");
			expect(text, door).not.toContain("From the conversation at");
		}
		expect(found(all(given), [...FACTS, ...ALWAYS])).toEqual([
			...FACTS,
			...ALWAYS,
		]);
	});

	test("once it says No: nothing of it, and what was typed in neod still goes", async () => {
		const { answer, doors } = await world();
		await answer("no");
		const given = await doors();
		for (const [door, text] of Object.entries(given))
			expect(found(text, [...FACTS, ...WORDS, PAGE]), door).toEqual([]);
		expect(found(all(given), ALWAYS)).toEqual(ALWAYS);
	});

	test("the owner in neod still finds everything of it", async () => {
		const { answer, session, fact, id } = await world();
		await answer("no");
		expect(fact("ALDERFACT")).toBeTruthy();
		const read = JSON.stringify([
			await app.get("memory.facts.list", {}),
			await app.get("memory.facts.get", { id: fact("BIRCHSAID") }),
			await app.get("memory.runningNotes.conversation", { session }),
			await app.get("memory.projects.get", { project: id }),
			await app.run("memory.search", { q: "heron" }),
		]);
		const hers = [
			...FACTS,
			...WORDS.filter((word) => word !== "GINKGOCOMMIT" && word !== "CEDARROW"),
		];
		expect(found(read, hers)).toEqual(hers);
	});
});

// A computer that is connected again (after a restore, say) is a new one to neod. By the random id its installation keeps,
// its later answers hold for what it sent before. That is all the id does.
describe("a computer connected again", () => {
	/** The first computer's access ends; the same computer is connected anew, with the same id for its folder. */
	async function reconnected(installation: string | null = INSTALLATION) {
		const w = await world();
		await app.run("memory.computers.remove", { device: w.laptop.device });
		const again = await app.computer("laptop", installation ?? undefined);
		return { ...w, again, folder: again.folder("garden", w.from.localId) };
	}
	const none = (given: Record<string, string>, words: string[]) => {
		for (const [door, text] of Object.entries(given))
			expect(found(text, words), door).toEqual([]);
	};

	test("says No: nothing it sent before is given at any door", async () => {
		const { doors, folder } = await reconnected();
		expect(found(all(await doors()), [...FACTS, ...WORDS])).toEqual([
			...FACTS,
			...WORDS,
		]);
		expect((await folder.answer("no")).statusCode).toBe(200);
		const given = await doors();
		none(given, [...FACTS, ...WORDS]);
		expect(found(all(given), ALWAYS)).toEqual(ALWAYS);
	});

	test("says Only facts: its earlier facts, and no word of its conversations", async () => {
		const { doors, folder } = await reconnected();
		await folder.answer("facts", { repository: REPOSITORY });
		const given = await doors();
		none(given, WORDS);
		expect(found(all(given), [...FACTS, ...ALWAYS])).toEqual([
			...FACTS,
			...ALWAYS,
		]);
	});

	test("says Yes: nothing that was closed by its earlier No opens", async () => {
		const { answer, doors, folder } = await reconnected();
		await answer("no");
		await folder.answer("yes", { repository: REPOSITORY });
		none(await doors(), [...FACTS, ...WORDS]);
	});

	test("gets nothing of what the earlier connection sent", async () => {
		const { again, folder } = await reconnected();
		await folder.answer("yes", { repository: REPOSITORY });
		const told = (
			await app.post("summary", { v: 1, localId: folder.localId }, again.token)
		).json() as { text: string; notes?: string; own?: string };
		const read = [
			told.text,
			told.notes ?? "",
			told.own ?? "",
			await call(again.token, "memory_search", { query: "heron" }),
			await call(again.token, "memory_project", {}),
		].join("\n");
		expect(found(read, [...FACTS, ...WORDS, "IVYROW"])).toEqual([]);
	});

	test("says it at hello, where it was connected before it had an id to say", async () => {
		const { again, doors, folder } = await reconnected(null);
		await folder.answer("no");
		expect(found(all(await doors()), FACTS)).toEqual(FACTS);
		const hello = await app.post(
			"hello",
			{ v: 1, installation: INSTALLATION, folders: [] },
			again.token,
		);
		expect(hello.statusCode).toBe(200);
		none(await doors(), [...FACTS, ...WORDS]);
	});

	test("is linked by the owner where neod cannot know it", async () => {
		const { again, doors, folder, laptop } = await reconnected(null);
		await folder.answer("no");
		expect(found(all(await doors()), FACTS)).toEqual(FACTS);
		await app.run("memory.computers.same", {
			device: again.device,
			as: laptop.device,
		});
		none(await doors(), [...FACTS, ...WORDS]);
	});

	test("says a No it remembers at hello, without naming the folder", async () => {
		const { again, doors, folder } = await reconnected();
		const hello = await app.post(
			"hello",
			{
				v: 1,
				installation: INSTALLATION,
				folders: [],
				holds: [{ localId: folder.localId, answer: "no", revision: 2, age: 0 }],
			},
			again.token,
		);
		expect(hello.statusCode).toBe(200);
		expect(hello.json().projects).toEqual([]);
		const given = await doors();
		none(given, [...FACTS, ...WORDS]);
		expect(found(all(given), ALWAYS)).toEqual(ALWAYS);
	});

	test("a later Yes counts for what was sent before once the owner says so, and a wrong link is taken back", async () => {
		const { again, answer, doors, folder, laptop, id } =
			await reconnected(null);
		await answer("yes");
		await app.run("memory.computers.same", {
			device: again.device,
			as: laptop.device,
		});
		await folder.answer("no");
		none(await doors(), [...FACTS, ...WORDS]);
		await app.confirm();
		await app.run("memory.computers.notSame", {
			device: again.device,
			as: laptop.device,
		});
		expect(found(all(await doors()), FACTS)).toEqual(FACTS);
		await app.run("memory.computers.same", {
			device: again.device,
			as: laptop.device,
		});
		await folder.answer("yes", { repository: REPOSITORY });
		// the earlier connection says No after it: a later No holds, also against the owner's click
		app.h.clock.now += 1_000;
		await app.run("memory.projects.setAnswer", {
			project: id,
			device: laptop.device,
			answer: "no",
		});
		none(await doors(), [...FACTS, ...WORDS]);
		await app.confirm();
		await expect(
			app.run("memory.computers.countNow", {
				device: again.device,
				project: id,
			}),
		).rejects.toThrow("said No after that answer");
		// answered again here, it is the newer word, and still changes nothing by itself
		app.h.clock.now += 1_000;
		await folder.answer("yes", { repository: REPOSITORY });
		none(await doors(), [...FACTS, ...WORDS]);
		await app.confirm();
		await app.run("memory.computers.countNow", {
			device: again.device,
			project: id,
		});
		expect(found(all(await doors()), [...FACTS, ...WORDS])).toEqual([
			...FACTS,
			...WORDS,
		]);
		// the log names both computers of a link, and whose answer was counted where
		const logged = app.h.db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action.startsWith("memory.computer."))
			.map(({ action, target, detail }) => ({ action, target, detail }));
		expect(logged).toEqual(
			expect.arrayContaining([
				{
					action: "memory.computer.same",
					target: again.device,
					detail: { as: laptop.device },
				},
				{
					action: "memory.computer.notSame",
					target: again.device,
					detail: { as: laptop.device },
				},
				{
					action: "memory.computer.countNow",
					target: id,
					detail: { device: again.device },
				},
			]),
		);
	});

	test("another computer's No holds for nothing of it", async () => {
		const { doors } = await world();
		const other = await app.computer("other", "f".repeat(32));
		await other.folder("garden").answer("no");
		expect(found(all(await doors()), [...FACTS, ...WORDS])).toEqual([
			...FACTS,
			...WORDS,
		]);
	});

	test("an id that is none is refused", async () => {
		await app.confirm();
		const computer = await app.computer("laptop");
		const hello = await app.post(
			"hello",
			{ v: 1, installation: "not-an-id", folders: [] },
			computer.token,
		);
		expect(hello.statusCode).toBe(400);
	});
});
