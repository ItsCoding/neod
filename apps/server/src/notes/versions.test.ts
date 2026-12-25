// Page versions on the real app: two devices over the sync socket, the router, the Assistant's way in, and the housekeeping.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
	isTooDeepForVersion,
	NOTES_VERSIONS_DEFAULTS,
	NOTES_YJS_CONTENT_KEY,
} from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import {
	type Device,
	NOW,
	type RunningApp,
	readFixture,
	startApp,
} from "../../test/notes-today.js";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appRouter } from "../routers/index.js";
import { createAttachments } from "./attachments.js";
import { serializeBackup } from "./backup-format.js";
import type { NotesLive } from "./events.js";
import { createNoteContentSource } from "./readers.js";
import { keepSharedFiles } from "./version-files.js";
import { createVersionKeeper } from "./version-keeper.js";
import { canonicalContent, createNoteVersions } from "./versions.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const AUTHOR = { name: "Assistant", color: "#0ea5e9" };

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const p = (text: string) => ({ type: "p", children: [{ text }] });
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const texts = (content: unknown[]) =>
	(content as { children: { text?: string }[] }[]).map((b) =>
		b.children.map((c) => c.text ?? "").join(""),
	);

async function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const app = await startApp(db);
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	const versions = createNoteVersions({ db, clock: () => app.clock.now });
	const live = (app.app as unknown as { notesLive: NotesLive }).notesLive;
	const csrf = createCsrf(db, NOW);
	const session = app.session as NonNullable<RunningApp["session"]>;
	const make = (patch: Record<string, unknown> = {}) =>
		appRouter.createCaller({
			deps: {
				db,
				auth: app.auth,
				clock: () => app.clock.now,
				config: { origins: [], features: ["home", "notes"], version: "1" },
			},
			csrf,
			services: { notes: { ...app.service, versions, live } },
			session,
			ip: "127.0.0.1",
			network: "lan",
			csrfHeader: csrf.token(session.id),
			...patch,
		} as unknown as Context);
	const caller = make();

	/** A page as neod had it before: written straight into the store, with no version. */
	const seed = (blocks: unknown[], parentId: string | null = null) => {
		const page = app.store.create({ parentId, kind: "page", title: "P" });
		if (blocks.length > 0) {
			const doc = new Y.Doc();
			doc
				.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
				.applyDelta(slateNodesToInsertDelta(blocks as never) as never);
			app.store.appendUpdate(page.id, Y.encodeStateAsUpdate(doc));
			doc.destroy();
		}
		return page.id;
	};
	const stored = async (id: string) =>
		json((await createNoteContentSource(app.store).slateJson(id)) ?? []);
	const list = (noteId: string) => caller.notes.versions.list({ noteId });
	const contentsOf = async (noteId: string) =>
		Promise.all(
			(await list(noteId)).map(
				async (v) => (await caller.notes.versions.get({ id: v.id })).content,
			),
		);
	/** Waits until the server holds what `check` wants of the page. */
	const until = (id: string, check: (content: unknown[]) => void) =>
		vi.waitFor(async () => check(await stored(id)));
	const later = (minutes: number) => {
		app.clock.now += minutes * MINUTE;
	};
	return {
		db,
		app,
		live,
		versions,
		caller,
		make,
		session,
		seed,
		stored,
		list,
		contentsOf,
		until,
		later,
	};
}
type Env = Awaited<ReturnType<typeof setup>>;

const shown = (device: Device) =>
	json(yTextToSlateElement(device.content).children) as unknown[];
const block = (device: Device, index: number) =>
	(device.content.toDelta() as { insert: Y.XmlText }[])[index]
		?.insert as Y.XmlText;
const append = (content: Y.XmlText, blocks: unknown[]) =>
	content.applyDelta([
		...(content.length > 0 ? [{ retain: content.length }] : []),
		...slateNodesToInsertDelta(blocks as never),
	] as never);
const assistantReplaces = (env: Env, id: string, blocks: unknown[]) =>
	env.live.edit(id, AUTHOR, (content) => {
		content.applyDelta([
			...(content.length > 0 ? [{ delete: content.length }] : []),
			...slateNodesToInsertDelta(blocks as never),
		] as never);
	});

/** Types into the first block and waits for the server to have it. */
async function type(env: Env, id: string, device: Device, text: string) {
	const target = block(device, 0);
	target.insert(target.length, text);
	await env.until(id, (c) => expect(texts(c)[0]).toContain(text));
}

/** Makes every write of a version fail, as a full or broken database would. */
const breakVersions = (db: Db) => {
	for (const verb of ["insert", "update"])
		db.$client.exec(
			`create trigger broken_${verb} before ${verb} on note_version begin select raise(abort, 'no'); end`,
		);
};

describe("what is kept", () => {
	test("the state before the first edit, with the time and device of its last change", async () => {
		const env = await setup();
		const id = env.seed([p("as it was")]);
		const before = env.app.store.get(id)?.updatedAt;
		const device = await env.app.open(id);
		expect(await env.list(id)).toEqual([]);

		env.later(100);
		await type(env, id, device, " and more");

		const [version, ...rest] = await env.list(id);
		expect(rest).toEqual([]);
		expect(version).toMatchObject({ reason: "edit", name: null, at: before });
		expect(await env.contentsOf(id)).toEqual([[p("as it was")]]);
	});

	test("a version kept while the clock was far in the past stays when it is right again", async () => {
		const env = await setup();
		const id = env.seed([p("x")]);
		const right = env.app.clock.now;
		env.app.clock.now = Date.UTC(1971, 0, 1);
		const version = env.versions.save({
			noteId: id,
			at: env.app.clock.now,
			device: "",
			reason: "edit",
			json: canonicalContent([p("kept then")]),
		});
		env.app.clock.now = right;
		await env.versions.thin();
		await env.versions.thin();
		expect(env.versions.get(version)).toBeDefined();
	});

	test("'last changed' is the content's time also after a rename and a restart", async () => {
		const env = await setup();
		const id = env.seed([p("a")]);
		const device = await env.app.open(id);
		await type(env, id, device, "b");
		const changedAt = env.app.clock.now;
		env.later(100);
		await env.caller.notes.rename({ id, title: "Renamed" });
		const kept = await env.caller.notes.versions.keepNow({
			noteId: id,
			name: "now",
		});
		expect(kept.at).toBe(changedAt);
		// As the server after a restart: it remembers nothing of the page.
		const keeper = createVersionKeeper({
			versions: createNoteVersions({
				db: env.db,
				clock: () => env.app.clock.now,
			}),
			store: env.app.store,
			onError: () => {},
		});
		const last = keeper.page(id, new Y.Doc()).last();
		expect(last.at).toBe(changedAt);
		expect(last.device).not.toBe("");
	});

	test("opening a page keeps nothing", async () => {
		const env = await setup();
		const id = env.seed([p("untouched")]);
		const device = await env.app.open(id);
		await env.app.open(id);
		await device.cut();
		await env.app.open(id, device.doc);
		await new Promise((r) => setTimeout(r, 100));
		expect(await env.list(id)).toEqual([]);
	});

	test("one version per interval while somebody types", async () => {
		const env = await setup();
		const id = env.seed([p("a")]);
		const device = await env.app.open(id);
		await type(env, id, device, "b");
		env.later(1);
		await type(env, id, device, "c");
		env.later(5);
		await type(env, id, device, "d");
		expect(await env.list(id)).toHaveLength(1);
		env.later(5);
		const lastChange = env.app.store.get(id)?.updatedAt;
		await type(env, id, device, "e");
		const list = await env.list(id);
		expect(list).toHaveLength(2);
		expect(list[0]).toMatchObject({ at: lastChange, reason: "edit" });
		expect(list[0]?.device).not.toBeNull();
		expect((await env.contentsOf(id)).map(texts)).toEqual([["abcd"], ["a"]]);
	});

	test("the version has the same form as the page in the JSON backup", async () => {
		const env = await setup();
		const fixture = readFixture().pages.blocks as { content: unknown[] };
		const id = env.seed(fixture.content);
		await env.caller.notes.versions.keepNow({ noteId: id, name: "all of it" });
		const [content] = await env.contentsOf(id);
		expect(content).toEqual(fixture.content);
		const backup = serializeBackup({
			id,
			title: "",
			parentId: null,
			ancestors: [],
			tags: [],
			createdAt: null,
			updatedAt: null,
			trashedAt: null,
			content: (await createNoteContentSource(env.app.store).slateJson(
				id,
			)) as unknown[],
			files: [],
		});
		expect(backup).toContain(`"content":${canonicalContent(content as [])},`);
	});

	test("a large deletion keeps the state before, also between two intervals; a small one does not", async () => {
		const env = await setup();
		const long = "word ".repeat(100);
		const id = env.seed([p("title"), p(long), p("end")]);
		const device = await env.app.open(id);
		await type(env, id, device, "!");
		expect(await env.list(id)).toHaveLength(1);

		env.later(1);
		block(device, 1).delete(0, 100);
		await env.until(id, (c) => expect(texts(c)[1]).toHaveLength(400));
		expect(await env.list(id)).toHaveLength(1);

		block(device, 1).delete(0, 300);
		await env.until(id, (c) => expect(texts(c)[1]).toHaveLength(100));
		const list = await env.list(id);
		expect(list.map((v) => v.reason)).toEqual(["deletion", "edit"]);
		expect(texts((await env.contentsOf(id))[0] as [])[1]).toHaveLength(400);
	});

	test("ten blocks that go are a large deletion, however short", async () => {
		const env = await setup();
		const id = env.seed(Array.from({ length: 15 }, (_, i) => p(`${i}`)));
		const device = await env.app.open(id);
		await type(env, id, device, "!");
		env.later(1);
		device.content.delete(1, 12);
		await env.until(id, (c) => expect(c).toHaveLength(3));
		const list = await env.list(id);
		expect(list.map((v) => v.reason)).toEqual(["deletion", "edit"]);
		expect((await env.contentsOf(id))[0]).toHaveLength(15);
	});

	test("a device that comes back with its whole delete history is not a large deletion; what it really deleted offline is", async () => {
		const env = await setup();
		const id = env.seed([p("x".repeat(3000)), p("y".repeat(3000)), p("z")]);
		const desk = await env.app.open(id);
		const phone = await env.app.open(id);
		block(desk, 0).delete(0, 2900);
		await env.until(id, (c) => expect(texts(c)[0]).toHaveLength(100));
		await vi.waitFor(() => expect(texts(shown(phone))[0]).toHaveLength(100));
		const kept = await env.list(id);

		await phone.cut();
		block(phone, 2).insert(0, "offline ");
		env.later(1);
		const back = await env.app.open(id, phone.doc);
		await env.until(id, (c) => expect(texts(c)[2]).toBe("offline z"));
		expect(await env.list(id)).toEqual(kept);

		await back.cut();
		block(phone, 1).delete(0, 2900);
		await env.app.open(id, phone.doc);
		await env.until(id, (c) => expect(texts(c)[1]).toHaveLength(100));
		const list = await env.list(id);
		expect(list).toHaveLength(kept.length + 1);
		expect(list[0]?.reason).toBe("deletion");
		expect(texts((await env.contentsOf(id))[0] as [])[1]).toHaveLength(3000);
	});

	test("a line that goes with text the removing device never had is kept first", async () => {
		const env = await setup();
		const id = env.seed([p("title"), p("shopping"), p("end")]);
		const desk = await env.app.open(id);
		const phone = await env.app.open(id);
		const line = block(desk, 1);
		line.insert(line.length, " list");
		await vi.waitFor(() =>
			expect(texts(shown(phone))[1]).toBe("shopping list"),
		);
		await phone.cut();
		line.insert(line.length, ": bread");
		await env.until(id, (c) =>
			expect(texts(c)[1]).toBe("shopping list: bread"),
		);
		const kept = await env.list(id);

		env.later(1);
		phone.content.delete(1, 1);
		await env.app.open(id, phone.doc);
		await env.until(id, (c) => expect(c).toHaveLength(2));
		const list = await env.list(id);
		expect(list).toHaveLength(kept.length + 1);
		expect(list[0]?.reason).toBe("deletion");
		expect(texts((await env.contentsOf(id))[0] as [])[1]).toBe(
			"shopping list: bread",
		);
	});

	test("a line that somebody wrote into while its removal was not taken is kept first, though the removing device has seen it since", async () => {
		const env = await setup();
		const id = env.seed([p("title"), p("shopping"), p("end")]);
		const desk = await env.app.open(id);
		const phone = await env.app.open(id);
		await vi.waitFor(() => expect(texts(shown(phone))[1]).toBe("shopping"));
		await phone.cut();
		phone.content.delete(1, 1);
		const line = block(desk, 1);
		line.insert(line.length, ": bread");
		await env.until(id, (c) => expect(texts(c)[1]).toBe("shopping: bread"));
		const kept = await env.list(id);
		// the phone hears of it while its removal waits: in a line it has removed
		Y.applyUpdate(phone.doc, Y.encodeStateAsUpdate(desk.doc));
		env.later(1);
		await env.app.open(id, phone.doc);
		await env.until(id, (c) => expect(c).toHaveLength(2));
		const list = await env.list(id);
		expect(list).toHaveLength(kept.length + 1);
		expect(list[0]?.reason).toBe("deletion");
		expect(texts((await env.contentsOf(id))[0] as [])[1]).toBe(
			"shopping: bread",
		);
	});

	test("a line inside a tab that goes with text the removing device never had is kept first", async () => {
		const env = await setup();
		const tabs = {
			type: "tabs",
			children: [{ type: "tab", children: [p("shopping"), p("other")] }],
		};
		const id = env.seed([p("title"), tabs as never, p("end")]);
		const desk = await env.app.open(id);
		const phone = await env.app.open(id);
		await vi.waitFor(() => expect(shown(phone)).toHaveLength(3));
		await phone.cut();
		const tab = block(desk, 1).toDelta()[0].insert as Y.XmlText;
		const line = tab.toDelta()[0].insert as Y.XmlText;
		line.insert(line.length, ": bread");
		await env.until(id, (c) => expect(JSON.stringify(c)).toContain(": bread"));
		const kept = await env.list(id);
		env.later(1);
		(block(phone, 1).toDelta()[0].insert as Y.XmlText).delete(0, 1);
		await env.app.open(id, phone.doc);
		await env.until(id, (c) =>
			expect(JSON.stringify(c)).not.toContain("shopping"),
		);
		const list = await env.list(id);
		expect(list).toHaveLength(kept.length + 1);
		expect(list[0]?.reason).toBe("deletion");
		expect(JSON.stringify((await env.contentsOf(id))[0])).toContain(
			"shopping: bread",
		);
	});

	test("a line that goes as the removing device saw it keeps nothing more", async () => {
		const env = await setup();
		const id = env.seed([p("title"), p("shopping"), p("end")]);
		const desk = await env.app.open(id);
		await type(env, id, desk, "!");
		const kept = await env.list(id);
		env.later(1);
		block(desk, 1).insert(0, "my ");
		desk.content.delete(1, 1);
		await env.until(id, (c) => expect(c).toHaveLength(2));
		expect(await env.list(id)).toEqual(kept);
	});

	test("the Assistant: what it removes is kept first, what it only adds goes by the interval", async () => {
		const env = await setup();
		const id = env.seed([p("mine")]);
		env.live.edit(id, AUTHOR, (c) => append(c, [p("added")]));
		expect((await env.list(id)).map((v) => v.reason)).toEqual(["edit"]);
		env.later(1);
		env.live.edit(id, AUTHOR, (c) => append(c, [p("added again")]));
		expect(await env.list(id)).toHaveLength(1);

		assistantReplaces(env, id, [p("its own")]);
		const list = await env.list(id);
		expect(list.map((v) => v.reason)).toEqual(["ai", "edit"]);
		expect(list[0]?.device).toBe("Assistant");
		expect(texts((await env.contentsOf(id))[0] as [])).toEqual([
			"mine",
			"added",
			"added again",
		]);
	});

	test("a version store that fails stops no edit", async () => {
		const env = await setup();
		const id = env.seed([p("x".repeat(500))]);
		const desk = await env.app.open(id);
		const phone = await env.app.open(id);
		breakVersions(env.db);
		await type(env, id, desk, " typed");
		block(desk, 0).delete(0, 400);
		await env.until(id, (c) => expect(texts(c)[0]).toHaveLength(106));
		assistantReplaces(env, id, [p("the Assistant")]);
		await env.until(id, (c) => expect(texts(c)).toEqual(["the Assistant"]));
		await vi.waitFor(() =>
			expect(texts(shown(phone))).toEqual(["the Assistant"]),
		);
		expect(await env.list(id)).toEqual([]);
	});

	test("nor does a database without the tables", async () => {
		const env = await setup();
		const id = env.seed([p("a")]);
		const device = await env.app.open(id);
		env.db.$client.exec("drop table note_version; drop table note_last_edit");
		await type(env, id, device, "b");
	});
});

describe("restore", () => {
	/** A page whose version "three blocks" differs from it in the middle block. */
	async function changed() {
		const env = await setup();
		const id = env.seed([p("top"), p("middle, old"), p("bottom")]);
		const { id: old } = await env.caller.notes.versions.keepNow({
			noteId: id,
			name: "before",
		});
		const desk = await env.app.open(id);
		block(desk, 1).delete(0, block(desk, 1).length);
		block(desk, 1).insert(0, "middle, new");
		await env.until(id, (c) => expect(texts(c)[1]).toBe("middle, new"));
		return { env, id, old, desk };
	}

	test("brings the version back as one edit, and the kept copy undoes it", async () => {
		const { env, id, old, desk } = await changed();
		const before = await env.stored(id);
		const { keptId } = await env.caller.notes.versions.restore({ id: old });
		const want = [p("top"), p("middle, old"), p("bottom")];
		expect(await env.stored(id)).toEqual(want);
		await vi.waitFor(() => expect(shown(desk)).toEqual(want));
		expect(
			(await env.caller.notes.versions.get({ id: keptId as string })).content,
		).toEqual(before);

		await env.caller.notes.versions.restore({ id: keptId as string });
		expect(await env.stored(id)).toEqual(before);
		await vi.waitFor(() => expect(shown(desk)).toEqual(before));
	});

	test("a device that types in an untouched block keeps its text", async () => {
		const { env, id, old, desk } = await changed();
		const phone = await env.app.open(id);
		await desk.cut();
		block(desk, 0).insert(0, "offline ");
		block(phone, 2).insert(0, "typing ");
		await env.caller.notes.versions.restore({ id: old });
		block(phone, 2).insert(0, "still ");
		await env.app.open(id, desk.doc);
		const want = ["offline top", "middle, old", "still typing bottom"];
		await env.until(id, (c) => expect(texts(c)).toEqual(want));
		await vi.waitFor(() => {
			expect(texts(shown(phone))).toEqual(want);
			expect(texts(shown(desk))).toEqual(want);
		});
	});

	test("typing in a block that the restore changes is on the page after the merge, also after days offline", async () => {
		const { env, id, old, desk } = await changed();
		const phone = await env.app.open(id);
		await type(env, id, desk, ".");
		block(phone, 1).insert(0, "arrived ");
		await env.until(id, (c) => expect(texts(c)[1]).toBe("arrived middle, new"));
		await desk.cut();
		// typed on a device that has not heard of the restore, which happens days later
		block(desk, 1).insert(0, "late ");
		env.live.edit(id, AUTHOR, (c) => append(c, [p("meanwhile")]));
		const { keptId } = await env.caller.notes.versions.restore({ id: old });
		env.app.clock.now += 3 * DAY;
		await env.app.open(id, desk.doc);
		const want = ["top", "late middle, old", "bottom"];
		await env.until(id, (c) => expect(texts(c)).toEqual(want));
		await vi.waitFor(() => {
			expect(texts(shown(phone))).toEqual(want);
			expect(texts(shown(desk))).toEqual(want);
		});
		expect(env.versions.content(keptId as string).length).toBe(4);
	});

	// A restore is the owner's own doing, from this very screen: nobody else came into the page.
	test("shows nobody in the open page, unlike a change by the Assistant", async () => {
		const { env, id, old, desk } = await changed();
		await env.caller.notes.versions.restore({ id: old });
		await vi.waitFor(() => expect(texts(shown(desk))[1]).toBe("middle, old"));
		env.live.edit(id, AUTHOR, (c) => append(c, [p("added")]));
		await vi.waitFor(() => expect(desk.seen).toContain("Assistant"));
		expect(desk.seen).not.toContain("Restore");
	});

	test("does not happen when the safety copy cannot be saved", async () => {
		const { env, id, old, desk } = await changed();
		const before = await env.stored(id);
		breakVersions(env.db);
		await expect(
			env.caller.notes.versions.restore({ id: old }),
		).rejects.toThrow();
		expect(await env.stored(id)).toEqual(before);
		expect(shown(desk)).toEqual(before);
	});

	test("brings back a page with every block and mark exactly, after it was emptied", async () => {
		const env = await setup();
		const fixture = readFixture().pages.blocks as { content: unknown[] };
		const id = env.seed(fixture.content);
		assistantReplaces(env, id, [p("gone")]);
		const [kept] = await env.list(id);
		await env.caller.notes.versions.restore({ id: kept?.id as string });
		expect(await env.stored(id)).toEqual(fixture.content);
	});

	test("an old state of a page nobody touched for two years is not thinned away at once", async () => {
		const env = await setup();
		const id = env.seed([p("old and dear")]);
		env.app.clock.now += 800 * DAY;
		assistantReplaces(env, id, [p("new")]);
		await env.versions.thin();
		await env.versions.thin();
		// read directly: the session of the router ended with the two years
		expect(
			env.versions.list(id).map((v) => texts(env.versions.content(v.id))),
		).toEqual([["old and dear"]]);
	});
});

/** What a page without anything to see can consist of. */
const NOTHING = [
	["never written on", []],
	["an empty paragraph", [p("")]],
	[
		"only spaces and empty lines",
		[p("  "), p(""), { type: "h2", children: [{ text: "" }] }],
	],
] as const;

describe("a page without visible content", () => {
	test.each(NOTHING)("is no version: %s", async (_name, blocks) => {
		const env = await setup();
		const id = env.seed([...blocks]);
		await expect(
			env.caller.notes.versions.keepNow({ noteId: id, name: "x" }),
		).rejects.toThrow("nothing on this page");
		const device = await env.app.open(id);
		env.later(100);
		append(device.content, [p("first words")]);
		await env.until(id, (c) => expect(texts(c)).toContain("first words"));
		expect(await env.list(id)).toEqual([]);
	});

	test.each([
		["a divider", { type: "hr", children: [{ text: "" }] }],
		[
			"an empty table",
			{
				type: "table",
				children: [
					{ type: "tr", children: [{ type: "td", children: [p("")] }] },
				],
			},
		],
		[
			"an empty to-do",
			{ type: "p", indent: 1, listStyleType: "todo", children: [{ text: "" }] },
		],
	])("but %s is something to see", async (_name, element) => {
		const env = await setup();
		const id = env.seed([element]);
		const device = await env.app.open(id);
		env.later(100);
		append(device.content, [p("words")]);
		await env.until(id, (c) => expect(texts(c)).toContain("words"));
		expect(await env.list(id)).toHaveLength(1);
	});

	/** The page takes text in its first block, as the editor types it. */
	async function typable(env: Env, id: string) {
		const device = await env.app.open(id);
		expect(shown(device)).toMatchObject([{ type: "p" }]);
		await type(env, id, device, "typed after");
		return device;
	}

	test("a restore onto an empty page, and the undo of it, leave a page to type in", async () => {
		const env = await setup();
		const full = env.seed([p("full")]);
		const { id: version } = await env.caller.notes.versions.keepNow({
			noteId: full,
			name: "full",
		});
		const fresh = env.app.store.create({
			parentId: null,
			kind: "page",
			title: "Fresh",
		}).id;
		// The same content, kept for the empty page, as a restore of it would find it.
		const kept = env.versions.save({
			noteId: fresh,
			at: NOW,
			device: "",
			reason: "edit",
			json: canonicalContent(env.versions.content(version)),
		});
		const { keptId } = await env.caller.notes.versions.restore({ id: kept });
		expect(await env.stored(fresh)).toEqual([p("full")]);
		// a page with nothing on it is not kept, so there is nothing to undo with
		expect(keptId).toBeNull();
		await env.caller.notes.versions.restore({
			id: env.versions.save({
				noteId: fresh,
				at: NOW,
				device: "",
				reason: "edit",
				json: canonicalContent([{ text: "" }]),
			}),
		});
		await typable(env, fresh);
		expect(texts(await env.stored(fresh))).toEqual(["typed after"]);
	});

	test.each(NOTHING)(
		"restoring a version that holds %s gives a page to type in",
		async (_name, blocks) => {
			const env = await setup();
			const id = env.seed([p("something")]);
			const version = env.versions.save({
				noteId: id,
				at: NOW,
				device: "",
				reason: "edit",
				json: canonicalContent(blocks.length > 0 ? blocks : [{ text: "" }]),
			});
			await env.caller.notes.versions.restore({ id: version });
			const device = await env.app.open(id);
			expect(shown(device)[0]).toHaveProperty("type");
			await type(env, id, device, "typed");
		},
	);
});

describe("the router", () => {
	test("name, unname, keep now, count and settings", async () => {
		const env = await setup();
		const folder = env.app.store.create({
			parentId: null,
			kind: "folder",
			title: "F",
		}).id;
		const id = env.seed([p("one")], folder);
		const other = env.seed([p("two")]);
		const kept = await env.caller.notes.versions.keepNow({
			noteId: id,
			name: "first",
		});
		expect(kept).toMatchObject({ name: "first", noteId: id });
		// the same content again keeps both names
		await env.caller.notes.versions.keepNow({ noteId: id, name: "again" });
		await env.caller.notes.versions.keepNow({ noteId: other, name: "x" });
		expect((await env.list(id)).map((v) => v.name).sort()).toEqual([
			"again",
			"first",
		]);
		expect(await env.caller.notes.versions.count({ noteId: folder })).toEqual({
			count: 2,
			named: 2,
		});

		await env.caller.notes.versions.unname({ id: kept.id });
		await env.caller.notes.versions.keep({ id: kept.id, name: "renamed" });
		expect((await env.list(id)).map((v) => v.name).sort()).toEqual([
			"again",
			"renamed",
		]);

		const state = await env.caller.notes.versions.settings.get();
		expect(state).toMatchObject({
			settings: NOTES_VERSIONS_DEFAULTS,
			versions: 3,
			pages: 2,
			named: 3,
		});
		expect(state.bytes).toBeGreaterThan(0);
		const next = { ...NOTES_VERSIONS_DEFAULTS, everyMinutes: 1 };
		await env.caller.notes.versions.settings.set(next);
		expect((await env.caller.notes.versions.settings.get()).settings).toEqual(
			next,
		);
		const device = await env.app.open(id);
		await type(env, id, device, "a");
		env.later(2);
		await type(env, id, device, "b");
		expect(await env.list(id)).toHaveLength(3);

		const audit = JSON.stringify(
			env.db.$client
				.prepare("select * from audit where action like 'notes.versions.%'")
				.all(),
		);
		expect(audit).toContain("notes.versions.keep");
		expect(audit).toContain("notes.versions.settings");
		expect(audit).not.toMatch(/first|again|renamed/);
	});

	test("a page in the trash shows its versions and takes no change", async () => {
		const env = await setup();
		const id = env.seed([p("one")]);
		const v = await env.caller.notes.versions.keepNow({
			noteId: id,
			name: "n",
		});
		await env.caller.notes.trash({ id });
		const api = env.caller.notes.versions;
		expect(await api.list({ noteId: id })).toHaveLength(1);
		expect((await api.get({ id: v.id })).content).toEqual([p("one")]);
		for (const call of [
			() => api.keep({ id: v.id, name: "m" }),
			() => api.unname({ id: v.id }),
			() => api.keepNow({ noteId: id, name: "m" }),
			() => api.restore({ id: v.id }),
		])
			await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect((await api.list({ noteId: id }))[0]?.name).toBe("n");
	});

	test("who may call: a session for all of it, the CSRF token for changes, view or change by the access map", async () => {
		const env = await setup();
		const id = env.seed([p("one")]);
		const v = await env.caller.notes.versions.keepNow({
			noteId: id,
			name: "n",
		});
		const calls = (c: Env["caller"]) => {
			const api = c.notes.versions;
			return {
				view: {
					list: () => api.list({ noteId: id }),
					get: () => api.get({ id: v.id }),
					count: () => api.count({ noteId: id }),
					"settings.get": () => api.settings.get(),
				},
				change: {
					keep: () => api.keep({ id: v.id, name: "x" }),
					unname: () => api.unname({ id: v.id }),
					keepNow: () => api.keepNow({ noteId: id, name: "x" }),
					restore: () => api.restore({ id: v.id }),
					"settings.set": () => api.settings.set(NOTES_VERSIONS_DEFAULTS),
				},
			};
		};
		const anonymous = calls(env.make({ session: null }));
		for (const call of Object.values({
			...anonymous.view,
			...anonymous.change,
		}))
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		const noCsrf = calls(env.make({ csrfHeader: undefined }));
		for (const call of Object.values(noCsrf.change))
			await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		for (const call of Object.values(noCsrf.view)) await call();

		const paths = Object.keys(
			(appRouter as unknown as { _def: { procedures: object } })._def
				.procedures,
		).filter((path) => path.startsWith("notes.versions."));
		const names = calls(env.caller);
		expect(paths.sort()).toEqual(
			[...Object.keys(names.view), ...Object.keys(names.change)]
				.map((n) => `notes.versions.${n}`)
				.sort(),
		);
		for (const [kind, group] of Object.entries(names))
			for (const name of Object.keys(group)) {
				const path = `notes.versions.${name}`;
				expect(appOfProcedure(path)).toBe("notes");
				expect(
					kindOfProcedure(path, kind === "view" ? "query" : "mutation"),
				).toBe(kind);
			}
	});

	test("deleting a page for good takes its versions", async () => {
		const env = await setup();
		const id = env.seed([p("one")]);
		await env.caller.notes.versions.keepNow({ noteId: id, name: "n" });
		await env.caller.notes.trash({ id });
		await env.caller.notes.deleteForever({ id });
		expect(
			env.db.$client.prepare("select count(*) from note_version").pluck().get(),
		).toBe(0);
	});
});

test("what is too deep to keep is what the web says it is", () => {
	for (let levels = 60; levels < 70; levels += 1) {
		let node: unknown = { text: "deep" };
		for (let i = 0; i < levels; i += 1) node = { type: "p", children: [node] };
		let refused = false;
		try {
			canonicalContent([node]);
		} catch {
			refused = true;
		}
		expect(isTooDeepForVersion([node]), `${levels}`).toBe(refused);
	}
});

describe("a picture that two pages use", () => {
	const PNG = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		Buffer.alloc(64),
	]);
	const picture = (url: string) => ({
		type: "img",
		url,
		children: [{ text: "" }],
	});

	async function withFiles() {
		const env = await setup();
		const dir = mkdtempSync(join(tmpdir(), "neo-versions-files-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const attachments = createAttachments({
			db: env.db,
			clock: () => env.app.clock.now,
			root: async () => ({ kind: "local", root: dir }),
		});
		const notes = env.make({
			services: {
				notes: {
					...env.app.service,
					versions: env.versions,
					live: env.live,
					files: { attachments },
				},
			},
		}).notes;
		/** A page with a picture uploaded into it. */
		const owner = async () => {
			const id = env.seed([p("x")]);
			const info = await attachments.store({
				noteId: id,
				name: "a.png",
				size: PNG.length,
				stream: Readable.from([PNG]),
			});
			env.live.edit(id, AUTHOR, (c) => append(c, [picture(info.url)]));
			return { id, info };
		};
		const remove = async (id: string) => {
			await notes.trash({ id });
			await notes.deleteForever({ id });
		};
		const ownerOf = (fileId: string) =>
			env.db.$client
				.prepare("select note_id from note_file where id = ?")
				.pluck()
				.get(fileId);
		return { env, notes, attachments, owner, remove, ownerOf };
	}

	test("goes to the other page when its own is deleted for good", async () => {
		const t = await withFiles();
		const { id, info } = await t.owner();
		const other = t.env.seed([picture(info.url)]);
		await t.remove(id);
		expect(t.ownerOf(info.fileId)).toBe(other);
		(await t.attachments.open(info.fileId)).stream.destroy();
		await t.remove(other);
		expect(t.ownerOf(info.fileId)).toBeUndefined();
	});

	test("goes to a page that is in the trash", async () => {
		const t = await withFiles();
		const { id, info } = await t.owner();
		const other = t.env.seed([picture(info.url)]);
		await t.notes.trash({ id: other });
		await t.remove(id);
		expect(t.ownerOf(info.fileId)).toBe(other);
	});

	test("goes to a page of which only a version still has it", async () => {
		const t = await withFiles();
		const { id, info } = await t.owner();
		const other = t.env.seed([picture(info.url)]);
		assistantReplaces(t.env, other, [p("without it")]);
		await t.remove(id);
		expect(t.ownerOf(info.fileId)).toBe(other);
	});

	test("goes when only the deleted folder's own pages use it", async () => {
		const t = await withFiles();
		const { id, info } = await t.owner();
		await t.remove(id);
		expect(t.ownerOf(info.fileId)).toBeUndefined();
	});

	test("lets the server do other things between the pages it looks through", async () => {
		const t = await withFiles();
		const { id } = await t.owner();
		t.env.seed([p("one")]);
		t.env.seed([p("two")]);
		let between = false;
		setImmediate(() => {
			between = true;
		});
		await keepSharedFiles(
			{ db: t.env.db, store: t.env.app.store },
			new Set([id]),
			new Set([id]),
		);
		expect(between).toBe(true);
	});

	test("asks for the changes of one page at a time, not of all pages", async () => {
		const t = await withFiles();
		const { id } = await t.owner();
		t.env.seed([p("one")]);
		t.env.seed([p("two")]);
		const asked = vi.spyOn(t.env.db.$client, "prepare");
		await keepSharedFiles(
			{ db: t.env.db, store: t.env.app.store },
			new Set([id]),
			new Set([id]),
		);
		const numbers = asked.mock.calls
			.map(([sql]) => sql)
			.filter((sql) => /from "note_(update|snapshot)"/.test(sql));
		expect(numbers.length).toBeGreaterThan(0);
		expect(numbers.filter((sql) => !sql.includes("where"))).toEqual([]);
		asked.mockRestore();
	});

	test("sees a picture that came into a page after that page was looked through", async () => {
		const t = await withFiles();
		const { id, info } = await t.owner();
		const early = t.env.seed([p("one")]);
		const late = t.env.seed([p("two")]);
		const { store } = t.env.app;
		let pasted = false;
		await keepSharedFiles(
			{
				db: t.env.db,
				store: {
					...store,
					loadDoc: (page) => {
						if (page === late && !pasted) {
							pasted = true;
							setImmediate(() =>
								t.env.live.edit(early, AUTHOR, (c) =>
									append(c, [picture(info.url)]),
								),
							);
						}
						return store.loadDoc(page);
					},
				},
			},
			new Set([id]),
			new Set([id]),
		);
		expect(t.ownerOf(info.fileId)).toBe(early);
	});

	test("stays, and the page too, when another page cannot be checked", async () => {
		const t = await withFiles();
		const { id, info } = await t.owner();
		const other = t.env.seed([p("y")]);
		t.env.db.$client.exec("drop table note_snapshot");
		await expect(t.remove(id)).rejects.toThrow();
		expect(t.ownerOf(info.fileId)).toBe(id);
		expect(t.env.app.store.get(other)).toBeDefined();
		expect(t.env.app.store.get(id)).toBeDefined();
	});
});

describe("thinning", () => {
	test("a clock that jumped costs at most a day per run", async () => {
		const env = await setup();
		const id = env.seed([p("0")]);
		const device = await env.app.open(id);
		// two versions a day for ten days
		for (let i = 1; i <= 20; i += 1) {
			env.later(12 * 60);
			await type(env, id, device, `.${i}`);
		}
		await env.versions.thin();
		const before = env.versions.list(id).length;
		expect(before).toBeGreaterThan(10);

		env.app.clock.now += 5000 * DAY;
		await env.versions.thin();
		const after = env.versions.list(id).length;
		expect(before - after).toBeLessThanOrEqual(2);
		expect(after).toBeGreaterThan(8);
	});

	const keep = (env: Env, noteId: string, text: string, more = {}) =>
		env.versions.save({
			noteId,
			at: env.app.clock.now,
			device: "",
			reason: "edit",
			json: canonicalContent([p(text)]),
			...more,
		});
	const texts1 = (env: Env, id: string) =>
		env.versions.list(id).map((v) => texts(env.versions.content(v.id))[0]);

	/** The hourly runs until thinning has caught up with the clock (it moves on by a day per run). */
	const thinAll = async (env: Env) => {
		for (let run = 0; run < 30; run += 1) await env.versions.thin();
	};

	test("a version that loses its name keeps its place in time and is not removed at once", async () => {
		const env = await setup();
		const id = env.seed([p("x")]);
		const named = keep(env, id, "morning", { name: "n" });
		env.later(60);
		keep(env, id, "evening");
		env.app.clock.now += 5 * DAY;
		env.versions.setName(named, null);
		await thinAll(env);
		expect(texts1(env, id).sort()).toEqual(["evening", "morning"]);
		env.app.clock.now += 2 * DAY;
		await thinAll(env);
		expect(texts1(env, id)).toEqual(["evening"]);
	});

	test("the newest version is still the newest after an older one lost its name", async () => {
		const env = await setup();
		const id = env.seed([p("x")]);
		const named = keep(env, id, "morning", { name: "n" });
		env.later(60);
		keep(env, id, "evening");
		env.later(60);
		env.versions.setName(named, null);
		keep(env, id, "evening");
		expect(env.versions.list(id)).toHaveLength(2);
	});

	test("a copy from before a restore that is already kept counts as one from before a restore", async () => {
		const env = await setup();
		const id = env.seed([p("x")]);
		keep(env, id, "same");
		keep(env, id, "same", { reason: "restore" });
		expect(env.versions.list(id)).toMatchObject([{ reason: "restore" }]);
		keep(env, id, "same");
		expect(env.versions.list(id)).toMatchObject([{ reason: "restore" }]);
	});

	test("keeps the state from before today's edits of a page long untouched", async () => {
		const env = await setup();
		const id = env.seed([p("x")]);
		keep(env, id, "a year old", { at: env.app.clock.now - 365 * DAY });
		env.later(10);
		keep(env, id, "ten past");
		env.app.clock.now += 3 * DAY;
		await thinAll(env);
		expect(texts1(env, id).sort()).toEqual(["a year old", "ten past"]);
	});

	test("goes on after a run with a clock far in the past", async () => {
		const env = await setup();
		const id = env.seed([p("x")]);
		const real = env.app.clock.now;
		keep(env, id, "one");
		env.later(60);
		keep(env, id, "two");
		env.app.clock.now = 1000;
		await env.versions.thin();
		env.app.clock.now = real + 500 * DAY;
		// a version of today, then the hourly runs
		keep(env, id, "three");
		for (let run = 0; run < 30; run += 1) await env.versions.thin();
		expect(texts1(env, id).sort()).toEqual(["three", "two"]);
	});
});
