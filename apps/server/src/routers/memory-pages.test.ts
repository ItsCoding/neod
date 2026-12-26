import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
	MemoryMap,
	MemoryPageChange,
	MemoryPageSummary,
	MemoryPageView,
	MemoryRun,
	MemorySectionIds,
	MemoryWritingStatus,
} from "@neo/shared";
import { MemoryPageSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AppHarnessOptions } from "../../test/assistant-app.js";
import { type MemoryApp, startMemoryApp } from "../../test/memory-app.js";
import { createAccessService } from "../access/service.js";
import { tokenContext } from "../api-tokens/session.js";
import { createUsage } from "../assistant/usage.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { audit, memoryProject, memoryRun } from "../db/schema.js";
import { createFacts } from "../memory/facts/store.js";
import { createFactKeys, createPageKeys } from "../memory/keys.js";
import { referencesIn } from "../memory/pages/doc.js";
import { readBlocks } from "../memory/pages/notes-doc.js";
import { createSection } from "../memory/pages/section.js";
import { createPages } from "../memory/pages/store.js";
import { createDocEditor, syncPage } from "../memory/pages/sync.js";
import { appendBlocks } from "../memory/pages/test-notes.js";
import { createNotesEvents } from "../notes/events.js";
import { createNotesStore } from "../notes/store.js";
import { SecretStore } from "../secrets/store.js";
import { appRouter } from "./index.js";

// What the app asks about Memory's pages, their writing and the map. Made-up projects and sentences only.

let dir: string;
let app: MemoryApp;
let dataKey: Buffer;

const start = async (features: AppHarnessOptions["features"]) => {
	app = await startMemoryApp(join(dir, "memory"), {
		features,
		appDeps: { dataKey },
	});
};
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-pages-api-"));
	dataKey = randomBytes(32);
	await start(["home", "memory", "gateway", "assistant", "notes"]);
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const clock = () => app.h.clock.now;

/** The pages over the app's database, past the app, as a run writes them. */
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
	return {
		facts,
		store,
		pages,
		section,
		sync: (page: string) => syncPage({ pages, store, editor }, page),
	};
}

function project(name: string): string {
	const id = randomUUID();
	app.h.db.insert(memoryProject).values({ id, name, createdAt: clock() }).run();
	return id;
}

function fact(of: string, text: string) {
	const added = parts().facts.add({
		project: of,
		kind: "decision",
		text,
		level: "owner",
		origin: "app",
		source: { type: "none" },
		happenedAt: clock(),
	}).fact;
	if (!added) throw new Error("the fact was not taken");
	return added;
}

/** A paragraph on the project's own page, with its reference in the note. */
function write(of: string, text: string, links: string[] = []) {
	const p = parts();
	const cited = fact(of, `${text} (the fact)`);
	const before = new Set(p.pages.paragraphs({}).map((x) => x.id));
	const [page] = p.section.apply(
		[
			{
				type: "add",
				page: null,
				project: of,
				text,
				links,
				facts: [cited.id],
				level: "owner",
			},
		],
		"run1",
	);
	if (!page) throw new Error("no page");
	p.sync(page);
	const paragraph = p.pages.paragraphs({}).find((x) => !before.has(x.id))
		?.id as string;
	const noteId = p.pages.page(page)?.noteId as string;
	return { page, paragraph, fact: cited, noteId };
}

function rewrite(paragraph: string, text: string) {
	const p = parts();
	const now = p.pages.paragraphs({}).find((x) => x.id === paragraph);
	if (!now) throw new Error("no paragraph");
	p.section.apply(
		[
			{
				type: "rewrite",
				paragraph,
				version: now.version,
				text,
				links: [],
				facts: now.facts,
				level: "owner",
			},
		],
		"run2",
	);
}

const view = (input: { page: string } | { note: string }) =>
	app.get<MemoryPageView | null>("memory.pages.get", input);
const texts = (page: MemoryPageView | null) =>
	page?.paragraphs.map((p) => p.text);

describe("who may call", () => {
	// all of Memory, not the pages' alone: a procedure added anywhere in it is walked too
	const names = () =>
		Object.keys(appRouter._def.procedures).filter((name) =>
			name.startsWith("memory."),
		);

	test("every procedure refuses a token session", async () => {
		for (const added of [
			"memory.computers.links",
			"memory.computers.preview",
			"memory.imports.claudeMem.drawFacts",
			"memory.imports.claudeMem.facts",
			"memory.imports.reminder",
			"memory.imports.setReminder",
		])
			expect(names()).toContain(added);
		const base = {
			deps: {
				db: app.h.db,
				auth: app.h.auth,
				clock,
				config: { origins: [], features: ["memory"], version: "1" },
			},
			csrf: createCsrf(app.h.db, clock()),
			services: {
				access: createAccessService({ db: app.h.db, clock }),
				apiTokens: { isActive: () => true, get: () => undefined },
				memory: {},
			},
			session: undefined,
			ip: "192.168.1.20",
			network: "lan",
			peer: "127.0.0.1",
			policy: { transportMode: () => "interim" },
			refusal: () => {},
			consoleRefusal: () => {},
		} as unknown as Context;
		const caller = appRouter.createCaller(
			tokenContext(base, { id: "t1", name: "laptop" }),
		) as unknown as Record<string, unknown>;
		expect(names().length).toBeGreaterThanOrEqual(12);
		for (const name of names()) {
			const call = name
				.split(".")
				.reduce<unknown>(
					(at, key) => (at as Record<string, unknown>)[key],
					caller,
				) as (input?: unknown) => Promise<unknown>;
			await expect(call({}), name).rejects.toThrow(
				"Memory is managed in the panel.",
			);
		}
	});

	test("every procedure refuses without a session", async () => {
		for (const name of names()) {
			const res = await app.h.app.inject({
				url: `/trpc/${name}`,
				headers: { origin: "https://neo.test" },
			});
			expect([401, 403, 405], name).toContain(res.statusCode);
		}
	});
});

describe("the pages", () => {
	test("a page by its id or its note, with what is behind it and what it links with", async () => {
		const shed = project("shed");
		const other = write(project("barn"), "The barn roof is new.");
		const own = write(shed, "The shed is painted green.", [other.page]);

		const byNote = await view({ note: own.noteId });
		expect(byNote).toMatchObject({
			id: own.page,
			noteId: own.noteId,
			kind: "project",
			project: shed,
			title: "shed",
			removed: [],
			flags: [],
		});
		expect(texts(byNote)).toEqual(["The shed is painted green."]);
		expect(byNote?.sources.map((f) => [f.id, f.text])).toEqual([
			[own.fact.id, "The shed is painted green. (the fact)"],
		]);
		expect(byNote?.linked).toEqual([
			{ id: other.page, noteId: other.noteId, title: "barn", incoming: false },
		]);
		expect(await view({ page: own.page })).toEqual(byNote);
		expect((await view({ page: other.page }))?.linked).toEqual([
			{ id: own.page, noteId: own.noteId, title: "shed", incoming: true },
		]);
	});

	test("a paragraph taken out in the editor counts no more: not in the list, the links or the map", async () => {
		const shed = project("shed");
		const other = write(project("barn"), "The barn roof is new.");
		const own = write(shed, "The shed is painted green.", [other.page]);
		const p = parts();
		p.store.loadDoc(own.noteId);
		createDocEditor({ store: p.store, live: () => undefined }).edit(
			own.noteId,
			(content) => content.delete(0, content.length),
		);
		// nothing has looked at the page since
		const list = await app.get<MemoryPageSummary[]>("memory.pages.list", {});
		expect(list.find((row) => row.id === own.page)).toMatchObject({
			paragraphs: 0,
			sources: 0,
			changedAt: null,
		});
		expect((await view({ page: other.page }))?.linked).toEqual([]);
		const mine = await view({ page: own.page });
		expect([mine?.linked, mine?.sources]).toEqual([[], []]);
		const map = await app.get<MemoryMap>("memory.map", {
			kinds: ["project", "page", "fact"],
			old: true,
		});
		expect(
			map.lines.filter(
				([a, b]) =>
					[a, b].includes(own.page) &&
					[a, b].some((id) => id === other.page || id === own.fact.id),
			),
		).toEqual([]);
	});

	test("a note that is no page has none", async () => {
		const { id } = parts().store.create({
			parentId: null,
			kind: "page",
			title: "mine",
		});
		expect(await view({ note: id })).toBeNull();
		expect(await view({ page: "nothing" })).toBeNull();
	});

	test("no paragraph of a wrong fact is returned, nor the fact", async () => {
		const own = write(project("shed"), "The shed is painted green.");
		await app.run("memory.facts.wrong", { ids: [own.fact.id] });
		const page = await view({ page: own.page });
		expect(page?.paragraphs).toEqual([]);
		expect(page?.sources).toEqual([]);
		expect(JSON.stringify(page)).not.toContain("green");
	});

	test("the list counts sources, and the section names its notes", async () => {
		const shed = project("shed");
		const own = write(shed, "The shed is painted green.");
		write(shed, "The door sticks.");
		write(project("barn"), "The barn roof is new.");
		const list = await app.get<MemoryPageSummary[]>("memory.pages.list", {});
		expect(list.map((p) => [p.title, p.paragraphs, p.sources, p.open])).toEqual(
			[
				["barn", 1, 1, 0],
				["shed", 2, 2, 0],
			],
		);
		expect(
			await app.get<MemoryPageSummary[]>("memory.pages.list", {
				project: shed,
			}),
		).toMatchObject([{ id: own.page }]);
		const section = await app.get<MemorySectionIds | null>(
			"memory.pages.section",
		);
		expect(section).toEqual(parts().section.ids());
		expect(section?.rules).toMatch(/^[a-z0-9]{12}$/);
	});

	test("history shows the wordings, newest first, and an older one can be put back", async () => {
		const own = write(project("shed"), "The shed is green.");
		app.h.clock.now += 1000;
		rewrite(own.paragraph, "The shed is blue.");
		const history = () =>
			app.get<MemoryPageChange[]>("memory.pages.history", { page: own.page });
		expect(
			(await history()).map((c) => [c.n, c.text, c.before, c.current]),
		).toEqual([
			[2, "The shed is blue.", "The shed is green.", true],
			[1, "The shed is green.", null, false],
		]);
		const restored = await app.run<MemoryPageView>(
			"memory.pages.restoreVersion",
			{ paragraph: own.paragraph, n: 1 },
		);
		expect(texts(restored)).toEqual(["The shed is green."]);
		expect((await history())[0]).toMatchObject({
			text: "The shed is green.",
			current: true,
		});
		await expect(
			app.run("memory.pages.restoreVersion", {
				paragraph: own.paragraph,
				n: 99,
			}),
		).rejects.toThrow("NOT_FOUND");
	});

	test("a paragraph the owner took out is shown again when asked", async () => {
		const own = write(project("shed"), "The shed is green.");
		const p = parts();
		p.store.loadDoc(own.noteId);
		createDocEditor({ store: p.store, live: () => undefined }).edit(
			own.noteId,
			(content) => content.delete(0, content.length),
		);
		appendBlocks(p.store, own.noteId, [
			{ type: "p", children: [{ text: "my own words" }] },
		]);
		expect((await view({ page: own.page }))?.removed).toEqual([own.paragraph]);
		const shown = await app.run<MemoryPageView>("memory.pages.showAgain", {
			paragraph: own.paragraph,
		});
		expect(shown.removed).toEqual([]);
		expect(referencesIn(readBlocks(p.store, own.noteId))).toEqual([
			own.paragraph,
		]);
		await expect(
			app.run("memory.pages.showAgain", { paragraph: "nothing" }),
		).rejects.toThrow("NOT_FOUND");
	});
});

describe("taking a paragraph off", () => {
	test("Delete in the history takes it off, Show again brings it back, an older wording does neither", async () => {
		const own = write(project("shed"), "The shed is green.");
		const gone = await app.run<MemoryPageView>("memory.pages.remove", {
			paragraph: own.paragraph,
		});
		expect(gone.removed).toEqual([own.paragraph]);
		expect(referencesIn(readBlocks(parts().store, own.noteId))).toEqual([]);
		const history = await app.get<MemoryPageChange[]>("memory.pages.history", {
			page: own.page,
		});
		expect(history[0]).toMatchObject({
			current: false,
			gone: { by: "you", how: "removed", at: expect.any(Number) },
		});
		await expect(
			app.run("memory.pages.restoreVersion", {
				paragraph: own.paragraph,
				n: 1,
			}),
		).rejects.toThrow("Show again");
		const back = await app.run<MemoryPageView>("memory.pages.showAgain", {
			paragraph: own.paragraph,
		});
		expect(back.removed).toEqual([]);
		expect(referencesIn(readBlocks(parts().store, own.noteId))).toEqual([
			own.paragraph,
		]);
		await expect(
			app.run("memory.pages.remove", { paragraph: "nothing" }),
		).rejects.toThrow("NOT_FOUND");
		expect(
			app.h.db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action === "memory.pages.remove")
				.map((r) => r.target),
		).toEqual([own.paragraph]);
	});

	test("the export leaves out what the owner took off, and says what they made theirs", async () => {
		const shed = project("shed");
		const off = write(shed, "The shed is painted green.");
		const theirs = write(shed, "The shed door sticks.");
		const window = write(shed, "The shed has one window.");
		await app.run("memory.pages.remove", { paragraph: off.paragraph });
		const p = parts();
		createDocEditor({ store: p.store, live: () => undefined }).edit(
			theirs.noteId,
			(content) => content.delete(0, content.length),
		);
		appendBlocks(p.store, theirs.noteId, [
			{
				type: "p",
				from: theirs.paragraph,
				children: [{ text: "my own words on the door" }],
			},
			// the one they left where it was
			{
				type: "memory_paragraph",
				paragraph: window.paragraph,
				children: [{ text: "" }],
			},
		]);
		await app.confirm();
		const { url } = await app.run<{ url: string }>("memory.storage.export", {});
		const res = await app.h.app.inject({
			url,
			headers: { cookie: app.session.cookie, referer: "https://neo.test/" },
		});
		const file = join(dir, "export.zip");
		await writeFile(file, res.rawPayload);
		const read = JSON.parse(
			(
				await promisify(execFile)("/usr/bin/unzip", [
					"-p",
					file,
					"memory/pages.json",
				])
			).stdout,
		) as {
			pages: { paragraphs: { text: string; takenOver?: boolean }[] }[];
		};
		expect(
			read.pages[0]?.paragraphs.map((x) => [x.text, x.takenOver ?? false]),
		).toEqual([
			["The shed door sticks.", true],
			["The shed has one window.", false],
		]);
	});
});

describe("writing", () => {
	const settings = (more: Partial<MemoryPageSettings> = {}) =>
		MemoryPageSettings.parse(more);
	const status = () => app.get<MemoryWritingStatus>("memory.writing.status");

	test("off at first; switching on, a higher limit and sending more ask for the password", async () => {
		expect(await app.get("memory.writing.get")).toEqual(settings());
		const asks = /Confirm with your password/;
		await expect(
			app.run("memory.writing.set", settings({ on: true })),
		).rejects.toThrow(asks);
		await app.confirm();
		await app.run("memory.writing.set", settings({ on: true }));
		// less needs no password, more does
		app.h.clock.now += 3_600_000;
		await app.run(
			"memory.writing.set",
			settings({ on: true, checkMine: false, limitUsd: 2 }),
		);
		await expect(
			app.run("memory.writing.set", settings({ on: true, limitUsd: 2 })),
		).rejects.toThrow(asks);
		await expect(
			app.run(
				"memory.writing.set",
				settings({ on: true, checkMine: false, limitUsd: 9 }),
			),
		).rejects.toThrow(asks);
		await app.run("memory.writing.set", settings({ limitUsd: 2 }));
		expect(await app.get("memory.writing.get")).toEqual(
			settings({ limitUsd: 2 }),
		);
		const written = app.h.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action.startsWith("memory.writing"));
		expect(written.map((r) => r.target)).toEqual(["on", "on", "off"]);
	});

	test("status: the key, the last run and what this month and the last one cost", async () => {
		const usage = createUsage(app.h.db, clock);
		const now = app.h.clock.now;
		const month = (back: number) => {
			const at = new Date(now);
			return Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - back, 15);
		};
		const spent = {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		};
		app.h.clock.now = month(1);
		usage.recordPages("claude-haiku-5-5", spent, "r0");
		app.h.clock.now = now;
		usage.recordPages("claude-haiku-5-5", spent, "r1");
		usage.recordPages("claude-haiku-5-5", spent, "r2");
		const got = await status();
		expect(got).toMatchObject({
			available: true,
			keyed: true,
			last: null,
			limitMicros: 5_000_000,
		});
		expect(got.spentMicros).toBeGreaterThan(0);
		expect(got.spentMicros).toBe(got.lastMonthMicros * 2);
		expect(got.resetsAt).toBeGreaterThan(now);
	});

	test("write now says what it did, and the runs are listed", async () => {
		expect(await app.run("memory.writing.runNow")).toEqual({ result: "off" });
		await app.confirm();
		await app.run("memory.writing.set", settings({ on: true }));
		expect(await app.run("memory.writing.runNow")).toEqual({
			result: "nothing",
		});
		app.h.db
			.insert(memoryRun)
			.values([
				{ id: "r1", state: "done", startedAt: 1, endedAt: 2, pages: 1 },
				{ id: "r2", state: "failed", startedAt: 3, reason: "limit" },
			])
			.run();
		const runs = await app.get<MemoryRun[]>("memory.writing.runs");
		expect(runs.map((r) => [r.id, r.state, r.reason])).toEqual([
			["r2", "failed", "limit"],
			["r1", "done", null],
		]);
		expect((await status()).last?.id).toBe("r2");
		app.h.db.delete(memoryRun).where(eq(memoryRun.id, "r2")).run();
	});
});

describe("the check's list", () => {
	test("is empty at first, and only what is there can be dismissed", async () => {
		expect(await app.get("memory.check.list")).toEqual([]);
		for (const call of ["memory.check.dismiss", "memory.check.right"])
			await expect(app.run(call, { id: "nothing" })).rejects.toThrow(
				"NOT_FOUND",
			);
	});
});

describe("the map", () => {
	test("projects, pages with their note, facts with their date and whether wrong", async () => {
		const shed = project("shed");
		const own = write(shed, "The shed is painted green.");
		const bad = fact(shed, "The shed is red.");
		await app.run("memory.facts.wrong", { ids: [bad.id] });
		const map = await app.get<MemoryMap>("memory.map", {
			kinds: ["project", "page", "fact"],
			old: true,
		});
		const node = (id: string) => map.nodes.find((n) => n.id === id);
		expect(node(own.page)).toMatchObject({ kind: "page", note: own.noteId });
		expect(node(own.fact.id)?.date).toEqual(expect.any(Number));
		expect(node(bad.id)).toMatchObject({ wrong: true });
		expect(node(shed)).toMatchObject({ kind: "project", label: "shed" });
	});
});

describe("the export", () => {
	test("holds the pages with their paragraphs; a deleted project is absent", async () => {
		const shed = project("shed");
		write(shed, "The shed is painted green.");
		const barn = project("barn");
		write(barn, "The barn roof is new.");
		await app.confirm();
		await app.run("memory.storage.delete", { by: "project", project: barn });
		await app.confirm();
		const { url } = await app.run<{ url: string }>("memory.storage.export", {});
		const res = await app.h.app.inject({
			url,
			headers: { cookie: app.session.cookie, referer: "https://neo.test/" },
		});
		expect(res.statusCode).toBe(200);
		const file = join(dir, "export.zip");
		await writeFile(file, res.rawPayload);
		const out = join(dir, "out");
		await promisify(execFile)("/usr/bin/unzip", ["-q", file, "-d", out]);
		const read = JSON.parse(
			await readFile(join(out, "memory", "pages.json"), "utf8"),
		) as { pages: { title: string; paragraphs: { text: string }[] }[] };
		expect(
			read.pages.map((p) => [p.title, p.paragraphs.map((x) => x.text)]),
		).toEqual([["shed", ["The shed is painted green."]]]);
		const all = await promisify(execFile)("/usr/bin/unzip", ["-p", file]);
		expect(all.stdout).not.toContain("barn roof");
	});
});

describe("with Notes switched off", () => {
	test("what was chosen for the pages still holds once Notes is on again", async () => {
		// over a database that is kept from one start to the next
		const restart = async (features: AppHarnessOptions["features"]) => {
			await app.h.close();
			app.h.db.$client.close();
			app = await startMemoryApp(join(dir, "memory"), {
				dbPath: join(dir, "neo.db"),
				features,
				appDeps: { dataKey },
			});
		};
		const withNotes: AppHarnessOptions["features"] = [
			"home",
			"memory",
			"gateway",
			"assistant",
			"notes",
		];
		await restart(withNotes);
		const shed = project("shed");
		const own = write(shed, "The shed is painted green.");
		const theirs = parts();
		createDocEditor({ store: theirs.store, live: () => undefined }).edit(
			own.noteId,
			(content) => content.delete(0, content.length),
		);
		appendBlocks(theirs.store, own.noteId, [
			{
				type: "p",
				from: own.paragraph,
				children: [{ text: "my own words on the shed" }],
			},
			{ type: "p", children: [{ text: "a line I wrote myself" }] },
		]);
		await restart(["home", "memory", "gateway", "assistant"]);
		await app.confirm();
		await app.run("memory.projects.forget", { project: shed, takenToo: true });
		await restart(withNotes);
		await app.h.app.listen({ port: 0, host: "127.0.0.1" });
		const left = () => JSON.stringify(readBlocks(parts().store, own.noteId));
		await expect.poll(left).not.toContain("my own words on the shed");
		expect(left()).toContain("a line I wrote myself");
	});

	test("there are no pages, and the map still shows projects and facts", async () => {
		await app.h.close();
		await start(["home", "memory", "gateway", "assistant"]);
		const shed = project("shed");
		const cited = fact(shed, "The shed is painted green.");
		expect(await app.get("memory.pages.list", {})).toEqual([]);
		expect(await app.get("memory.pages.section")).toBeNull();
		expect(await view({ page: "nothing" })).toBeNull();
		expect(await app.get("memory.writing.status")).toMatchObject({
			available: false,
		});
		expect(await app.get("memory.writing.status")).toMatchObject({
			mayBeStoredUntil: null,
		});
		await expect(
			app.run("memory.writing.set", MemoryPageSettings.parse({ on: true })),
		).rejects.toThrow("Notes");
		const map = await app.get<MemoryMap>("memory.map", {
			kinds: ["project", "fact"],
			old: false,
		});
		expect(map.nodes.map((n) => n.id).sort()).toEqual([shed, cited.id].sort());
	});
});
