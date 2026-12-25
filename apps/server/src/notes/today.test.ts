// The safety net for the notes people already have. A database as neod wrote it before the notes upgrade (the frozen
// fixture of `test/notes-today.ts`, at migration `TODAY`) gets TODAY'S migrations, the app is started on it, and nothing may
// be lost or changed: not by the migrations, not by opening, editing, a restart, the trash or the JSON backup.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import type * as Y from "yjs";
import {
	type Device,
	dumpTable,
	type Fixture,
	insertFixture,
	migrateUpTo,
	NOW,
	type Row,
	type RunningApp,
	readFixture,
	startApp,
	TABLES,
	TODAY,
} from "../../test/notes-today.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appRouter } from "../routers/index.js";
import { createBackupWriter, exportPaths } from "./backup.js";
import { parseBackup } from "./backup-format.js";
import { createNoteContentSource, createNoteTreeReader } from "./readers.js";

const fixture = readFixture();
const LIVE_PAGES = ["blocks", "updatesOnly", "snapshotOnly"] as const;
const ALL_PAGES = [...LIVE_PAGES, "trashed"] as const;
const page = (name: string) => fixture.pages[name] as Fixture["pages"][string];

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** The fixture as a database file, then today's migrations on it. */
function upgraded() {
	const dir = mkdtempSync(join(tmpdir(), "neo-today-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "neo.db");
	const old = openDb(path);
	migrateUpTo(old, TODAY);
	insertFixture(old, fixture);
	old.$client.close();
	const reopen = () => {
		const db = openDb(path);
		cleanup.push(() => {
			if (db.$client.open) db.$client.close();
		});
		runMigrations(db);
		return db;
	};
	return { dir, db: reopen(), reopen };
}

async function running(db: Db) {
	const app = await startApp(db);
	cleanup.push(app.close);
	return app;
}

/** A value as JSON carries it (slate-yjs may hold attributes that are `undefined`). */
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const shown = (device: Device) =>
	json(yTextToSlateElement(device.content).children) as unknown[];

/** The rows of a table, cut to the columns the fixture has (a later migration may add some). */
const fixtureColumns = (db: Db, table: (typeof TABLES)[number]): Row[] => {
	const columns = Object.keys(fixture.tables[table][0] as Row);
	return dumpTable(db, table).map((row) =>
		Object.fromEntries(columns.map((c) => [c, row[c]])),
	);
};
const sorted = (rows: Row[]) => rows.map((r) => JSON.stringify(r)).sort();
const expectTable = (db: Db, table: (typeof TABLES)[number]) =>
	expect(sorted(fixtureColumns(db, table))).toEqual(
		sorted(fixture.tables[table]),
	);

const stored = async (app: RunningApp, name: string) =>
	json(await createNoteContentSource(app.store).slateJson(page(name).id));

/** The text of a top-level block, as the editor's own binding holds it. */
const block = (device: Device, index: number) =>
	(device.content.toDelta() as { insert: Y.XmlText }[])[index]
		?.insert as Y.XmlText;
const appendBlock = (device: Device, text: string) =>
	device.content.applyDelta([
		{ retain: device.content.length },
		...slateNodesToInsertDelta([{ type: "p", children: [{ text }] }] as never),
	] as never);

type TextBlock = { children: { text: string }[] };
/** `content` with `change` applied to the first leaf of one of its blocks. */
function withText(
	content: unknown[],
	index: number,
	change: (text: string) => string,
): unknown[] {
	const out = structuredClone(content) as TextBlock[];
	const leaf = (out[index] as TextBlock).children[0] as { text: string };
	leaf.text = change(leaf.text);
	return out;
}

/** Both sides hold the same document, and it reads as `expected`; so does what is saved. */
async function converged(
	app: RunningApp,
	name: string,
	devices: Device[],
	expected: unknown[],
) {
	await vi.waitFor(async () => {
		for (const device of devices) expect(shown(device)).toEqual(expected);
		expect(await stored(app, name)).toEqual(expected);
	});
}

/** Two devices type at once, then one goes offline, types, and comes back. Returns what the page must read as after it. */
async function editFromTwoDevices(app: RunningApp, name: string) {
	const { id, content } = page(name);
	const desk = await app.open(id);
	const phone = await app.open(id);
	expect(shown(desk)).toEqual(content);
	expect(shown(phone)).toEqual(content);

	// both in the same block before either has heard of the other, and one of them a new block too
	const end = block(phone, 0).length;
	block(desk, 0).insert(0, "desk: ");
	block(phone, 0).insert(end, " (phone)");
	appendBlock(phone, "Added on the phone");
	let expected = [
		...withText(content, 0, (text) => `desk: ${text} (phone)`),
		{ type: "p", children: [{ text: "Added on the phone" }] },
	];
	await converged(app, name, [desk, phone], expected);

	await phone.cut();
	block(phone, 1).insert(0, "offline: ");
	appendBlock(desk, "Added while the phone was away");
	await vi.waitFor(async () =>
		expect(await stored(app, name)).toHaveLength(expected.length + 1),
	);
	const back = await app.open(id, phone.doc);
	expected = [
		...withText(expected, 1, (text) => `offline: ${text}`),
		{ type: "p", children: [{ text: "Added while the phone was away" }] },
	];
	await converged(app, name, [desk, back], expected);
	return expected;
}

const callerOf = (app: RunningApp, db: Db) => {
	const csrf = createCsrf(db, NOW);
	const session = app.session as NonNullable<RunningApp["session"]>;
	return appRouter.createCaller({
		deps: {
			db,
			auth: app.auth,
			clock: () => app.clock.now,
			config: { origins: [], features: ["home", "notes"], version: "1" },
		},
		csrf,
		services: { notes: app.service },
		session,
		ip: "127.0.0.1",
		network: "lan",
		csrfHeader: csrf.token(session.id),
	} as unknown as Context);
};

describe("notes written before the upgrade", () => {
	test("today's migrations leave every row of the notes tables as it was", () => {
		const { db } = upgraded();
		for (const table of TABLES) expectTable(db, table);
		expect(db.$client.pragma("foreign_key_check")).toEqual([]);
	});

	test("every page opens with exactly the content it had, and opening changes nothing", async () => {
		const { db } = upgraded();
		const app = await running(db);
		for (const name of ALL_PAGES)
			expect(await stored(app, name), name).toEqual(page(name).content);
		const devices = new Map<string, Device>();
		for (const name of LIVE_PAGES) {
			const device = await app.open(page(name).id);
			devices.set(name, device);
			expect(shown(device), name).toEqual(page(name).content);
		}
		// past the one-time index backfill, which runs a second after the start
		await new Promise((resolve) => setTimeout(resolve, 1500));
		for (const table of TABLES) expectTable(db, table);
		// a page in the trash is not served
		await expect(app.open(page("trashed").id)).rejects.toThrow();
	}, 20_000);

	test("two devices edit every page at once and after one was offline, and the pages hold it after a restart", async () => {
		const upgrade = upgraded();
		let app = await running(upgrade.db);
		app.clock.now = NOW + 60_000;
		const expected = new Map<string, unknown[]>();
		for (const name of LIVE_PAGES)
			expected.set(name, await editFromTwoDevices(app, name));
		await app.close();
		upgrade.db.$client.close();

		const db = upgrade.reopen();
		app = await running(db);
		for (const name of LIVE_PAGES) {
			const device = await app.open(page(name).id);
			expect(shown(device), name).toEqual(expected.get(name));
		}
		expect(await stored(app, "trashed")).toEqual(page("trashed").content);
		// only what an edit writes has changed: when each edited page was changed last, and its text for the search
		const before = new Map(fixture.tables.note.map((row) => [row.id, row]));
		const edited = new Set(LIVE_PAGES.map((name) => page(name).id));
		const after = fixtureColumns(db, "note");
		expect(after).toHaveLength(before.size);
		for (const row of after) {
			const was = before.get(row.id) as Row;
			if (!edited.has(row.id as string)) expect(row).toEqual(was);
			else {
				expect({ ...row, updated_at: 0, plain_text: "" }).toEqual({
					...was,
					updated_at: 0,
					plain_text: "",
				});
				expect(row.updated_at).toBe(NOW + 60_000);
				expect(row.plain_text).toContain("added on the phone");
			}
		}
		expectTable(db, "note_tag");
		expectTable(db, "note_file");
	}, 30_000);

	test("the trash gives back a page that was in it, and one that is put there now", async () => {
		const { db } = upgraded();
		const app = await running(db);
		const notes = callerOf(app, db).notes;

		await notes.restore({ id: page("trashed").id });
		const old = await app.open(page("trashed").id);
		expect(shown(old)).toEqual(page("trashed").content);

		await notes.trash({ id: page("blocks").id });
		await expect(app.open(page("blocks").id)).rejects.toThrow();
		await notes.restore({ id: page("blocks").id });
		const again = await app.open(page("blocks").id);
		expect(shown(again)).toEqual(page("blocks").content);
		expectTable(db, "note_tag");
		expectTable(db, "note_file");
	});

	test("the JSON backup of each page has the content it had, plus the edits", async () => {
		const { db, dir } = upgraded();
		const app = await running(db);
		const tree = createNoteTreeReader(app.store);
		const root = join(dir, "copy");
		const errors: unknown[] = [];
		const writer = createBackupWriter({
			tree,
			content: createNoteContentSource(app.store),
			files: {
				lookup(id) {
					const row = db.$client
						.prepare("select name, stored_name from note_file where id = ?")
						.get(id) as { name: string; stored_name: string } | undefined;
					return row ? { name: row.name, storedName: row.stored_name } : null;
				},
			},
			root: async () => ({ kind: "local", root }),
			clock: () => app.clock.now,
			onError: (_what, error) => errors.push(error),
		});
		cleanup.push(() => writer.stop());
		const copy = async () => {
			writer.scheduleAll();
			await writer.flushAll();
			expect(errors).toEqual([]);
			const paths = exportPaths(tree.nodes());
			return (name: string) => {
				const path = paths.get(page(name).id) as string[];
				const parsed = parseBackup(readFileSync(join(root, ...path)));
				if (!parsed.ok) throw new Error(parsed.reason);
				return parsed.file;
			};
		};

		let read = await copy();
		for (const name of ALL_PAGES)
			expect(read(name).content, name).toEqual(page(name).content);
		expect(read("blocks").files.map((f) => f.id)).toEqual([
			"fixturefile1",
			"fixturefile2",
		]);
		expect(read("blocks").tags).toEqual(["plan", "spring"]);
		expect(read("blocks").ancestors.map((a) => a.title)).toEqual([
			"Garden",
			"Plans",
		]);

		const expected = new Map<string, unknown[]>();
		for (const name of LIVE_PAGES)
			expected.set(name, await editFromTwoDevices(app, name));
		read = await copy();
		for (const name of LIVE_PAGES)
			expect(read(name).content, name).toEqual(expected.get(name));
		expect(read("trashed").content).toEqual(page("trashed").content);
	}, 30_000);
});
