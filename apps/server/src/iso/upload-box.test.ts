import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { UploadStore } from "./upload.js";

// An upload for box 2: the name is looked for in box 2's library, the room is asked of box 2's pool, and the box is kept in the row so
// that an upload that outlives a restart of neod still goes to the same library.

let host: TestHost;
let dir: string;
let needs: Array<Record<string, unknown>>;
let store: UploadStore;
let db: ReturnType<typeof openDb>;

beforeEach(async () => {
	host = await startTestHost();
	dir = mkdtempSync(join(tmpdir(), "neo-uploads-box-"));
	db = openDb(":memory:");
	runMigrations(db);
	needs = [];
	store = new UploadStore({
		db,
		dir: join(dir, "staging"),
		clock: () => 1_800_000_000_000,
		guard: {
			check: async (need) => {
				needs.push(need as unknown as Record<string, unknown>);
				return () => {};
			},
		},
		driver: host.composite,
	});
});
afterEach(async () => {
	await host.stop();
	rmSync(dir, { recursive: true, force: true });
});

const data = Buffer.from("0123456789");

describe("an upload for box 2", () => {
	test("asks box 2's pool and hands the box on at the end", async () => {
		const { uploadId } = await store.begin({
			name: "two.iso",
			sizeBytes: data.length,
			box: host.box.id,
		});
		expect(needs).toEqual([
			{ bytes: 2 * data.length, purpose: "upload", box: host.box.id },
		]);
		await store.write(uploadId, 0, Readable.from([data]), data.length);
		const staged = await store.finish(uploadId);
		expect(staged).toMatchObject({ name: "two.iso", box: host.box.id });
	});

	test("an upload for box 1 looks as it always did", async () => {
		const { uploadId } = await store.begin({
			name: "one.iso",
			sizeBytes: data.length,
		});
		expect(needs).toEqual([{ bytes: 2 * data.length, purpose: "upload" }]);
		await store.write(uploadId, 0, Readable.from([data]), data.length);
		expect(await store.finish(uploadId)).not.toHaveProperty("box");
	});

	test("the name is free on the other box's library", async () => {
		await host.box.vm.createVolume("neo-iso", "taken.iso", 2 ** 20, "raw");
		await expect(
			store.begin({ name: "taken.iso", sizeBytes: 1, box: host.box.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await store.begin({ name: "taken.iso", sizeBytes: 1 });
	});

	test("an unknown box is refused", async () => {
		await expect(
			store.begin({ name: "x.iso", sizeBytes: 1, box: "box-0000ffff" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(needs).toEqual([]);
	});
});
