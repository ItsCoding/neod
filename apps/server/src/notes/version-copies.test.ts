// The copies of page versions in the Notes storage: a real database and a real folder.

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { NotesBackupStatus } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { parseBackup } from "./backup-format.js";
import { createNoteContentSource, createNoteTreeReader } from "./readers.js";
import { createNotesFilesService } from "./status.js";
import type { NotesRoot } from "./storage.js";
import { createNotesStore } from "./store.js";
import { createVersionCopies } from "./version-copies.js";
import { canonicalContent, createNoteVersions } from "./versions.js";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

const content = (text: string) => [{ type: "p", children: [{ text }] }];

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "neo-version-copies-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "root");
	mkdirSync(root);
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const clock = { now: NOW };
	const store = createNotesStore(db, { clock: () => clock.now });
	const versions = createNoteVersions({ db, clock: () => clock.now });
	const backup: NotesBackupStatus = {
		lastOk: null,
		lastError: null,
		pending: 0,
	};
	const storage = {
		resolved: { kind: "local", root } as NotesRoot,
		asked: 0,
	};
	const errors: unknown[] = [];
	const make = () =>
		createVersionCopies({
			db,
			versions,
			tree: createNoteTreeReader(store),
			files: { lookup: () => null },
			deleted: { has: (id) => store.wasDeleted(id) },
			root: async () => {
				storage.asked += 1;
				return storage.resolved;
			},
			backup: { status: () => backup },
			clock: () => clock.now,
			onError: (_what, error) => errors.push(error),
		});
	const copies = make();
	const page = (title = "Plan", parentId: string | null = null) =>
		store.create({ parentId, kind: "page", title }).id;
	const keep = (noteId: string, text: string, name?: string) =>
		versions.save({
			noteId,
			at: clock.now,
			device: "assistant",
			reason: "edit",
			json: canonicalContent(content(text)),
			...(name ? { name } : {}),
		});
	const folder = (noteId: string) => join(root, ".versions", noteId);
	const files = (noteId: string) =>
		existsSync(folder(noteId)) ? readdirSync(folder(noteId)).sort() : [];
	const fileOf = (noteId: string, id: string) =>
		join(
			folder(noteId),
			files(noteId).find((f) => f.endsWith(`-${id}.json.gz`)) ?? "missing",
		);
	const read = (noteId: string, id: string) => {
		const bytes = gunzipSync(readFileSync(fileOf(noteId, id)));
		const parsed = parseBackup(bytes);
		if (!parsed.ok) throw new Error(parsed.reason);
		return {
			file: parsed.file,
			kept: (JSON.parse(bytes.toString("utf8")) as { keptVersion: unknown })
				.keptVersion,
		};
	};
	return {
		dir,
		root,
		db,
		clock,
		store,
		versions,
		backup,
		storage,
		errors,
		copies,
		make,
		page,
		keep,
		folder,
		files,
		fileOf,
		read,
	};
}

describe("a copy of each version", () => {
	test("says nothing is wrong while there is no version and neod's own folder is not there", async () => {
		const t = setup();
		rmSync(t.root, { recursive: true });
		await t.copies.runNow();
		expect(t.copies.lastError()).toBeNull();
		expect(existsSync(t.root)).toBe(false);
	});

	test("is written when neod's own folder is not there yet (no page was backed up so far)", async () => {
		const t = setup();
		const note = t.page();
		t.keep(note, "one");
		rmSync(t.root, { recursive: true });
		await t.copies.runNow();
		expect(t.copies.lastError()).toBeNull();
		expect(t.files(note)).toHaveLength(1);
	});

	test("reads back to exactly the content, with what the version is", async () => {
		const t = setup();
		const home = t.store.create({
			parentId: null,
			kind: "folder",
			title: "Home",
		}).id;
		const noteId = t.page("Plan", home);
		const id = t.keep(noteId, "hello \u{1f600}", "before the move");
		await t.copies.runNow();

		expect(t.files(noteId)).toEqual([
			expect.stringMatching(
				new RegExp(`^\\d{4}-\\d{2}-\\d{2} \\d{4}-${id}\\.json\\.gz$`),
			),
		]);
		const { file, kept } = t.read(noteId, id);
		expect(canonicalContent(file.content)).toBe(
			canonicalContent(t.versions.content(id)),
		);
		expect(file).toMatchObject({
			id: noteId,
			title: "Plan",
			parentId: home,
			ancestors: [{ id: home, title: "Home" }],
			updatedAt: NOW,
		});
		expect(kept).toEqual({
			id,
			at: NOW,
			device: "Assistant",
			reason: "edit",
			name: "before the move",
		});
		expect(t.copies.lastError()).toBeNull();
	});

	test("nothing is made in the storage while there is no version", async () => {
		const t = setup();
		t.page();
		await t.copies.runNow();
		expect(existsSync(join(t.root, ".versions"))).toBe(false);
	});

	test("a changed name rewrites the file", async () => {
		const t = setup();
		const noteId = t.page();
		const id = t.keep(noteId, "a");
		await t.copies.runNow();
		t.versions.setName(id, "a name");
		await t.copies.runNow();
		expect(t.read(noteId, id).kept).toMatchObject({ name: "a name" });
		expect(t.files(noteId)).toHaveLength(1);
		expect(t.copies.lastError()).toBeNull();
	});

	test("a thinned version goes; one the database merely lacks stays", async () => {
		const t = setup();
		const noteId = t.page();
		const old = t.keep(noteId, "old");
		const restored = t.keep(noteId, "not in an older database");
		t.clock.now += 500 * DAY;
		await t.copies.runNow();
		expect(t.files(noteId)).toHaveLength(2);
		// a database restored from a copy that never had the second one
		t.db.$client.prepare("delete from note_version where id = ?").run(restored);
		await t.copies.runNow();
		expect(t.files(noteId)).toHaveLength(2);
		// thinning is a positive removal (the clock moves a day per run)
		for (let i = 0; i < 600; i += 1) await t.versions.thin();
		expect(t.versions.get(old)).toBeUndefined();
		await t.copies.runNow();
		expect(t.files(noteId)).toEqual([expect.stringContaining(restored)]);
	}, 30_000);

	test("an empty database removes nothing, also for a list that names files", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		await t.copies.runNow();
		t.db.$client.exec("delete from note");
		await t.make().runNow();
		expect(t.files(noteId)).toHaveLength(1);
	});

	test("a page deleted for good takes its folder; a file changed by hand stays", async () => {
		const t = setup();
		const gone = t.page("gone");
		const touched = t.page("touched");
		t.keep(gone, "a");
		const id = t.keep(touched, "b");
		t.keep(touched, "c");
		await t.copies.runNow();
		const changed = t.fileOf(touched, id);
		writeFileSync(changed, "changed by hand");
		for (const noteId of [gone, touched]) {
			t.store.trash(noteId);
			t.store.deleteForever(noteId);
		}
		await t.copies.runNow();
		expect(existsSync(t.folder(gone))).toBe(false);
		expect(readdirSync(t.folder(touched))).toHaveLength(1);
		expect(readFileSync(changed, "utf8")).toBe("changed by hand");
	});

	test("a file that is not what was written is set aside, never written over", async () => {
		const t = setup();
		const noteId = t.page();
		const id = t.keep(noteId, "a");
		await t.copies.runNow();
		const path = t.fileOf(noteId, id);
		writeFileSync(path, "changed by hand");
		t.versions.setName(id, "n");
		await t.copies.runNow();
		expect(t.read(noteId, id).kept).toMatchObject({ name: "n" });
		const aside = t.files(noteId).find((f) => f.includes(".other-"));
		expect(readFileSync(join(t.folder(noteId), aside as string), "utf8")).toBe(
			"changed by hand",
		);
	});

	test("after a restart, a file that is missing is written again", async () => {
		const t = setup();
		const noteId = t.page();
		const id = t.keep(noteId, "a");
		await t.copies.runNow();
		rmSync(t.fileOf(noteId, id));
		await t.make().runNow();
		expect(t.files(noteId)).toHaveLength(1);
	});

	test("a damaged list stops the copy and says so; a tampered one names nothing outside", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		await t.copies.runNow();
		const list = join(t.root, ".versions", ".neo-versions.json");
		writeFileSync(list, "{ half");
		t.keep(noteId, "b");
		await t.copies.runNow();
		expect(t.copies.lastError()).toContain(".neo-versions.json");
		expect(t.files(noteId)).toHaveLength(1);
		expect(readFileSync(list, "utf8")).toBe("{ half");

		writeFileSync(join(t.root, "keep.txt"), "x");
		writeFileSync(
			list,
			JSON.stringify({
				version: 1,
				files: {
					aaaaaaaaaaaa: {
						page: "..",
						name: "../keep.txt",
						sig: "",
						hash: "0".repeat(64),
					},
				},
			}),
		);
		await t.copies.runNow();
		expect(existsSync(join(t.root, "keep.txt"))).toBe(true);
		expect(t.files(noteId)).toHaveLength(2);
	});

	test("a linked folder is not written through", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		mkdirSync(join(t.dir, "elsewhere"));
		symlinkSync(join(t.dir, "elsewhere"), join(t.root, ".versions"));
		await t.copies.runNow();
		expect(readdirSync(join(t.dir, "elsewhere"))).toEqual([]);
		expect(t.copies.lastError()).not.toBeNull();
	});

	test("another storage gets its own copies", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		await t.copies.runNow();
		const other = join(t.dir, "other");
		mkdirSync(other);
		t.storage.resolved = { kind: "nas", share: "nas", root: other };
		await t.copies.runNow();
		expect(readdirSync(join(other, ".versions", noteId))).toHaveLength(1);
		expect(t.files(noteId)).toHaveLength(1);
	});
});

describe("when the storage is looked at", () => {
	test("when the page backup has written, and else at most once a day", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		await t.copies.tick();
		expect(t.storage.asked).toBe(0);

		t.backup.lastOk = t.clock.now;
		await t.copies.tick();
		expect(t.files(noteId)).toHaveLength(1);
		const asked = t.storage.asked;

		// a version alone does not wake the storage
		t.keep(noteId, "b");
		t.clock.now += 23 * HOUR;
		await t.copies.tick();
		expect(t.storage.asked).toBe(asked);
		t.clock.now += 2 * HOUR;
		await t.copies.tick();
		expect(t.files(noteId)).toHaveLength(2);

		// and with nothing new it is not woken at all
		const after = t.storage.asked;
		t.clock.now += 3 * DAY;
		await t.copies.tick();
		expect(t.storage.asked).toBe(after);
	});

	test("a storage that is down is tried again, without an error of its own", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		t.storage.resolved = { kind: "down", warning: "not mounted" };
		t.backup.lastOk = 1;
		await t.copies.tick();
		expect(t.copies.lastError()).toBeNull();
		t.storage.resolved = { kind: "local", root: t.root };
		t.clock.now += 2 * HOUR;
		await t.copies.tick();
		expect(t.files(noteId)).toHaveLength(1);
	});
});

describe("a storage that keeps failing", () => {
	/** A list that cannot be read: every pass fails. */
	const damaged = (t: ReturnType<typeof setup>) => {
		mkdirSync(join(t.root, ".versions"), { recursive: true });
		writeFileSync(join(t.root, ".versions", ".neo-versions.json"), "{ half");
	};
	const hourly = async (t: ReturnType<typeof setup>, hours: number) => {
		for (let i = 0; i < hours; i += 1) {
			t.clock.now += HOUR;
			await t.copies.tick();
		}
	};

	test("is tried after longer and longer, at most once a day apart", async () => {
		const t = setup();
		t.keep(t.page(), "a");
		damaged(t);
		await t.copies.runNow();
		const first = t.errors.length;
		// after 1, then 2, 4, 8 and 16 hours more
		await hourly(t, 31);
		expect(t.errors.length - first).toBe(5);
		await hourly(t, 72);
		expect(t.errors.length - first).toBe(8);
	});

	test("starts again at an hour once a pass worked", async () => {
		const t = setup();
		t.keep(t.page(), "a");
		damaged(t);
		await t.copies.runNow();
		await hourly(t, 7);
		rmSync(join(t.root, ".versions", ".neo-versions.json"));
		await t.copies.runNow();
		damaged(t);
		t.keep(t.page(), "b");
		await t.copies.runNow();
		const failures = t.errors.length;
		await hourly(t, 1);
		expect(t.errors.length).toBe(failures + 1);
	});

	test("says nothing old while the storage is away", async () => {
		const t = setup();
		t.keep(t.page(), "a");
		damaged(t);
		await t.copies.runNow();
		expect(t.copies.lastError()).not.toBeNull();
		t.storage.resolved = { kind: "down", warning: "not mounted" };
		await t.copies.runNow();
		expect(t.copies.lastError()).toBeNull();
	});

	test("stopping waits for the pass that runs", async () => {
		const t = setup();
		t.keep(t.page(), "a");
		const order: string[] = [];
		const running = t.copies.runNow().then(() => order.push("pass"));
		await t.copies.stop();
		order.push("stopped");
		await running;
		expect(order).toEqual(["pass", "stopped"]);
	});
});

describe("neod stopped in the middle of a copy pass", () => {
	/** The storage goes (nothing more is written, as when the process ends) as soon as `when` is true. */
	const cutOff = (t: ReturnType<typeof setup>, when: () => boolean) => {
		const real = t.storage.resolved;
		const copies = createVersionCopies({
			db: t.db,
			versions: t.versions,
			tree: createNoteTreeReader(t.store),
			files: { lookup: () => null },
			deleted: { has: (id) => t.store.wasDeleted(id) },
			root: async () => (when() ? { kind: "down", warning: "gone" } : real),
			backup: { status: () => t.backup },
			clock: () => t.clock.now,
		});
		return copies.runNow();
	};

	test("a page deleted for good afterwards leaves no file behind", async () => {
		const t = setup();
		const noteId = t.page();
		for (const text of ["a", "b", "c", "d", "e"]) t.keep(noteId, text);
		await cutOff(t, () => t.files(noteId).length >= 3);
		expect(t.files(noteId)).toHaveLength(3);
		t.store.trash(noteId);
		t.store.deleteForever(noteId);
		await t.make().runNow();
		expect(existsSync(t.folder(noteId))).toBe(false);
		expect(t.errors).toEqual([]);
	});

	test("after names changed, neod's own files are not set aside", async () => {
		const t = setup();
		const noteId = t.page();
		const ids = ["a", "b", "c"].map((text) => t.keep(noteId, text));
		await t.copies.runNow();
		const bytes = () =>
			ids.map((id) => readFileSync(t.fileOf(noteId, id), "base64"));
		const before = bytes();
		for (const id of ids) t.versions.setName(id, "first");
		await cutOff(t, () => bytes().some((now, i) => now !== before[i]));
		// and named again before neod comes back
		for (const id of ids) t.versions.setName(id, "second");
		await t.make().runNow();
		expect(t.files(noteId)).toHaveLength(3);
		for (const id of ids)
			expect(t.read(noteId, id).kept).toMatchObject({ name: "second" });
	});

	test("a name changed just before is written on the next pass", async () => {
		const t = setup();
		const noteId = t.page();
		const ids = ["a", "b", "c"].map((text) => t.keep(noteId, text));
		await t.copies.runNow();
		const bytes = () =>
			ids.map((id) => readFileSync(t.fileOf(noteId, id), "base64"));
		const before = bytes();
		for (const id of ids) t.versions.setName(id, "n");
		await cutOff(t, () => bytes().some((now, i) => now !== before[i]));
		await t.make().runNow();
		for (const id of ids)
			expect(t.read(noteId, id).kept).toMatchObject({ name: "n" });
	});
});

describe("a share that was away for long", () => {
	test("still loses the copies of a page deleted meanwhile", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		await t.copies.runNow();
		t.store.trash(noteId);
		t.store.deleteForever(noteId);
		t.clock.now += 40 * DAY;
		t.store.pruneDeleted(t.clock.now - 30 * DAY);
		await t.make().runNow();
		expect(existsSync(t.folder(noteId))).toBe(false);
		// and then the deletion is forgotten as before
		t.store.pruneDeleted(t.clock.now - 30 * DAY);
		expect(t.store.wasDeleted(noteId)).toBe(false);
	});

	test("still loses the copy of a version thinned meanwhile", async () => {
		const t = setup();
		const noteId = t.page();
		const old = t.keep(noteId, "old");
		await t.copies.runNow();
		for (let i = 0; i < 600 && t.versions.get(old); i += 1) {
			t.clock.now += DAY;
			await t.versions.thin();
		}
		expect(t.versions.get(old)).toBeUndefined();
		for (let i = 0; i < 120; i += 1) {
			t.clock.now += DAY;
			await t.versions.thin();
		}
		await t.make().runNow();
		expect(t.files(noteId)).toEqual([]);
	}, 30_000);
});

test("a version thinned while a pass runs is no fault", async () => {
	const t = setup();
	const noteId = t.page();
	t.keep(noteId, "a");
	const second = t.keep(noteId, "b");
	const copies = createVersionCopies({
		db: t.db,
		versions: {
			content: (id) => {
				if (id !== second)
					t.db.$client
						.prepare("delete from note_version where id = ?")
						.run(second);
				return t.versions.content(id);
			},
		},
		tree: createNoteTreeReader(t.store),
		files: { lookup: () => null },
		deleted: { has: () => false },
		root: async () => t.storage.resolved,
		backup: { status: () => t.backup },
		clock: () => t.clock.now,
		onError: (_what, error) => t.errors.push(error),
	});
	await copies.runNow();
	expect(copies.lastError()).toBeNull();
	expect(t.errors).toEqual([]);
});

describe("in the Notes files service", () => {
	test("the copies are part of it, and a failure shows in the backup's status", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		const service = createNotesFilesService({
			db: t.db,
			nas: null,
			localDir: t.root,
			clock: () => t.clock.now,
			tree: createNoteTreeReader(t.store),
			content: createNoteContentSource(t.store),
			backup: { deleted: { has: (id) => t.store.wasDeleted(id) } },
		});
		cleanup.push(() => {
			service.copies.stop();
			service.backup.stop();
		});
		await service.copies.runNow();
		expect(t.files(noteId)).toHaveLength(1);
		expect((await service.status()).backup.lastError).toBeNull();

		writeFileSync(join(t.root, ".versions", ".neo-versions.json"), "{ half");
		await service.copies.runNow();
		expect((await service.status()).backup.lastError).toContain(
			"Page versions were not copied",
		);
	});

	test("the page backup leaves the folder alone", async () => {
		const t = setup();
		const noteId = t.page();
		t.keep(noteId, "a");
		const service = createNotesFilesService({
			db: t.db,
			nas: null,
			localDir: t.root,
			clock: () => t.clock.now,
			tree: createNoteTreeReader(t.store),
			content: createNoteContentSource(t.store),
			backup: { deleted: { has: (id) => t.store.wasDeleted(id) } },
		});
		cleanup.push(() => {
			service.copies.stop();
			service.backup.stop();
		});
		await service.copies.runNow();
		const list = () =>
			readdirSync(join(t.root, ".versions"), { recursive: true }).sort();
		const before = list();
		t.store.trash(noteId);
		t.store.deleteForever(noteId);
		t.store.create({ parentId: null, kind: "page", title: ".versions" });
		service.backup.scheduleAll();
		service.backup.schedule(noteId);
		await service.backup.flushAll();
		await service.attachments.sweep();
		expect(list()).toEqual(before);
	});
});
