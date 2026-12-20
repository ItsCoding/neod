import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createMockVm, type VmDriver } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { permissiveGuard } from "../machines/guard.js";
import { UploadError, UploadStore } from "./upload.js";

const T0 = 1_800_000_000_000;
let now = T0;
let dir: string;
let db: Db;
let driver: VmDriver;
let store: UploadStore;
let guardRefuses = false;
/** How many reservations the guard has handed out and not got back. */
let held = 0;

beforeEach(() => {
	now = T0;
	guardRefuses = false;
	held = 0;
	dir = mkdtempSync(join(tmpdir(), "neo-uploads-"));
	db = openDb(":memory:");
	runMigrations(db);
	driver = createMockVm();
	store = new UploadStore({
		db,
		dir: join(dir, "staging"),
		clock: () => now,
		guard: {
			check: async () => {
				if (guardRefuses) throw new NeoError("CONFLICT", "Not enough room");
				held += 1;
				return () => {
					held -= 1;
				};
			},
		},
		driver,
	});
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const body = (bytes: Buffer) => Readable.from([bytes]);
const code = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) =>
			error instanceof NeoError
				? error.code
				: error instanceof UploadError
					? error.status
					: "other",
	);
const data = Buffer.from("0123456789abcdefghij");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const staged = (id: string) => join(dir, "staging", `${id}.part`);

describe("UploadStore.begin", () => {
	test("creates a 0600 staging file with a random id unrelated to the name", async () => {
		const { uploadId } = await store.begin({
			name: "my.iso",
			sizeBytes: data.length,
		});
		expect(uploadId).toMatch(/^[a-f0-9]{32}$/);
		expect(statSync(staged(uploadId)).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "staging")).mode & 0o777).toBe(0o700);
		expect(store.status(uploadId)).toEqual({
			receivedBytes: 0,
			sizeBytes: data.length,
		});
	});

	test.each([
		"../x.iso",
		"-x.iso",
		"a/b.iso",
		"x.iso\n",
		"",
		"a b;rm.iso",
		"x".repeat(300),
	])("refuses the hostile name %j", async (name) => {
		expect(await code(store.begin({ name, sizeBytes: 10 }))).toBe("INVALID");
		expect(existsSync(join(dir, "staging"))).toBe(false);
	});

	test.each([0, -1, 1.5, Number.NaN, 2 ** 40])("refuses size %j", async (s) => {
		expect(await code(store.begin({ name: "a.iso", sizeBytes: s }))).toBe(
			"INVALID",
		);
	});

	test("a name already in the library or in another open upload is a CONFLICT", async () => {
		expect(
			await code(
				store.begin({ name: "virtio-win-0.1.266.iso", sizeBytes: 10 }),
			),
		).toBe("CONFLICT");
		await store.begin({ name: "a.iso", sizeBytes: 10 });
		expect(await code(store.begin({ name: "a.iso", sizeBytes: 10 }))).toBe(
			"CONFLICT",
		);
	});

	test("two begins of the same name at the same moment: one wins (M-3)", async () => {
		const results = await Promise.allSettled([
			store.begin({ name: "race.iso", sizeBytes: 10 }),
			store.begin({ name: "race.iso", sizeBytes: 10 }),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		const lost = results.find((r) => r.status === "rejected");
		expect((lost as PromiseRejectedResult).reason).toMatchObject({
			code: "CONFLICT",
		});
	});

	test("the disk guard can refuse and no file is left", async () => {
		guardRefuses = true;
		expect(await code(store.begin({ name: "a.iso", sizeBytes: 10 }))).toBe(
			"CONFLICT",
		);
		expect(existsSync(join(dir, "staging"))).toBe(false);
	});
});

describe("UploadStore disk room", () => {
	test("an open upload keeps its room promised until it is aborted or finished and copied", async () => {
		const a = await store.begin({ name: "a.iso", sizeBytes: 4 });
		const b = await store.begin({ name: "b.iso", sizeBytes: 4 });
		expect(held).toBe(2);
		await store.abort(a.uploadId);
		expect(held).toBe(1);
		await store.write(b.uploadId, 0, body(Buffer.from("abcd")), 4);
		await store.finish(b.uploadId);
		// the library copy is still being made
		expect(held).toBe(1);
		store.releaseSpace(b.uploadId);
		store.releaseSpace(b.uploadId);
		expect(held).toBe(0);
	});

	test("a swept idle upload and a finishing one whose file is gone give their room back", async () => {
		await store.begin({ name: "old.iso", sizeBytes: 4 });
		const done = await store.begin({ name: "done.iso", sizeBytes: 4 });
		await store.write(done.uploadId, 0, body(Buffer.from("abcd")), 4);
		await store.finish(done.uploadId);
		rmSync(staged(done.uploadId));
		now += 25 * 3_600_000;
		await store.sweep(new Set());
		expect(held).toBe(0);
	});
});

describe("UploadStore.write", () => {
	test("appends chunks in order and reports the new length", async () => {
		const { uploadId } = await store.begin({
			name: "a.iso",
			sizeBytes: data.length,
		});
		expect(await store.write(uploadId, 0, body(data.subarray(0, 8)), 8)).toBe(
			8,
		);
		expect(
			await store.write(uploadId, 8, body(data.subarray(8)), data.length - 8),
		).toBe(data.length);
		expect(store.status(uploadId).receivedBytes).toBe(data.length);
	});

	test("a wrong offset is 409 with the real length and changes nothing", async () => {
		const { uploadId } = await store.begin({
			name: "a.iso",
			sizeBytes: data.length,
		});
		await store.write(uploadId, 0, body(data.subarray(0, 8)), 8);
		const error = await store
			.write(uploadId, 3, body(data.subarray(3, 8)), 5)
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(UploadError);
		expect((error as UploadError).status).toBe(409);
		expect((error as UploadError).receivedBytes).toBe(8);
		expect(statSync(staged(uploadId)).size).toBe(8);
	});

	test("going past the declared size is 413 and the file is unchanged", async () => {
		const { uploadId } = await store.begin({ name: "a.iso", sizeBytes: 10 });
		expect(await code(store.write(uploadId, 0, body(data), data.length))).toBe(
			413,
		);
		expect(statSync(staged(uploadId)).size).toBe(0);
		expect(store.status(uploadId).receivedBytes).toBe(0);
	});

	test("a body longer than its declared length is 413", async () => {
		const { uploadId } = await store.begin({
			name: "a.iso",
			sizeBytes: data.length,
		});
		expect(await code(store.write(uploadId, 0, body(data), 5))).toBe(413);
		expect(store.status(uploadId).receivedBytes).toBe(0);
	});

	test("an interrupted chunk keeps received_bytes and the upload resumes", async () => {
		const { uploadId } = await store.begin({
			name: "a.iso",
			sizeBytes: data.length,
		});
		await store.write(uploadId, 0, body(data.subarray(0, 8)), 8);
		const broken = new Readable({
			read() {
				this.push(data.subarray(8, 12));
				this.destroy(new Error("connection reset"));
			},
		});
		expect(await code(store.write(uploadId, 8, broken, 12))).toBe(400);
		expect(store.status(uploadId).receivedBytes).toBe(8);
		await store.write(uploadId, 8, body(data.subarray(8)), data.length - 8);
		await store.finish(uploadId, sha(data));
	});

	test("a short body is refused and does not move the counter", async () => {
		const { uploadId } = await store.begin({
			name: "a.iso",
			sizeBytes: data.length,
		});
		expect(
			await code(store.write(uploadId, 0, body(data.subarray(0, 4)), 8)),
		).toBe(400);
		expect(store.status(uploadId).receivedBytes).toBe(0);
	});

	test.each(["../../etc/passwd", "x", "", "A".repeat(32)])(
		"an id like %j is not an upload",
		async (id) => {
			expect(await code(store.write(id, 0, body(data), 1))).toBe("NOT_FOUND");
			expect(() => store.status(id)).toThrow(NeoError);
		},
	);

	test.each([-1, 1.5, Number.NaN])("offset %j is 400", async (offset) => {
		const { uploadId } = await store.begin({ name: "a.iso", sizeBytes: 10 });
		expect(await code(store.write(uploadId, offset, body(data), 1))).toBe(400);
	});

	test("concurrent chunks at the same offset: one wins, one gets 409", async () => {
		const { uploadId } = await store.begin({
			name: "a.iso",
			sizeBytes: data.length,
		});
		const results = await Promise.all([
			code(store.write(uploadId, 0, body(data.subarray(0, 8)), 8)),
			code(store.write(uploadId, 0, body(data.subarray(0, 8)), 8)),
		]);
		expect(results.filter((r) => r === 409).length).toBe(1);
		expect(store.status(uploadId).receivedBytes).toBe(8);
	});
});

describe("UploadStore.finish and abort", () => {
	async function full(name = "a.iso") {
		const { uploadId } = await store.begin({ name, sizeBytes: data.length });
		await store.write(uploadId, 0, body(data), data.length);
		return uploadId;
	}

	test("finish before all bytes arrived is a CONFLICT", async () => {
		const { uploadId } = await store.begin({
			name: "a.iso",
			sizeBytes: data.length,
		});
		await store.write(uploadId, 0, body(data.subarray(0, 8)), 8);
		expect(await code(store.finish(uploadId))).toBe("CONFLICT");
		expect(existsSync(staged(uploadId))).toBe(true);
	});

	test("a complete upload hands over the staging file", async () => {
		const id = await full();
		const result = await store.finish(id, sha(data));
		expect(result).toEqual({
			file: staged(id),
			name: "a.iso",
			sizeBytes: data.length,
		});
		// it is being copied: no more chunks, no abort
		expect(await code(store.write(id, 0, body(data), 1))).toBe(404);
		expect(await code(store.abort(id))).toBe("CONFLICT");
		await store.reopen(id);
		expect(store.status(id).receivedBytes).toBe(data.length);
	});

	test("a wrong checksum deletes the staging file", async () => {
		const id = await full();
		expect(await code(store.finish(id, sha(Buffer.from("other"))))).toBe(
			"INVALID",
		);
		expect(existsSync(staged(id))).toBe(false);
		expect(() => store.status(id)).toThrow(NeoError);
	});

	test("a name taken since begin discards the upload", async () => {
		const id = await full("fresh.iso");
		await driver.createVolume("neo-iso", "fresh.iso", 10, "raw");
		expect(await code(store.finish(id))).toBe("CONFLICT");
		expect(existsSync(staged(id))).toBe(false);
	});

	test("abort removes the file; a second abort is fine", async () => {
		const id = await full();
		await store.abort(id);
		expect(existsSync(staged(id))).toBe(false);
		await store.abort(id);
		expect(await code(store.finish(id))).toBe("NOT_FOUND");
	});
});

describe("UploadStore.sweep", () => {
	test("removes uploads idle for a day, keeps fresh ones, and drops orphan files", async () => {
		const old = await store.begin({ name: "old.iso", sizeBytes: 10 });
		now += 23 * 3_600_000;
		const fresh = await store.begin({ name: "new.iso", sizeBytes: 10 });
		now += 2 * 3_600_000;
		const { writeFileSync } = await import("node:fs");
		const orphan = join(dir, "staging", `${"c".repeat(32)}.part`);
		writeFileSync(orphan, "x");
		writeFileSync(join(dir, "staging", "keep.txt"), "x");
		await store.sweep(new Set());
		expect(existsSync(staged(old.uploadId))).toBe(false);
		expect(existsSync(staged(fresh.uploadId))).toBe(true);
		expect(existsSync(orphan)).toBe(false);
		expect(existsSync(join(dir, "staging", "keep.txt"))).toBe(true);
	});

	test("a download file (dl-<jobId>.part) left behind for a day is removed, a young one stays", async () => {
		const { mkdirSync, utimesSync, writeFileSync } = await import("node:fs");
		mkdirSync(join(dir, "staging"), { recursive: true });
		const stale = join(dir, "staging", "dl-abcdefghijkl.part");
		const young = join(dir, "staging", "dl-mnopqrstuvwx.part");
		for (const f of [stale, young]) writeFileSync(f, "x");
		utimesSync(
			stale,
			(T0 - 2 * 86_400_000) / 1000,
			(T0 - 2 * 86_400_000) / 1000,
		);
		utimesSync(young, (T0 - 3_600_000) / 1000, (T0 - 3_600_000) / 1000);
		await store.sweep(new Set());
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(young)).toBe(true);
	});

	test("a finishing upload that no job has had for a day is aborted: its file and its name are free again; one with a job stays", async () => {
		const stuck = await store.begin({ name: "stuck.iso", sizeBytes: 4 });
		await store.write(stuck.uploadId, 0, body(Buffer.from("abcd")), 4);
		await store.finish(stuck.uploadId);
		const busy = await store.begin({ name: "busy.iso", sizeBytes: 4 });
		await store.write(busy.uploadId, 0, body(Buffer.from("abcd")), 4);
		await store.finish(busy.uploadId);
		// a young finishing upload is left alone (its job may be starting)
		await store.sweep(new Set());
		expect(existsSync(staged(stuck.uploadId))).toBe(true);
		now += 25 * 3_600_000;
		await store.sweep(new Set([busy.uploadId]));
		expect(existsSync(staged(stuck.uploadId))).toBe(false);
		expect(existsSync(staged(busy.uploadId))).toBe(true);
		await store.begin({ name: "stuck.iso", sizeBytes: 4 });
	});

	test("a finishing upload whose file is gone becomes done and its row expires", async () => {
		const { uploadId } = await store.begin({ name: "a.iso", sizeBytes: 4 });
		await store.write(uploadId, 0, body(Buffer.from("abcd")), 4);
		await store.finish(uploadId);
		rmSync(staged(uploadId));
		await store.sweep(new Set());
		expect(() => store.status(uploadId)).toThrow(NeoError);
		now += 2 * 3_600_000;
		await store.sweep(new Set());
		// the name is free again
		await store.begin({ name: "a.iso", sizeBytes: 4 });
	});
});

describe("UploadStore disk room, written bytes and restarts (2c.0)", () => {
	function recordingStore() {
		const written: number[] = [];
		const restored: Array<{ bytes: number; writtenBytes: number }> = [];
		let released = 0;
		const guard = {
			check: async () => {
				const release = Object.assign(
					() => {
						released += 1;
					},
					{ progress: (bytes: number) => written.push(bytes) },
				);
				return release;
			},
			restore: async (need: { bytes: number; writtenBytes: number }) => {
				restored.push({ bytes: need.bytes, writtenBytes: need.writtenBytes });
				return Object.assign(
					() => {
						released += 1;
					},
					{ progress: (bytes: number) => written.push(bytes) },
				);
			},
		};
		const make = () =>
			new UploadStore({
				db,
				dir: join(dir, "staging"),
				clock: () => now,
				guard,
				driver,
			});
		return { written, restored, released: () => released, make };
	}

	test("a reservation shrinks as the upload writes: the guard hears the received bytes after every chunk", async () => {
		const r = recordingStore();
		const s = r.make();
		const { uploadId } = await s.begin({ name: "w.iso", sizeBytes: 8 });
		await s.write(uploadId, 0, body(Buffer.from("abcd")), 4);
		await s.write(uploadId, 4, body(Buffer.from("efgh")), 4);
		expect(r.written).toEqual([4, 8]);
	});

	test("a chunk that did not arrive reports nothing", async () => {
		const r = recordingStore();
		const s = r.make();
		const { uploadId } = await s.begin({ name: "w.iso", sizeBytes: 8 });
		await code(s.write(uploadId, 0, body(Buffer.from("ab")), 4));
		expect(r.written).toEqual([]);
	});

	test("the library copy reports through the room of the upload", async () => {
		const r = recordingStore();
		const s = r.make();
		const { uploadId } = await s.begin({ name: "w.iso", sizeBytes: 4 });
		s.room(uploadId)?.progress?.(6);
		expect(r.written).toEqual([6]);
		expect(s.room("0".repeat(32))).toBeUndefined();
	});

	test("open and finishing uploads promise their room again after a restart, less what is written", async () => {
		const first = recordingStore().make();
		const open = await first.begin({ name: "o.iso", sizeBytes: 10 });
		await first.write(open.uploadId, 0, body(Buffer.from("abcd")), 4);
		const fin = await first.begin({ name: "f.iso", sizeBytes: 4 });
		await first.write(fin.uploadId, 0, body(Buffer.from("abcd")), 4);
		await first.finish(fin.uploadId);
		const gone = await first.begin({ name: "g.iso", sizeBytes: 4 });
		await first.abort(gone.uploadId);

		// the new process: a fresh store on the same database and directory
		const after = recordingStore();
		const second = after.make();
		await second.restoreSpace();
		expect(after.restored).toEqual(
			expect.arrayContaining([
				{ bytes: 20, writtenBytes: 4 },
				{ bytes: 8, writtenBytes: 4 },
			]),
		);
		expect(after.restored).toHaveLength(2);
		// the restored room is the upload's own: releasing it gives it back
		second.releaseSpace(open.uploadId);
		expect(after.released()).toBe(1);
		// a second call does not take it twice
		await second.restoreSpace();
		expect(after.restored).toHaveLength(3);
	});

	test("a pool that is not available leaves the upload unguarded, not the start broken", async () => {
		const first = recordingStore().make();
		await first.begin({ name: "o.iso", sizeBytes: 10 });
		const second = new UploadStore({
			db,
			dir: join(dir, "staging"),
			clock: () => now,
			guard: {
				check: async () => () => {},
				restore: async () => {
					throw new NeoError("UNAVAILABLE", "pool");
				},
			},
			driver,
		});
		await expect(second.restoreSpace()).resolves.toBeUndefined();
	});

	test("a guard without restore changes nothing", async () => {
		const first = recordingStore().make();
		await first.begin({ name: "o.iso", sizeBytes: 10 });
		const plain = new UploadStore({
			db,
			dir: join(dir, "staging"),
			clock: () => now,
			guard: permissiveGuard,
			driver,
		});
		await expect(plain.restoreSpace()).resolves.toBeUndefined();
	});
});
