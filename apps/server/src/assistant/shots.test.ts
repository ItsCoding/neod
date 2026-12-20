import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { testPng } from "../../../../tests/support/png.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { assistantChat } from "../db/schema.js";
import { createShots } from "./shots.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-shots-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	for (const id of ["c1", "c2"]) {
		db.insert(assistantChat)
			.values({
				id,
				title: id,
				model: "claude-sonnet-5-5",
				level: "normal",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
	}
	return { db, shots: createShots(db, join(dir, "shots"), () => 1234) };
}

describe("shots", () => {
	test("saves a PNG as a 0600 file and a row, and reads the same bytes back", async () => {
		const { db, shots } = setup();
		const png = testPng(64, 48, 7);
		const saved = await shots.save(png, {
			chatId: "c1",
			runId: "r1",
			machine: "vm1",
			stepNo: 3,
		});
		expect(saved).toMatchObject({ width: 64, height: 48 });
		const row = db.$client
			.prepare("select * from assistant_shot where id = ?")
			.get(saved.id) as Record<string, unknown>;
		expect(row).toMatchObject({
			chat_id: "c1",
			run_id: "r1",
			machine: "vm1",
			step_no: 3,
			width: 64,
			height: 48,
			bytes: png.length,
			created_at: 1234,
		});
		const path = String(row.path);
		expect(path.startsWith(join(dir, "shots"))).toBe(true);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "shots")).mode & 0o777).toBe(0o700);
		expect((await shots.read(saved.id))?.equals(png)).toBe(true);
	});

	test("an unknown id reads as undefined, including an id that looks like a path", async () => {
		const { shots } = setup();
		expect(await shots.read("nope")).toBeUndefined();
		expect(await shots.read("../../etc/passwd")).toBeUndefined();
		expect(await shots.read("")).toBeUndefined();
		expect(await shots.meta("nope")).toBeUndefined();
	});

	test("a row whose file is gone reads as undefined", async () => {
		const { db, shots } = setup();
		const saved = await shots.save(testPng(8, 8), {
			chatId: "c1",
			runId: null,
			machine: "vm1",
			stepNo: 1,
		});
		rmSync(
			String(
				db.$client.prepare("select path from assistant_shot").pluck().get(),
			),
		);
		expect(await shots.read(saved.id)).toBeUndefined();
	});

	test("refuses bytes that are not a PNG and writes nothing", async () => {
		const { db, shots } = setup();
		await expect(
			shots.save(Buffer.from("not a png"), {
				chatId: "c1",
				runId: null,
				machine: "vm1",
				stepNo: 1,
			}),
		).rejects.toThrow(/not a PNG/);
		expect(
			db.$client.prepare("select count(*) as n from assistant_shot").get(),
		).toEqual({ n: 0 });
	});

	test("meta tells the chat a shot belongs to, without the path", async () => {
		const { shots } = setup();
		const saved = await shots.save(testPng(8, 8), {
			chatId: "c2",
			runId: "r1",
			machine: "vm9",
			stepNo: 2,
		});
		const meta = await shots.meta(saved.id);
		expect(meta).toEqual({
			id: saved.id,
			chatId: "c2",
			runId: "r1",
			machine: "vm9",
			stepNo: 2,
			width: 8,
			height: 8,
		});
	});

	test("removeChat deletes the files and rows of one chat only", async () => {
		const { db, shots } = setup();
		const mine = await shots.save(testPng(8, 8), {
			chatId: "c1",
			runId: null,
			machine: "m",
			stepNo: 1,
		});
		const other = await shots.save(testPng(8, 8), {
			chatId: "c2",
			runId: null,
			machine: "m",
			stepNo: 1,
		});
		const minePath = String(
			db.$client
				.prepare("select path from assistant_shot where id = ?")
				.pluck()
				.get(mine.id),
		);
		await shots.removeChat("c1");
		expect(existsSync(minePath)).toBe(false);
		expect(await shots.read(mine.id)).toBeUndefined();
		expect(await shots.read(other.id)).toBeDefined();
	});
});
