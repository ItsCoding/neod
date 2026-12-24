// Databases beside the other parts of the Notes storage, wired as in the app: the page backup (which saves the pages of
// entries), the sweep of attachments and the copies of page versions.

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { DbCommand } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { readDatabaseFile } from "./database-format.js";
import { createNoteDatabases } from "./databases.js";
import { deleteNoteForever } from "./delete-note.js";
import { createNotesEvents } from "./events.js";
import { createNoteContentSource, createNoteTreeReader } from "./readers.js";
import { createNotesFilesService } from "./status.js";
import { createNotesStore } from "./store.js";
import { followNotes } from "./wiring.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 3_600_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

let counter = 0;
const nid = () => `b${String(++counter).padStart(11, "0")}`;

function setup() {
	const root = mkdtempSync(join(tmpdir(), "neo-database-backup-"));
	cleanup.push(() => rmSync(root, { recursive: true, force: true }));
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const clock = { now: NOW };
	const store = createNotesStore(db, { clock: () => clock.now });
	const events = createNotesEvents();
	const service = createNotesFilesService({
		db,
		nas: null,
		localDir: root,
		clock: () => clock.now,
		tree: createNoteTreeReader(store),
		content: createNoteContentSource(store),
		backup: { deleted: { has: (id) => store.wasDeleted(id) } },
	});
	cleanup.push(followNotes(events, service.backup));
	const databases = createNoteDatabases({
		db,
		clock: () => clock.now,
		store,
		events,
	});
	cleanup.push(() => {
		databases.stop();
		service.backup.stop();
		void service.copies.stop();
		void service.databaseCopies.stop();
	});
	const apply = (id: string, ...commands: DbCommand[]) =>
		databases.apply({ id, commandId: `command-${++counter}`, commands }, "dev");
	const create = (title: string) => {
		const node = databases.create(
			{ parentId: null, title, template: "empty" },
			"dev",
		);
		events.emit({ kind: "tree", ids: [node.id] });
		return node.id;
	};
	const add = (id: string, title: string, values = {}) => {
		const entryId = nid();
		apply(id, {
			op: "entry.add",
			entry: {
				id: entryId,
				title,
				values,
				sort: `m${entryId}1`,
				createdAt: 0,
				deletedAt: null,
				pageId: null,
			},
		});
		return entryId;
	};
	/** Every file below the storage, without the lists and temporary folders. */
	const files = () =>
		(readdirSync(root, { recursive: true }) as string[])
			.filter(
				(name) =>
					statSync(join(root, name)).isFile() &&
					!name.startsWith(".neo-") &&
					!name.startsWith(".tmp"),
			)
			.sort();
	const backedUp = async () => {
		await service.backup.flushAll();
		return files().filter((name) => !name.startsWith(".databases"));
	};
	return {
		root,
		db,
		clock,
		store,
		events,
		service,
		databases,
		apply,
		create,
		add,
		files,
		backedUp,
	};
}

describe("the pages of entries in the page backup", () => {
	test("are saved in a folder named after the database, and follow it", async () => {
		const t = setup();
		const id = t.create("Jobs");
		const one = t.add(id, "Alpha");
		const { pageId } = t.databases.openPage(id, one, "dev");
		expect(await t.backedUp()).toEqual(["Jobs.json", "Jobs/Alpha.json"]);
		const page = JSON.parse(
			readFileSync(join(t.root, "Jobs", "Alpha.json"), "utf8"),
		);
		expect(page).toMatchObject({ id: pageId, parentId: id });

		t.apply(id, {
			op: "entry.set",
			entry: one,
			column: "title",
			value: "Beta",
		});
		expect(await t.backedUp()).toEqual(["Jobs.json", "Jobs/Beta.json"]);

		t.store.rename(id, "Work");
		t.events.emit({ kind: "tree", ids: [id] });
		expect(await t.backedUp()).toEqual(["Work.json", "Work/Beta.json"]);

		const home = t.store.create({
			parentId: null,
			kind: "folder",
			title: "Home",
		}).id;
		t.store.move(id, home, 0);
		t.events.emit({ kind: "tree", ids: [id] });
		expect(await t.backedUp()).toEqual([
			"Home/Work.json",
			"Home/Work/Beta.json",
		]);

		t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		expect(await t.backedUp()).toEqual([
			".trash/Home/Work/Beta.json",
			"Home/Work.json",
		]);
	});
});

describe("what else cleans up in the storage", () => {
	test("leaves `.databases/` alone", async () => {
		const t = setup();
		const folder = join(t.root, ".databases");
		mkdirSync(folder);
		// a copy of a database nobody knows, a page file and a stray temporary one: what a clean-up could take for its own
		for (const name of [
			"aaaaaaaaaaaa.json",
			"aaaaaaaaaaaa.history.json.gz",
			".tmp-00000000000000000000",
		])
			writeFileSync(join(folder, name), name);
		const before = () =>
			readdirSync(folder)
				.sort()
				.map((name) => [name, readFileSync(join(folder, name), "utf8")]);
		const was = before();

		// a folder of the owner's with that name does not become this folder
		const own = t.store.create({
			parentId: null,
			kind: "folder",
			title: ".databases",
		}).id;
		const page = t.store.create({
			parentId: own,
			kind: "page",
			title: "aaaaaaaaaaaa",
		}).id;
		t.service.backup.scheduleAll();
		await t.service.backup.flushAll();
		t.store.trash(own);
		t.store.deleteForever(own);
		t.events.emit({ kind: "deleted", ids: [own, page] });
		t.service.backup.scheduleAll();
		await t.service.backup.flushAll();
		t.clock.now += 2 * DAY;
		await t.service.attachments.sweep();
		await t.service.copies.runNow();
		expect(before()).toEqual(was);
	});
});

describe("files put into cells", () => {
	test("are listed in the copy, stay through the sweep and go with the database", async () => {
		const t = setup();
		const id = t.create("Jobs");
		const column = nid();
		t.apply(id, {
			op: "column.add",
			column: { id: column, name: "Files", type: "file" },
		});
		const bytes = Buffer.from("a file of a cell");
		const stored = await t.service.attachments.store({
			noteId: id,
			name: "report.txt",
			size: bytes.length,
			stream: Readable.from([bytes]),
		});
		t.add(id, "One", {
			[column]: [{ fileId: stored.fileId, name: "report.txt" }],
		});
		await t.service.databaseCopies.runNow();
		const copy = () =>
			readDatabaseFile(readFileSync(join(t.root, ".databases", `${id}.json`)));
		const read = copy();
		if (!read.ok) throw new Error(read.reason);
		expect(read.file.files).toEqual([
			expect.objectContaining({ id: stored.fileId, name: "report.txt" }),
		]);
		const path = join("files", read.file.files[0]?.storedName as string);
		expect(readFileSync(join(t.root, path))).toEqual(bytes);

		// a file nobody names, to show that the look for left over files ran
		const stray = join("files", `${"0".repeat(32)}.txt`);
		writeFileSync(join(t.root, stray), "stray");
		t.clock.now += 2 * DAY;
		await t.service.attachments.sweep();
		expect(existsSync(join(t.root, stray))).toBe(false);
		expect(existsSync(join(t.root, path))).toBe(true);

		t.store.trash(id);
		await deleteNoteForever(
			t.db,
			{ store: t.store, events: t.events, files: t.service },
			id,
		);
		await t.service.databaseCopies.runNow();
		expect(t.files()).not.toContain(path);
		expect(t.files().filter((f) => f.startsWith(".databases"))).toEqual([]);
	});
});

describe("in the Notes files service", () => {
	test("a failure of the database copies shows in the backup's status", async () => {
		const t = setup();
		t.create("Jobs");
		await t.service.databaseCopies.runNow();
		expect((await t.service.status()).backup.lastError).toBeNull();
		rmSync(join(t.root, ".databases"), { recursive: true });
		writeFileSync(join(t.root, ".databases"), "in the way");
		await t.service.databaseCopies.runNow();
		expect((await t.service.status()).backup.lastError).toContain(
			"Databases were not copied",
		);
	});
});
