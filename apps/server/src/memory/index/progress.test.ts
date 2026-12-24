import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openProgress, type Progress } from "./progress.js";

let dir: string;
let progress: Progress;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-index-"));
	progress = openProgress(dir);
});
afterEach(async () => {
	progress.close();
	await rm(dir, { recursive: true, force: true });
});

const key = { session: "s1", number: 3, part: 1 };
const reopen = () => {
	progress.close();
	progress = openProgress(dir);
};

describe("progress", () => {
	it("keeps the watermark over a reopen", () => {
		expect(progress.last("s1")).toBe(0);
		progress.set("s1", "p1", 500);
		progress.set("s2", "p2", 7);
		progress.set("s1", "p1", 620);
		reopen();
		expect(progress.last("s1")).toBe(620);
		expect(progress.all()).toEqual([
			{ session: "s1", project: "p1", last: 620 },
			{ session: "s2", project: "p2", last: 7 },
		]);
	});

	it("holds no text: only id and number columns", async () => {
		const db = new Database(join(dir, "progress.db"), { readonly: true });
		const columns = db
			.prepare(
				"select p.name, p.type from sqlite_schema s, pragma_table_info(s.name) p where s.type = 'table'",
			)
			.all() as { name: string; type: string }[];
		db.close();
		expect(columns.length).toBeGreaterThan(0);
		for (const { name, type } of columns)
			expect(
				type === "INTEGER" || ["session", "project"].includes(name),
				name,
			).toBe(true);
		expect((await stat(join(dir, "progress.db"))).mode & 0o777).toBe(0o600);
	});

	it("counts an attempt that never finished as a crash", () => {
		expect(progress.crashes(key)).toBe(0);
		for (let time = 1; time <= 3; time++) {
			progress.trying(key);
			// the process dies: nothing clears the note, and nothing is closed
			const died = progress;
			progress = openProgress(dir);
			died.abandon();
			expect(progress.crashes(key)).toBe(time);
		}
		expect(progress.crashes({ ...key, part: 0 })).toBe(0);
	});

	it("counts no finished attempt and no clean close as a crash", () => {
		progress.trying(key);
		progress.trying(null);
		reopen();
		progress.trying(key);
		reopen();
		expect(progress.crashes(key)).toBe(0);
	});

	it("counts a failure that was noticed", () => {
		progress.crashed(key);
		progress.crashed(key);
		reopen();
		expect(progress.crashes(key)).toBe(2);
	});

	it("remembers what is left out", () => {
		expect(progress.skipped(key)).toBe(false);
		progress.skip(key);
		progress.skip(key);
		reopen();
		expect(progress.skipped(key)).toBe(true);
		expect(progress.skippedCount()).toBe(1);
	});

	it("forgets removed sessions and projects with their notes", () => {
		progress.set("s1", "p1", 1);
		progress.set("s2", "p2", 2);
		progress.set("s3", "p2", 3);
		progress.skip(key);
		progress.skip({ session: "s2", number: 1, part: 0 });
		progress.trying({ session: "s3", number: 1, part: 0 });
		progress.remove(["s1", "nobody"]);
		expect(progress.skippedCount()).toBe(1);
		progress.removeProject("p2");
		expect(progress.all()).toEqual([]);
		expect(progress.skippedCount()).toBe(0);
		const died = progress;
		progress = openProgress(dir);
		died.abandon();
		expect(progress.crashes({ session: "s3", number: 1, part: 0 })).toBe(0);
	});
});
