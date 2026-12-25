// Step 2 of 2 of making `test/fixtures/notes-today.json` (see `test/notes-today.ts`): the updates the real editor produced
// go over `/ws/notes/<id>` into the real server, on a database at `TODAY`, and the rows are written out. Skipped unless
// asked for. The fixture is FROZEN: do not make it again to make a failing test pass.
//
//   NEO_MAKE_NOTES_FIXTURE=/tmp/recorded.json pnpm exec vitest run apps/server/src/notes/today-fixture-make.test.ts

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
	dumpTable,
	FIXTURE_PATH,
	type Fixture,
	migrateUpTo,
	NOW,
	type RunningApp,
	startApp,
	TABLES,
	TODAY,
} from "../../test/notes-today.js";
import { openDb } from "../db/open.js";
import { createNoteContentSource } from "./readers.js";

const recordedPath = process.env.NEO_MAKE_NOTES_FIXTURE;

/** Sends the recorded updates as one device and waits until the server has stored the last of them. */
async function replay(running: RunningApp, id: string, updates: string[]) {
	const device = await running.open(id);
	for (const update of updates) {
		running.clock.now += 1000;
		const before = running.store.get(id)?.updatedAt;
		device.sendUpdate(Buffer.from(update, "base64"));
		await vi.waitFor(() =>
			expect(running.store.get(id)?.updatedAt).not.toBe(before),
		);
	}
	return device;
}

describe.skipIf(!recordedPath)("making the frozen notes fixture", () => {
	test("stores the recorded pages through the real server", async () => {
		const recorded = JSON.parse(
			readFileSync(recordedPath as string, "utf8"),
		) as Record<
			"blocks" | "updatesOnly" | "snapshotOnly" | "trashed",
			string[]
		>;
		const db = openDb(join(mkdtempSync(join(tmpdir(), "neo-make-")), "neo.db"));
		migrateUpTo(db, TODAY);
		let made = 0;
		const running = await startApp(db, {
			newId: () => `fixturenote${++made}`,
		});
		const { store, clock } = running;
		clock.now = NOW;

		const garden = store.create({
			parentId: null,
			kind: "folder",
			title: "Garden",
		});
		const plans = store.create({
			parentId: garden.id,
			kind: "folder",
			title: "Plans",
		});
		const page = (parentId: string | null, title: string) =>
			store.create({ parentId, kind: "page", title }).id;
		const ids = {
			blocks: page(plans.id, "Every block"),
			updatesOnly: page(garden.id, "Shopping"),
			snapshotOnly: page(null, "Seed swap"),
			trashed: page(garden.id, "Old list"),
		};
		store.setTags(ids.blocks, ["plan", "spring"]);
		store.setTags(ids.snapshotOnly, ["plan"]);

		/** Closing a page is what makes the server fold its updates into a snapshot. */
		const closed = async (device: { cut(): Promise<void> }, id: string) => {
			await device.cut();
			await vi.waitFor(() => expect(store.loadDoc(id).updates).toHaveLength(0));
		};

		// snapshot and updates on top of it: two visits, the second one still open when the rows are read
		const half = Math.floor(recorded.blocks.length / 2);
		await closed(
			await replay(running, ids.blocks, recorded.blocks.slice(0, half)),
			ids.blocks,
		);
		await replay(running, ids.blocks, recorded.blocks.slice(half));
		// updates only: never closed
		await replay(running, ids.updatesOnly, recorded.updatesOnly);
		// snapshot only
		await closed(
			await replay(running, ids.snapshotOnly, recorded.snapshotOnly),
			ids.snapshotOnly,
		);
		await closed(
			await replay(running, ids.trashed, recorded.trashed),
			ids.trashed,
		);
		clock.now += 1000;
		store.trash(ids.trashed);

		const file = db.$client.prepare(
			"insert into note_file (id, note_id, name, mime, size, sha256, stored_name, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		file.run(
			"fixturefile1",
			ids.blocks,
			"beds.png",
			"image/png",
			68,
			"a".repeat(64),
			"fixturefile1.png",
			NOW,
		);
		file.run(
			"fixturefile2",
			ids.blocks,
			"planting-plan.pdf",
			"application/pdf",
			512,
			"b".repeat(64),
			"fixturefile2.pdf",
			NOW,
		);

		// the text for the search is stored 5 s after the last update of a page that stays open
		await new Promise((resolve) => setTimeout(resolve, 6000));

		const content = createNoteContentSource(store);
		const pages: Fixture["pages"] = {};
		for (const [name, id] of Object.entries(ids))
			pages[name] = { id, content: (await content.slateJson(id)) ?? [] };
		const fixture: Fixture = {
			about:
				"Notes as neod stored them before page versions. Frozen: see apps/server/test/notes-today.ts.",
			schema: TODAY,
			tables: Object.fromEntries(
				TABLES.map((table) => [table, dumpTable(db, table)]),
			) as Fixture["tables"],
			pages,
		};
		mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
		writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, "\t")}\n`);
		await running.close();
		db.$client.close();
	}, 60_000);
});
