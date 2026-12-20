import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0045 (image projects): the `image_project` and `image_build` tables.
const TAG = "0045_image_projects";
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

describe(`migration ${TAG}`, () => {
	test("is in the journal after 0044 with a later `when` and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0044_stack_files");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("creates image_project and image_build with their columns", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		expect(columns(db, "image_project")).toEqual([
			"id",
			"name",
			"dockerfile",
			"build_args",
			"created_at",
			"updated_at",
			// 0061 (apps)
			"folder",
			"app_template",
			"app_state",
			"offload_share",
			"last_activity_at",
		]);
		expect(columns(db, "image_build")).toEqual([
			"id",
			"project_id",
			"number",
			"state",
			"started_at",
			"finished_at",
			"image_id",
			"size_bytes",
			"files_commit",
			"files_note",
			"job_id",
			"error",
		]);
	});

	test("a project name is unique and a build number is unique per project", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const project = db.$client.prepare(
			"insert into image_project (id, name, created_at, updated_at) values (?, ?, 1, 1)",
		);
		project.run("p1", "hello");
		expect(() => project.run("p2", "hello")).toThrow(/UNIQUE/);
		project.run("p2", "other");
		const build = db.$client.prepare(
			"insert into image_build (id, project_id, number, state) values (?, ?, ?, 'queued')",
		);
		build.run("b1", "p1", 1);
		expect(() => build.run("b2", "p1", 1)).toThrow(/UNIQUE/);
		build.run("b3", "p2", 1);
	});

	test("defaults: Dockerfile and no build args", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		db.$client
			.prepare(
				"insert into image_project (id, name, created_at, updated_at) values ('p1', 'hello', 1, 1)",
			)
			.run();
		expect(
			db.$client
				.prepare("select dockerfile, build_args from image_project")
				.get(),
		).toEqual({ dockerfile: "Dockerfile", build_args: "{}" });
	});

	test("runs twice without error and keeps the integrity check", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		expect(db.$client.pragma("integrity_check", { simple: true })).toBe("ok");
	});
});
