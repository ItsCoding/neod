// The copy of every Notes database in the Notes storage: a real database and a real folder.

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { NOW, setup } from "../../test/notes-database-copies.js";
import type { NotesRoot } from "./storage.js";

const SECOND = 1000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("the copy of a database", () => {
	test("holds everything: place, columns, all entries, deleted ones, files", async () => {
		const t = setup();
		const home = t.store.create({
			parentId: null,
			kind: "folder",
			title: "Home",
		}).id;
		const id = t.create("Jobs", home);
		t.store.setTags(id, ["work"]);
		const file = t.column(id, "file");
		const text = t.column(id, "text");
		const link = t.column(id, "link");
		t.files.set("aaaaaaaaaaaa", { name: "a.pdf", storedName: "1.pdf" });
		t.files.set("bbbbbbbbbbbb", {
			name: "b.png",
			storedName: "2.png",
			mime: "image/png",
		});
		const one = t.add(id, "One", {
			values: {
				[file]: [{ fileId: "aaaaaaaaaaaa", name: "a.pdf" }],
				[text]: "hello",
				[link]: "https://example.com/api/notes/files/bbbbbbbbbbbb",
			},
		});
		const two = t.add(id, "Two", { values: { [text]: "gone soon" } });
		t.clock.now += SECOND;
		t.apply(id, { op: "entry.delete", entry: two, at: t.clock.now });
		t.apply(id, { op: "column.delete", column: text });
		await t.copies.runNow();

		expect(t.copies.lastError()).toBeNull();
		expect(t.names()).toEqual([`${id}.history.json.gz`, `${id}.json`]);
		const copy = t.read(id);
		expect(copy).toMatchObject({
			id,
			title: "Jobs",
			folders: [{ id: home, title: "Home" }],
			tags: ["work"],
			createdAt: NOW,
			updatedAt: t.clock.now,
			trashedAt: null,
			rev: t.databases.entries({ id, timeZone: "UTC" }).rev,
			files: [
				{ id: "aaaaaaaaaaaa", name: "a.pdf", storedName: "1.pdf" },
				{
					id: "bbbbbbbbbbbb",
					name: "b.png",
					storedName: "2.png",
					mime: "image/png",
				},
			],
		});
		expect((copy.schema.columns as { id: string }[]).map((c) => c.id)).toEqual([
			file,
			link,
		]);
		expect(copy.entries).toEqual([
			expect.objectContaining({ id: one, title: "One", deletedAt: null }),
			expect.objectContaining({
				id: two,
				deletedAt: t.clock.now,
				// the column is gone, the value is not
				values: { [text]: "gone soon" },
				pageId: null,
			}),
		]);
		const kept = t.history(id);
		expect(kept.id).toBe(id);
		expect(kept.versions.at(-1)).toMatchObject({ reason: "deletion" });
		expect(
			(kept.versions.at(-1)?.schema as { columns: unknown[] } | undefined)
				?.columns,
		).toHaveLength(3);
	});

	test("keeps what only a later neod understands", async () => {
		const t = setup();
		const id = t.create();
		const entryId = t.add(id, "One");
		const schema = {
			titleName: "Name",
			columns: [{ id: "laterlaterla", name: "X", type: "later", more: [1] }],
			views: [],
			roles: {},
			fromLater: { a: null },
		};
		t.db.$client
			.prepare("update note_database set schema = ?, rev = rev + 1")
			.run(JSON.stringify(schema));
		t.db.$client
			.prepare("update note_entry set data = ?")
			.run('{"laterlaterla":{"x":[null,false]}}');
		await t.make().runNow();
		expect(t.read(id).schema).toEqual(schema);
		expect(t.read(id).entries).toEqual([
			expect.objectContaining({
				id: entryId,
				values: { laterlaterla: { x: [null, false] } },
			}),
		]);
	});

	test("is written when neod's own folder is not there yet (no page was backed up so far)", async () => {
		const t = setup();
		const id = t.create();
		rmSync(t.root, { recursive: true });
		await t.copies.runNow();
		expect(t.copies.lastError()).toBeNull();
		expect(t.names()).toContain(`${id}.json`);
	});

	test("says nothing is wrong while there is no database and neod's own folder is not there", async () => {
		const t = setup();
		rmSync(t.root, { recursive: true });
		await t.copies.runNow();
		expect(t.copies.lastError()).toBeNull();
		expect(existsSync(t.root)).toBe(false);
	});

	test("nothing is made in the storage while there is no database", async () => {
		const t = setup();
		await t.copies.runNow();
		expect(existsSync(t.folder)).toBe(false);
	});

	test("keeps its file name when it is renamed or moved", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.runNow();
		const home = t.store.create({
			parentId: null,
			kind: "folder",
			title: "Home",
		}).id;
		t.store.rename(id, "Other");
		t.store.move(id, home, 0);
		await t.copies.runNow();
		expect(t.names()).toEqual([`${id}.json`]);
		expect(t.read(id)).toMatchObject({
			title: "Other",
			folders: [{ id: home, title: "Home" }],
		});
		expect(t.aside()).toEqual({});
	});

	test("is written only when it differs from what was written last, also after a restart", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.runNow();
		const before = statSync(t.path(id)).ino;
		await t.copies.runNow();
		await t.make().runNow();
		expect(statSync(t.path(id)).ino).toBe(before);
		rmSync(t.path(id));
		await t.make().runNow();
		expect(t.read(id).title).toBe("Jobs");
	});

	test("goes through the temporary files of a write that did not finish", async () => {
		const t = setup();
		t.create();
		mkdirSync(t.folder);
		writeFileSync(join(t.folder, `.tmp-${"0".repeat(20)}`), "half");
		await t.copies.runNow();
		expect(t.names()).toHaveLength(1);
	});

	test("is not written through a linked folder", async () => {
		const t = setup();
		t.create();
		mkdirSync(join(t.dir, "elsewhere"));
		symlinkSync(join(t.dir, "elsewhere"), t.folder);
		await t.copies.runNow();
		expect(readdirSync(join(t.dir, "elsewhere"))).toEqual([]);
		expect(t.copies.lastError()).toContain("Databases were not copied");
	});
});

describe("a database that changes while its file is made", () => {
	test("is not put in place half before and half after; it is made again", async () => {
		const t = setup();
		const id = t.create();
		const ids: string[] = [];
		for (let i = 0; i < 1200; i++) ids.push(t.add(id, `${i}`));
		await t.copies.runNow();
		const before = readFileSync(t.path(id), "latin1");
		/** Changes the first and the last entry together, at every turn of the event loop. */
		let changes = 0;
		let on = true;
		const change = () => {
			if (!on) return;
			changes += 1;
			t.apply(
				id,
				...[ids[0], ids.at(-1)].map((entry) => ({
					op: "entry.set" as const,
					entry: entry as string,
					column: "title",
					value: `change ${changes}`,
				})),
			);
			setImmediate(change);
		};
		change();
		await t.copies.runNow();
		on = false;
		expect(changes).toBeGreaterThan(1);
		// neod may stop now: what is there is whole, the old one
		expect(readFileSync(t.path(id), "latin1")).toBe(before);
		expect(t.copies.lastError()).toBeNull();
		await t.copies.runNow();
		expect(t.read(id).entries.at(-1)?.title).toBe(`change ${changes}`);
	});

	test("is made again at once when it only changed once", async () => {
		const t = setup();
		const id = t.create();
		const ids: string[] = [];
		for (let i = 0; i < 1200; i++) ids.push(t.add(id, `${i}`));
		const run = t.copies.runNow();
		let changed = false;
		const change = () => {
			// once the entries are being read
			if (!t.storage.asked) return void setImmediate(change);
			t.apply(id, {
				op: "entry.set",
				entry: ids[0] as string,
				column: "title",
				value: "changed",
			});
			changed = true;
		};
		setImmediate(change);
		await run;
		expect(changed).toBe(true);
		const file = t.read(id);
		expect(file.rev).toBe(t.databases.entries({ id, timeZone: "UTC" }).rev);
		expect(file.entries[0]?.title).toBe("changed");
	});
});

describe("a database that goes away", () => {
	test("in the trash, its copy stays and says so, also with its folder", async () => {
		const t = setup();
		const home = t.store.create({
			parentId: null,
			kind: "folder",
			title: "Home",
		}).id;
		const id = t.create("Jobs", home);
		await t.copies.runNow();
		t.clock.now += SECOND;
		t.store.trash(home);
		await t.copies.runNow();
		expect(t.read(id).trashedAt).toBe(t.clock.now);
		t.store.restore(home);
		await t.copies.runNow();
		expect(t.read(id).trashedAt).toBeNull();
	});

	test("deleted for good, both files go", async () => {
		const t = setup();
		const id = t.create();
		const stays = t.create("Stays");
		const text = t.column(id, "text");
		t.apply(id, { op: "column.delete", column: text });
		await t.copies.runNow();
		expect(t.names()).toHaveLength(3);
		t.store.trash(id);
		t.store.deleteForever(id);
		await t.copies.runNow();
		expect(t.names()).toEqual([`${stays}.json`]);
		expect(t.aside()).toEqual({});
	});

	test("deleted for good while the storage was away for over a month: its files still go", async () => {
		const t = setup();
		const id = t.create();
		const text = t.column(id, "text");
		t.apply(id, { op: "column.delete", column: text });
		await t.copies.runNow();
		t.storage.resolved = { kind: "down", message: "away" } as NotesRoot;
		t.store.trash(id);
		t.store.deleteForever(id);
		await t.copies.runNow();
		t.clock.now += 40 * DAY;
		// neod forgets old deletions every hour, but not one a storage still has a copy of
		t.store.pruneDeleted(t.clock.now - 30 * DAY);
		t.storage.resolved = { kind: "local", root: t.root };
		await t.copies.runNow();
		expect(t.names()).toEqual([]);
		expect(t.aside()).toEqual({});
		// once the copy is gone, the deletion is forgotten like any other
		expect(t.store.pruneDeleted(t.clock.now - 30 * DAY)).toBe(1);
	});

	test("deleted for good after somebody changed its file: that file is set aside", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.runNow();
		writeFileSync(t.path(id), "changed by hand");
		t.store.trash(id);
		t.store.deleteForever(id);
		await t.copies.runNow();
		expect(t.names()).toEqual([]);
		expect(t.aside()).toEqual({ [`${id}.json`]: "changed by hand" });
	});

	test("that this database does not know is set aside, never deleted", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.runNow();
		const bytes = readFileSync(t.path(id), "latin1");
		writeFileSync(join(t.folder, "notes.txt"), "not neod's");
		// reinstalled: an empty database on the same storage
		await t.start(t.open()).copies.runNow();
		expect(t.names()).toEqual(["notes.txt"]);
		expect(t.aside()).toEqual({ [`${id}.json`]: bytes });
	});
});

describe("a file that is not what this neod wrote", () => {
	test("is set aside, never written over", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.runNow();
		writeFileSync(t.path(id), "changed by hand");
		t.add(id, "One");
		await t.copies.runNow();
		expect(t.read(id).entries).toHaveLength(1);
		expect(t.aside()).toEqual({ [`${id}.json`]: "changed by hand" });
	});

	test("is found at the next start also when the database did not change", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.runNow();
		writeFileSync(t.path(id), "changed by hand");
		await t.make().runNow();
		expect(t.read(id).title).toBe("Jobs");
		expect(t.aside()).toEqual({ [`${id}.json`]: "changed by hand" });
	});

	test("from a later state than a restored database is set aside", async () => {
		const t = setup();
		const id = t.create();
		t.add(id, "One");
		const text = t.column(id, "text");
		await t.copies.runNow();
		const snapshot = t.db.$client.serialize();
		t.clock.now += HOUR;
		t.add(id, "Two");
		t.apply(id, { op: "column.delete", column: text });
		await t.copies.runNow();
		const later = readFileSync(t.path(id), "latin1");
		const laterHistory = readFileSync(t.historyPath(id), "latin1");

		const path = join(t.dir, "restored.db");
		writeFileSync(path, snapshot);
		const old = t.start(t.open(path));
		// edited past the old state before the storage is looked at
		for (const title of ["a", "b", "c", "d"]) old.add(id, title);
		await old.copies.runNow();
		expect(t.read(id).entries).toHaveLength(5);
		expect(t.aside()).toEqual({
			[`${id}.json`]: later,
			[`${id}.history.json.gz`]: laterHistory,
		});
	});

	test("that says what would be written is taken as it is", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.runNow();
		const inode = statSync(t.path(id)).ino;
		t.db.$client.exec("delete from setting where key like 'notes.databases.%'");
		await t.make().runNow();
		expect(statSync(t.path(id)).ino).toBe(inode);
		expect(t.aside()).toEqual({});
	});
});

describe("a kept version that is damaged", () => {
	test.each([
		["cannot be unpacked", "x'00'"],
		["is not what was saved", "?"],
	])("that %s leaves the history file as it was", async (_how, damage) => {
		const t = setup();
		const id = t.create();
		const first = t.column(id, "text");
		t.apply(id, { op: "column.delete", column: first });
		await t.copies.runNow();
		const good = readFileSync(t.historyPath(id), "latin1");
		const versions = t.db.$client
			.prepare("select id from note_database_version")
			.pluck()
			.all() as string[];
		const spoil = (version: string) =>
			damage === "?"
				? t.db.$client
						.prepare(
							"update note_database_version set content = ? where id = ?",
						)
						.run(gzipSync('{"columns":[]}'), version)
				: t.db.$client.exec(
						`update note_database_version set content = ${damage} where id = '${version}'`,
					);
		for (const version of versions) spoil(version);
		// every version damaged: not even deleted, also after a restart and another change
		t.add(id, "One");
		await t.make().runNow();
		expect(readFileSync(t.historyPath(id), "latin1")).toBe(good);
		expect(t.read(id).entries).toHaveLength(1);
		expect(t.aside()).toEqual({});
		// one more good one: still not written over with less
		const second = t.column(id, "text");
		t.apply(id, { op: "column.delete", column: second });
		const again = t.make();
		await again.runNow();
		expect(readFileSync(t.historyPath(id), "latin1")).toBe(good);
		expect(again.lastError()).toContain("damaged");
	});

	test("does not keep the others from a storage that has no history yet", async () => {
		const t = setup();
		const id = t.create();
		const first = t.column(id, "text");
		t.apply(id, { op: "column.delete", column: first });
		t.clock.now += DAY;
		t.column(id, "text");
		const [one] = t.db.$client
			.prepare("select id from note_database_version order by kept_at")
			.pluck()
			.all() as string[];
		t.db.$client
			.prepare("update note_database_version set content = x'00' where id = ?")
			.run(one);
		await t.copies.runNow();
		expect(t.history(id).versions.length).toBeGreaterThan(0);
		expect(t.copies.lastError()).toContain("damaged");
	});
});

describe("when the storage is looked at", () => {
	/** Ticks as the writer's own timer does, every five seconds. */
	const pass = async (t: ReturnType<typeof setup>, seconds: number) => {
		for (let i = 0; i < seconds; i += 5) {
			t.clock.now += 5 * SECOND;
			await t.copies.tick();
		}
	};

	test("once after a start, then only for a change", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.tick();
		expect(t.names()).toEqual([`${id}.json`]);
		const asked = t.storage.asked;
		await pass(t, 600);
		t.clock.now += 3 * DAY;
		await t.copies.tick();
		expect(t.storage.asked).toBe(asked);
	});

	test("about five seconds after the last change", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.tick();
		t.add(id, "One");
		await pass(t, 5);
		expect(t.read(id).entries).toHaveLength(0);
		await pass(t, 5);
		expect(t.read(id).entries).toHaveLength(1);
	});

	test("after a minute when the changes do not stop", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.tick();
		for (let i = 0; i < 12; i++) {
			t.add(id, `${i}`);
			await pass(t, 5);
		}
		expect(t.read(id).entries).toHaveLength(0);
		t.add(id, "last");
		await pass(t, 5);
		expect(t.read(id).entries).toHaveLength(13);
	});

	test("for a name of a kept version, and for thinned ones only once a day or after the backup", async () => {
		const t = setup();
		const id = t.create();
		t.column(id, "text");
		t.databases.history.keepVersion({ id, name: null }, "dev");
		t.clock.now += HOUR;
		t.column(id, "number");
		t.databases.history.keepVersion({ id, name: null }, "dev");
		await t.copies.tick();
		const [newest, older] = t.databases.history.versions(id);
		t.databases.history.keepVersion(
			{ id, versionId: newest?.id, name: "Before" },
			"dev",
		);
		await pass(t, 10);
		expect(t.history(id).versions.map((v) => v.name)).toContain("Before");
		const asked = t.storage.asked;
		t.db.$client
			.prepare("delete from note_database_version where id = ?")
			.run(older?.id);
		await pass(t, 600);
		expect(t.storage.asked).toBe(asked);
		t.backup.lastOk = t.clock.now;
		await pass(t, 5);
		const left = t.history(id).versions.map((v) => v.id);
		expect(left).toContain(newest?.id);
		expect(left).not.toContain(older?.id);
	});

	test("another share gets its own copies when the page backup has written there", async () => {
		const t = setup();
		const id = t.create();
		await t.copies.tick();
		t.backup.lastOk = 1;
		await pass(t, 5);
		const other = join(t.dir, "other");
		mkdirSync(other);
		t.storage.resolved = { kind: "nas", share: "nas", root: other };
		t.backup.lastOk = 2;
		await pass(t, 5);
		expect(readdirSync(join(other, ".databases"))).toEqual([`${id}.json`]);
		expect(t.names()).toEqual([`${id}.json`]);
		// and back: its own file there is still known as its own
		t.storage.resolved = { kind: "local", root: t.root };
		t.add(id, "One");
		await pass(t, 10);
		expect(t.read(id).entries).toHaveLength(1);
		expect(t.aside()).toEqual({});
	});

	test("a storage that is away is waited for, longer each time, without an error of its own", async () => {
		const t = setup();
		const id = t.create();
		t.storage.resolved = { kind: "down", warning: "not mounted" };
		await t.copies.tick();
		await pass(t, (2 * HOUR) / SECOND);
		expect(t.copies.lastError()).toBeNull();
		// 30 s, 1 min, 2, 4, 8, 16, 32 min, then every hour
		expect(t.storage.asked).toBeLessThanOrEqual(10);
		t.storage.resolved = { kind: "local", root: t.root };
		await pass(t, HOUR / SECOND);
		expect(t.names()).toEqual([`${id}.json`]);
	});

	test("a failure is said, tried again later and later, and forgotten once it works", async () => {
		const t = setup();
		t.create();
		writeFileSync(t.folder, "in the way");
		await t.copies.tick();
		expect(t.copies.lastError()).toContain("Databases were not copied");
		const failures = t.errors.length;
		await pass(t, 25);
		expect(t.errors.length).toBe(failures);
		await pass(t, (2 * HOUR) / SECOND);
		expect(t.errors.length - failures).toBeLessThanOrEqual(10);
		rmSync(t.folder);
		await pass(t, HOUR / SECOND);
		expect(t.names()).toHaveLength(1);
		expect(t.copies.lastError()).toBeNull();
	});

	test("stopping waits for the pass that runs", async () => {
		const t = setup();
		t.create();
		const order: string[] = [];
		const running = t.copies.runNow().then(() => order.push("pass"));
		await t.copies.stop();
		order.push("stopped");
		await running;
		expect(order).toEqual(["pass", "stopped"]);
	});
});

describe("a large database", () => {
	test("of 10,000 entries is copied a slice at a time", async () => {
		const t = setup();
		const id = t.create();
		const text = t.column(id, "text");
		const insert = t.db.$client.prepare(
			`insert into note_entry (database_id, id, title, data, sort, created_at, updated_at, bytes)
				values (?, ?, ?, ?, ?, 0, 0, 300)`,
		);
		const data = JSON.stringify({ [text]: "x".repeat(200) });
		t.db.$client.transaction(() => {
			for (let i = 0; i < 10_000; i++) {
				const n = String(i).padStart(11, "0");
				insert.run(id, `e${n}`, `Entry ${i}`, data, `a${n}1`);
			}
		})();
		let turns = 0;
		let done = false;
		const count = () => {
			turns++;
			if (!done) setImmediate(count);
		};
		setImmediate(count);
		await t.make().runNow();
		done = true;
		expect(t.read(id).entries).toHaveLength(10_000);
		// 50 slices, and the file calls
		expect(turns).toBeGreaterThan(50);
	}, 60_000);
});
