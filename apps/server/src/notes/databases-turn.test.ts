import { readdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
// "Turn into to-do list": what the server does beside making the database. The page the list comes from gets a version,
// its files get copies of their own in the new pages, and an undo can put the database into the trash again.

import { Readable } from "node:stream";
import { describe, expect, test, vi } from "vitest";
import { cid, setup } from "../../test/notes-databases.js";
import { createNoteContentSource } from "./readers.js";

type T = Awaited<ReturnType<typeof setup>>;

const PNG = Buffer.from(
	"89504e470d0a1a0a0000000d4948445200000001000000010806000000",
	"hex",
);

/** A page in a folder, with a line of text. */
async function source(t: T) {
	const folder = await t.notes.create({
		parentId: null,
		kind: "folder",
		title: "Home",
	});
	const page = await t.notes.create({
		parentId: folder.id,
		kind: "page",
		title: "Frost",
	});
	await t.type(page.id, "Before the frost");
	return { folder, page };
}

const request = (more: Record<string, unknown> = {}) => ({
	parentId: null,
	title: "Errands",
	items: [{ title: "Water plants", done: false }],
	commandId: cid(),
	...more,
});

const contentOf = (t: T, pageId: string) =>
	createNoteContentSource(t.app.store).slateJson(pageId);

const stored = (t: T, noteId: string) =>
	t.db.$client
		.prepare("select id, stored_name from note_file where note_id = ?")
		.all(noteId) as { id: string; stored_name: string }[];

const trashed = (t: T, id: string) =>
	t.count("note", `id = '${id}' and trashed_at is not null`) === 1;

const onDisk = (t: T) => readdirSync(join(t.dir, "files"));

async function upload(t: T, noteId: string) {
	return t.attachments.store({
		noteId,
		name: "a.png",
		size: PNG.length,
		stream: Readable.from([PNG]),
	});
}

const picture = (url: string) => ({
	type: "img",
	url,
	children: [{ text: "" }],
});

describe("fromList from a page", () => {
	test("puts the database into the page's folder and keeps a version of the page", async () => {
		const t = await setup();
		const { folder, page } = await source(t);
		const made = await t.dbs.fromList(request({ source: page.id }));
		expect(await t.node(made.id)).toMatchObject({ parentId: folder.id });
		const versions = t.versions.list(page.id);
		expect(versions).toHaveLength(1);
		expect(versions[0]?.reason).toBe("deletion");
	});

	test("from the page of an entry goes beside the database it belongs to", async () => {
		const t = await setup();
		const { folder } = await source(t);
		const list = await t.make("todo", folder.id);
		const entry = await t.add(list, "one");
		const { pageId } = await t.dbs.openPage({ id: list, entryId: entry });
		await t.type(pageId, "text");
		const made = await t.dbs.fromList(request({ source: pageId }));
		expect(await t.node(made.id)).toMatchObject({ parentId: folder.id });
	});

	test("refuses a page in the trash, and makes nothing", async () => {
		const t = await setup();
		const { page } = await source(t);
		await t.notes.trash({ id: page.id });
		await expect(t.dbs.fromList(request({ source: page.id }))).rejects.toThrow(
			/trash/,
		);
		expect(t.count("note_database")).toBe(0);
		expect(t.count("note_version")).toBe(0);
	});

	test("after the database went to the trash, the same request makes a new one", async () => {
		const t = await setup();
		const sent = request();
		const made = await t.dbs.fromList(sent);
		await t.dbs.discardList({ id: made.id, stamp: made.stamp });
		const again = await t.dbs.fromList(sent);
		expect(again.id).not.toBe(made.id);
		expect(trashed(t, again.id)).toBe(false);
	});

	test("the same request gets the first list back only while nobody has changed it", async () => {
		const t = await setup();
		const sent = request();
		const made = await t.dbs.fromList(sent);
		expect((await t.dbs.fromList(sent)).id).toBe(made.id);
		await t.add(made.id, "written since");
		const again = await t.dbs.fromList(sent);
		expect(again.id).not.toBe(made.id);
		expect((await t.list(again.id)).entries).toHaveLength(1);
		// the changed one stays, and the new one is the one a further retry gets
		expect(trashed(t, made.id)).toBe(false);
		expect((await t.list(made.id)).entries).toHaveLength(2);
		expect((await t.dbs.fromList(sent)).id).toBe(again.id);
	});
});

describe("the files of a list", () => {
	const withFile = async (t: T) => {
		const { page } = await source(t);
		const file = await upload(t, page.id);
		const sent = request({
			source: page.id,
			items: [
				{ title: "one", done: false, content: [picture(file.url)] },
				{ title: "two", done: false, content: [picture(file.url)] },
			],
		});
		return { page, file, sent };
	};

	test("each new page gets a copy of its own, which the old page's end does not take", async () => {
		const t = await setup();
		const { page, file, sent } = await withFile(t);
		const made = await t.dbs.fromList(sent);
		const { entries } = await t.list(made.id);
		const urls: string[] = [];
		for (const entry of entries) {
			const pageId = entry.pageId as string;
			const content = (await contentOf(t, pageId)) as { url: string }[];
			const url = content[0]?.url as string;
			expect(url).not.toBe(file.url);
			const rows = stored(t, pageId);
			expect(rows).toHaveLength(1);
			expect(url).toContain(rows[0]?.id);
			urls.push(url);
		}
		expect(new Set(urls).size).toBe(2);
		expect(stored(t, page.id)).toHaveLength(1);

		await t.notes.trash({ id: page.id });
		await t.notes.deleteForever({ id: page.id });
		for (const entry of entries) {
			const [row] = stored(t, entry.pageId as string);
			const open = await t.attachments.open(row?.id as string);
			const chunks: Buffer[] = [];
			for await (const chunk of open.stream) chunks.push(chunk as Buffer);
			expect(Buffer.concat(chunks)).toEqual(PNG);
		}
	});

	test("copies without their rows yet count as an upload, so that the daily look leaves them", async () => {
		const t = await setup();
		const { file, sent } = await withFile(t);
		const copies = await t.attachments.prepareCopies([file.fileId]);
		expect(t.attachments.activeUploads()).toBe(1);
		// as old as the file they are another name of
		const old = new Date(t.app.clock.now - 30 * 24 * 3_600_000);
		for (const name of onDisk(t))
			utimesSync(join(t.dir, "files", name), old, old);
		expect(await t.attachments.sweep()).toEqual({ rows: 0, files: 0 });
		expect(onDisk(t)).toHaveLength(2);
		await copies.discard();
		copies.release();
		copies.release();
		expect(t.attachments.activeUploads()).toBe(0);
		await t.dbs.fromList(sent);
		expect(t.attachments.activeUploads()).toBe(0);
	});

	test("a picture that is missing does not stop the list, and the entry says so", async () => {
		const t = await setup();
		const { page } = await source(t);
		const gone = await upload(t, page.id);
		const [lost] = onDisk(t);
		const there = await upload(t, page.id);
		rmSync(join(t.dir, "files", lost as string));
		const made = await t.dbs.fromList(
			request({
				source: page.id,
				items: [
					{
						title: "one",
						done: false,
						content: [picture(gone.url), picture(there.url)],
					},
				],
			}),
		);
		const { entries } = await t.list(made.id);
		const pageId = entries[0]?.pageId as string;
		const content = JSON.stringify(await contentOf(t, pageId));
		expect(content).toContain("A file was missing here: a.png");
		expect(content).not.toContain(gone.url);
		expect(content).not.toContain(there.url);
		expect(stored(t, pageId)).toHaveLength(1);
		expect(t.attachments.activeUploads()).toBe(0);
	});

	test("the caption of a picture that is missing stays in the line", async () => {
		const t = await setup();
		const { page } = await source(t);
		const gone = await upload(t, page.id);
		rmSync(join(t.dir, "files", onDisk(t)[0] as string));
		const made = await t.dbs.fromList(
			request({
				source: page.id,
				items: [
					{
						title: "one",
						done: false,
						content: [
							{
								...picture(gone.url),
								caption: [{ text: "the frost on " }, { text: "Monday" }],
							},
						],
					},
				],
			}),
		);
		const { entries } = await t.list(made.id);
		const content = await contentOf(t, entries[0]?.pageId as string);
		expect(JSON.stringify(content)).toContain(
			"A file was missing here: a.png (the frost on Monday)",
		);
	});

	test("rows that cannot be read leave no upload counted", async () => {
		const t = await setup();
		const { file } = await withFile(t);
		vi.spyOn(t.db, "select").mockImplementationOnce(() => {
			throw new Error("database is locked");
		});
		await expect(t.attachments.prepareCopies([file.fileId])).rejects.toThrow(
			/locked/,
		);
		expect(t.attachments.activeUploads()).toBe(0);
	});

	test("a storage that is away makes nothing", async () => {
		const t = await setup();
		const { sent } = await withFile(t);
		t.storage.up = false;
		await expect(t.dbs.fromList(sent)).rejects.toThrow(/nothing was made/);
		expect(t.count("note_database")).toBe(0);
		expect(t.count("note_file")).toBe(1);
		t.storage.up = true;
		await t.dbs.fromList(sent);
		expect(t.count("note_file")).toBe(3);
	});

	test("a failure after the copies leaves no row of them", async () => {
		const t = await setup();
		const { sent } = await withFile(t);
		t.db.$client.exec(
			`create trigger full before insert on note_database_request
				begin select raise(abort, 'the disk is full'); end`,
		);
		await expect(t.dbs.fromList(sent)).rejects.toThrow(/nothing was made/);
		expect(t.count("note_file")).toBe(1);
		expect(t.count("note_database")).toBe(0);
		expect(t.count("note_version")).toBe(0);
		// the copies are gone from the storage too
		expect(onDisk(t)).toHaveLength(1);
		expect(t.attachments.activeUploads()).toBe(0);
	});
});

describe("discardList", () => {
	const make = async (t: T) =>
		t.dbs.fromList(
			request({
				items: [
					{ title: "one", done: false },
					{
						title: "two",
						done: false,
						content: [{ type: "p", children: [{ text: "more" }] }],
					},
				],
			}),
		);

	test("puts a database nobody touched into the trash", async () => {
		const t = await setup();
		const made = await make(t);
		// looking at it is no change
		await t.list(made.id);
		expect(await t.dbs.discardList({ id: made.id, stamp: made.stamp })).toEqual(
			{ trashed: true },
		);
		expect(trashed(t, made.id)).toBe(true);
	});

	const changes: [string, (t: T, id: string) => Promise<unknown>][] = [
		["an entry added", (t, id) => t.add(id, "three")],
		[
			"text in the page of an entry",
			async (t, id) => {
				const { entries } = await t.list(id);
				await t.type(entries[1]?.pageId as string, "typed later");
			},
		],
		[
			"a page made for another entry",
			async (t, id) => {
				const { entries } = await t.list(id);
				await t.dbs.openPage({ id, entryId: entries[0]?.id as string });
			},
		],
		["another name", (t, id) => t.notes.rename({ id, title: "Mine" })],
		["a tag", (t, id) => t.notes.setTags({ id, tags: ["home"] })],
	];
	test.each(changes)("keeps it after %s", async (_, change) => {
		const t = await setup();
		const made = await make(t);
		t.app.clock.now += 1000;
		await change(t, made.id);
		expect(await t.dbs.discardList({ id: made.id, stamp: made.stamp })).toEqual(
			{ trashed: false },
		);
		expect(trashed(t, made.id)).toBe(false);
	});
});
