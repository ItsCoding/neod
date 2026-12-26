import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0065 (notifications): `push_subscription`, `notification_log`, `notification_state`.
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
		.all();

describe("migration 0065_notifications", () => {
	test("is in the journal with a later `when` than the entry before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0065_notifications");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBe(1793500065000);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("a fresh database has the tables, and migrating twice is harmless", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		expect(columns(db, "push_subscription")).toEqual([
			"id",
			"endpoint",
			"p256dh",
			"auth",
			"name",
			"created_at",
			"last_ok_at",
			"last_error",
			// 0159
			"device_id",
		]);
		expect(columns(db, "notification_log")).toEqual([
			"id",
			"event_key",
			"channel",
			"at",
			"result",
			"error",
		]);
		expect(columns(db, "notification_state")).toEqual([
			"key",
			"since",
			"last_sent_at",
		]);
	});

	test("an endpoint can be subscribed once", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const insert = db.$client.prepare(
			"insert into push_subscription (id, endpoint, p256dh, auth, name, created_at) values (?, ?, 'k', 'a', 'n', 1)",
		);
		insert.run("a", "https://fcm.googleapis.com/x");
		expect(() => insert.run("b", "https://fcm.googleapis.com/x")).toThrow();
	});
});
