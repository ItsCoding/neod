import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0038 (the Assistant, lane A0): every assistant table comes in this one migration. The tables are written with
// IF NOT EXISTS, so running the SQL again on a database that has them keeps every row.
const SQL = readFileSync(
	fileURLToPath(new URL("../../drizzle/0038_assistant.sql", import.meta.url)),
	"utf8",
);

const TABLES: Record<string, string[]> = {
	assistant_chat: [
		"id",
		"title",
		"model",
		"level",
		"state",
		"cost_micros",
		"needs_you",
		"granted_machines",
		"leaf_id",
		"created_at",
		"updated_at",
		"web_granted",
	],
	assistant_message: [
		"id",
		"chat_id",
		"parent_id",
		"role",
		"content",
		"status",
		"run_id",
		"created_at",
	],
	assistant_run: ["id", "chat_id", "state", "steps", "started_at", "ended_at"],
	assistant_usage: [
		"id",
		"chat_id",
		"run_id",
		"model",
		"input_tokens",
		"output_tokens",
		"cache_write_tokens",
		"cache_read_tokens",
		"cost_micros",
		"created_at",
		// Added by 0041_changelogs.
		"source",
	],
	assistant_memory: [
		"id",
		"text",
		"source_chat_id",
		"source_title",
		"manual",
		"created_at",
	],
	assistant_attachment: [
		"id",
		"chat_id",
		"message_id",
		"name",
		"mime",
		"bytes",
		"path",
		"created_at",
	],
	assistant_shot: [
		"id",
		"chat_id",
		"run_id",
		"machine",
		"step_no",
		"width",
		"height",
		"bytes",
		"path",
		"created_at",
	],
};

const columns = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client
		.prepare(`select name from pragma_table_info('${table}')`)
		.pluck()
		.all();

function freshDb() {
	const db = openDb(":memory:");
	runMigrations(db);
	return db;
}

function seedChat(db: ReturnType<typeof openDb>, id = "c1") {
	db.$client
		.prepare(
			"insert into assistant_chat (id, title, model, level, created_at, updated_at) values (?, 'Disk', 'claude-sonnet-5-5', 'normal', 1, 1)",
		)
		.run(id);
}

function seedMessage(db: ReturnType<typeof openDb>, chatId = "c1") {
	db.$client
		.prepare(
			"insert into assistant_message (id, chat_id, parent_id, role, content, status, run_id, created_at) values ('m1', ?, null, 'user', '[]', 'complete', null, 1)",
		)
		.run(chatId);
}

describe("migration 0038_assistant", () => {
	test("creates the seven assistant tables with their columns", () => {
		const db = freshDb();
		for (const [table, expected] of Object.entries(TABLES))
			expect(columns(db, table), table).toEqual(expected);
		db.$client.close();
	});

	test("is in the journal under its own tag, right after 0037, and idx is its position", () => {
		const journal = JSON.parse(
			readFileSync(
				new URL("../../drizzle/meta/_journal.json", import.meta.url),
				"utf8",
			),
		) as { entries: Array<{ idx: number; tag: string }> };
		const at = journal.entries.findIndex((e) => e.tag === "0038_assistant");
		expect(at).toBeGreaterThan(0);
		expect(journal.entries[at - 1]?.tag).toBe("0037_activity_metric");
		expect(journal.entries[at]?.idx).toBe(at);
	});

	test("every table takes a row and gives it back", () => {
		const db = freshDb();
		seedChat(db);
		seedMessage(db);
		db.$client
			.prepare(
				"insert into assistant_run (id, chat_id, state, steps, started_at) values ('r1', 'c1', 'running', 0, 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into assistant_usage (id, chat_id, run_id, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micros, created_at) values ('u1', 'c1', 'r1', 'claude-sonnet-5-5', 10, 5, 2, 3, 42, 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into assistant_memory (id, text, source_chat_id, source_title, manual, created_at) values ('k1', 'The NAS is at 192.168.1.20', 'c1', 'Disk', 0, 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into assistant_attachment (id, chat_id, message_id, name, mime, bytes, path, created_at) values ('a1', 'c1', 'm1', 'log.txt', 'text/plain', 3, '/var/lib/neo/assistant/attachments/a1', 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into assistant_shot (id, chat_id, run_id, machine, step_no, width, height, bytes, path, created_at) values ('s1', 'c1', 'r1', 'vm1', 1, 1280, 800, 9, '/var/lib/neo/assistant/shots/s1.png', 1)",
			)
			.run();

		expect(
			db.$client
				.prepare(
					"select id, title, model, level, state, cost_micros, needs_you, granted_machines, web_granted, leaf_id from assistant_chat",
				)
				.get(),
		).toEqual({
			id: "c1",
			title: "Disk",
			model: "claude-sonnet-5-5",
			level: "normal",
			state: "idle",
			cost_micros: 0,
			needs_you: 0,
			granted_machines: "[]",
			web_granted: 0,
			leaf_id: null,
		});
		expect(
			db.$client
				.prepare(
					"select id, role, content, status, run_id from assistant_message",
				)
				.get(),
		).toEqual({
			id: "m1",
			role: "user",
			content: "[]",
			status: "complete",
			run_id: null,
		});
		expect(
			db.$client
				.prepare("select id, state, steps, ended_at from assistant_run")
				.get(),
		).toEqual({ id: "r1", state: "running", steps: 0, ended_at: null });
		expect(
			db.$client
				.prepare(
					"select input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micros from assistant_usage",
				)
				.get(),
		).toEqual({
			input_tokens: 10,
			output_tokens: 5,
			cache_write_tokens: 2,
			cache_read_tokens: 3,
			cost_micros: 42,
		});
		expect(
			db.$client
				.prepare("select text, source_title, manual from assistant_memory")
				.get(),
		).toEqual({
			text: "The NAS is at 192.168.1.20",
			source_title: "Disk",
			manual: 0,
		});
		expect(
			db.$client
				.prepare("select name, message_id, bytes from assistant_attachment")
				.get(),
		).toEqual({ name: "log.txt", message_id: "m1", bytes: 3 });
		expect(
			db.$client
				.prepare(
					"select machine, step_no, width, height, run_id from assistant_shot",
				)
				.get(),
		).toEqual({
			machine: "vm1",
			step_no: 1,
			width: 1280,
			height: 800,
			run_id: "r1",
		});
		db.$client.close();
	});

	test("running the migration again keeps the rows", () => {
		const db = freshDb();
		seedChat(db);
		seedMessage(db);
		db.$client.exec(SQL);
		expect(
			db.$client.prepare("select count(*) from assistant_chat").pluck().get(),
		).toBe(1);
		expect(
			db.$client
				.prepare("select count(*) from assistant_message")
				.pluck()
				.get(),
		).toBe(1);
		db.$client.close();
	});

	test("deleting a chat removes its messages, runs, attachments and shots; a memory keeps its text and a usage row keeps its cost", () => {
		const db = freshDb();
		seedChat(db);
		seedMessage(db);
		db.$client
			.prepare(
				"insert into assistant_run (id, chat_id, state, steps, started_at) values ('r1', 'c1', 'done', 3, 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into assistant_usage (id, chat_id, run_id, model, cost_micros, created_at) values ('u1', 'c1', 'r1', 'claude-haiku-5-5', 1, 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into assistant_memory (id, text, source_chat_id, source_title, manual, created_at) values ('k1', 'kept', 'c1', 'Disk', 1, 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into assistant_attachment (id, chat_id, message_id, name, mime, bytes, path, created_at) values ('a1', 'c1', 'm1', 'x', 'text/plain', 1, '/p', 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into assistant_shot (id, chat_id, run_id, machine, step_no, width, height, bytes, path, created_at) values ('s1', 'c1', 'r1', 'vm1', 1, 1, 1, 1, '/p', 1)",
			)
			.run();

		db.$client.prepare("delete from assistant_chat where id = 'c1'").run();

		for (const table of [
			"assistant_message",
			"assistant_run",
			"assistant_attachment",
			"assistant_shot",
		])
			expect(
				db.$client.prepare(`select count(*) from ${table}`).pluck().get(),
				table,
			).toBe(0);
		// Spend is history: the row stays with no chat, so the month's total and its warning do not drop.
		expect(
			db.$client
				.prepare("select chat_id, run_id, cost_micros from assistant_usage")
				.all(),
		).toEqual([{ chat_id: null, run_id: "r1", cost_micros: 1 }]);
		expect(
			db.$client
				.prepare("select text, source_chat_id, manual from assistant_memory")
				.get(),
		).toEqual({ text: "kept", source_chat_id: null, manual: 1 });
		db.$client.close();
	});

	test("refuses a message for a chat that does not exist", () => {
		const db = freshDb();
		expect(() => seedMessage(db, "missing")).toThrow(/FOREIGN KEY/);
		db.$client.close();
	});
});
