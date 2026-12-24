// A damaged row is named in the error, and nothing of what it holds: errors are logged.

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import { cid, entry, setup } from "../../test/notes-databases.js";
import { makeDatabaseFile } from "./database-format.js";

/** Cut off in the middle, so that the error of `JSON.parse` would quote it. */
const DAMAGED = "Secretword";

const messageOf = async (run: () => unknown): Promise<string> => {
	try {
		await run();
	} catch (error) {
		return String((error as Error).message);
	}
	return "nothing was thrown";
};

const says = async (run: () => unknown, what: string, id: string) => {
	const message = await messageOf(run);
	expect(message).not.toContain("Secret");
	expect(message).toContain(`The stored ${what} of ${id} is damaged`);
};

async function world() {
	const t = await setup();
	const id = await t.make();
	const one = entry("One");
	const request = {
		id,
		commandId: cid(),
		commands: [{ op: "entry.add" as const, entry: one }],
	};
	await t.dbs.change(request);
	const sql = (text: string, ...values: unknown[]) =>
		t.db.$client.prepare(text).run(...values);
	/** A server that has nothing in memory yet. */
	const anew = () => t.start();
	return { t, id, one: one.id, request, sql, anew };
}

describe("a damaged row", () => {
	test("values of an entry", async () => {
		const { id, one, sql, anew } = await world();
		sql("update note_entry set data = ?", DAMAGED);
		await says(() => anew().databases.entry(id, one), "values", one);
		await says(() => anew().databases.warmTexts(), "values", one);
		await says(() => anew().databases.idsWithText("x"), "values", one);
	});

	test("columns of a database", async () => {
		const { id, sql, anew } = await world();
		sql("update note_database set schema = ?", DAMAGED);
		await says(() => anew().databases.get(id), "database", id);
	});

	test("an entry's list of changes", async () => {
		const { t, id, one, sql } = await world();
		await t.apply(id, {
			op: "entry.set",
			entry: one,
			column: "title",
			value: "Two",
		});
		sql("update note_entry_change set what = ?", DAMAGED);
		await says(
			() => t.dbs.history.entry({ id, entryId: one }),
			"change of an entry",
			one,
		);
		// SQLite reads these lines too; its errors quote nothing.
		const changed = await messageOf(() =>
			t.apply(id, {
				op: "entry.set",
				entry: one,
				column: "title",
				value: "Three",
			}),
		);
		expect(changed).not.toContain("Secret");
	});

	test("the answer remembered for a request", async () => {
		const { id, request, sql, anew } = await world();
		sql("update note_database_request set result = ?", gzipSync(DAMAGED));
		await says(() => anew().dbs.change(request), "answer to a request", id);
	});

	test("a page version that is not JSON although its checksum fits", async () => {
		const { t } = await world();
		const page = await t.notes.create({
			parentId: null,
			kind: "page",
			title: "p",
		});
		const versionId = t.versions.save({
			noteId: page.id,
			at: 1,
			device: "Laptop",
			reason: "edit",
			json: "[]",
		});
		t.db.$client
			.prepare("update note_version set content = ?, sha256 = ? where id = ?")
			.run(
				gzipSync(DAMAGED),
				createHash("sha256").update(DAMAGED).digest("hex"),
				versionId,
			);
		await says(() => t.versions.content(versionId), "page version", versionId);
	});

	test("the copy of a database", async () => {
		const each = vi.fn();
		await says(
			() =>
				makeDatabaseFile(
					{ id: "d" } as never,
					[{ id: "entry1", data: DAMAGED } as never],
					() => [],
					each,
				),
			"values",
			"entry1",
		);
	});
});
