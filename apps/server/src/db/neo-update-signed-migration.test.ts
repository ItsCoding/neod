import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0080: the signed self-update (source, channel, signer and reason of a run; manifest and signature of an upload).
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const columns = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client
		.prepare(`select name from pragma_table_info('${table}') order by cid`)
		.pluck()
		.all() as string[];

describe("migration 0080_neo_update_signed", () => {
	// Not "right after 0073": a parallel branch may add its own migrations before this one, and the journal then moves on.
	test("is in the journal after the preceding entry, with the next `idx` and a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0080_neo_update_signed");
		expect(at).toBeGreaterThan(0);
		const before = entries[at - 1];
		expect(before).toBeDefined();
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at]?.idx).toBe((before?.idx ?? -2) + 1);
		expect(entries[at]?.when).toBeGreaterThan(before?.when ?? Number.MAX_VALUE);
	});

	test("adds the columns, keeps old rows readable, and running twice is fine", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		expect(columns(db, "neo_update")).toEqual(
			expect.arrayContaining(["source", "channel", "signed_by", "reason"]),
		);
		expect(columns(db, "neo_update_upload")).toEqual(
			expect.arrayContaining(["source", "manifest", "signature"]),
		);
		// an upload row written the old way gets the default source
		db.$client
			.prepare(
				"insert into neo_update_upload (id, file_name, size_bytes, received_bytes, state, created_at, updated_at) values ('a', 'x', 1, 1, 'open', 1, 1)",
			)
			.run();
		expect(
			db.$client
				.prepare("select source from neo_update_upload where id = 'a'")
				.pluck()
				.get(),
		).toBe("upload");
		// a run written the old way has no source, channel, signer or reason
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at) values ('b', 'update', '1.0.0', '1.1.0', 'running', 1, 1, 'owner', 1)",
			)
			.run();
		expect(
			db.$client
				.prepare(
					"select source, channel, signed_by, reason from neo_update where id = 'b'",
				)
				.get(),
		).toEqual({ source: null, channel: null, signed_by: null, reason: null });
	});
});
