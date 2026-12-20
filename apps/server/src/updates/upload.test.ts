import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NEO_UPDATE } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { releaseTarGz } from "./fixtures.js";
import {
	PENDING_FILE,
	UpdateUploadError,
	UpdateUploadStore,
} from "./upload.js";

const T0 = 1_800_000_000_000;
const NAME = "neo-0.0.0-new0001-linux-amd64.tar.gz";

let dir: string;
let now: number;
let installed: string[];
let free: number;
const cleanup: Array<() => void> = [];

function make(
	over: Partial<ConstructorParameters<typeof UpdateUploadStore>[0]> = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const store = new UpdateUploadStore({
		db,
		dir,
		clock: () => now,
		running: () => ({
			version: "0.0.0-old0001",
			migrations: 28,
			arch: "amd64",
		}),
		installed: async () => installed,
		freeBytes: async () => free,
		...over,
	});
	return { db, store };
}

beforeEach(() => {
	dir = join(mkdtempSync(join(tmpdir(), "neo-update-upload-")), "updates");
	now = T0;
	installed = ["0.0.0-old0001"];
	free = 100 * 2 ** 30;
});
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	rmSync(join(dir, ".."), { recursive: true, force: true });
});

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const sums = (b: Buffer, name = NAME) => `${sha(b)}  ${name}\n`;

/** Sends the whole tarball in chunks of `chunk` bytes. */
async function send(
	store: UpdateUploadStore,
	id: string,
	tarball: Buffer,
	chunk = 4096,
) {
	for (let offset = 0; offset < tarball.length; offset += chunk) {
		const piece = tarball.subarray(offset, offset + chunk);
		await store.write(id, offset, Readable.from([piece]), piece.length);
	}
}

describe("a complete upload", () => {
	test("is checked against the SHA-256, scanned, and becomes the pending release", async () => {
		const { store } = make();
		const tarball = releaseTarGz({ version: "0.0.0-new0001", migrations: 31 });
		const { uploadId, chunkBytes } = await store.begin({
			fileName: NAME,
			sizeBytes: tarball.length,
		});
		expect(chunkBytes).toBe(NEO_UPDATE.CHUNK_BYTES);
		await send(store, uploadId, tarball);
		expect(store.inProgress()).toMatchObject({
			uploadId,
			receivedBytes: tarball.length,
		});
		const summary = await store.finish(uploadId, sums(tarball));
		expect(summary).toMatchObject({
			version: "0.0.0-new0001",
			arch: "amd64",
			migrations: 31,
			runningVersion: "0.0.0-old0001",
			runningMigrations: 28,
			fileName: NAME,
			sha256: sha(tarball),
		});
		expect(store.pending()?.summary.version).toBe("0.0.0-new0001");
		expect(store.inProgress()).toBeNull();
		expect(statSync(store.pendingPath).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir)).toEqual(["pending.tar.gz"]);
	});

	test("the bare hash is enough", async () => {
		const { store } = make();
		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const { uploadId } = await store.begin({
			fileName: NAME,
			sizeBytes: tarball.length,
		});
		await send(store, uploadId, tarball);
		await store.finish(uploadId, sha(tarball));
		expect(store.pending()).not.toBeNull();
	});

	test("a status call tells how far it is, and a resumed chunk with a wrong offset gets 409 with the true count", async () => {
		const { store } = make();
		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const { uploadId } = await store.begin({
			fileName: NAME,
			sizeBytes: tarball.length,
		});
		await store.write(
			uploadId,
			0,
			Readable.from([tarball.subarray(0, 100)]),
			100,
		);
		expect(store.status(uploadId)).toEqual({
			receivedBytes: 100,
			sizeBytes: tarball.length,
		});
		await expect(
			store.write(uploadId, 0, Readable.from([tarball.subarray(0, 100)]), 100),
		).rejects.toMatchObject({ status: 409, receivedBytes: 100 });
		await expect(
			store.write(
				uploadId,
				100,
				Readable.from([tarball.subarray(100, 150)]),
				60,
			),
		).rejects.toMatchObject({ status: 400 });
		expect(store.status(uploadId).receivedBytes).toBe(100);
	});

	test("a chunk that says one length and sends another, or goes past the declared size, is refused", async () => {
		const { store } = make();
		const { uploadId } = await store.begin({ fileName: NAME, sizeBytes: 50 });
		await expect(
			store.write(uploadId, 0, Readable.from([Buffer.alloc(60)]), 40),
		).rejects.toBeInstanceOf(UpdateUploadError);
		await expect(
			store.write(uploadId, 0, Readable.from([Buffer.alloc(60)]), 60),
		).rejects.toMatchObject({ status: 413 });
		await expect(
			store.write(
				uploadId,
				0,
				Readable.from([Buffer.alloc(NEO_UPDATE.CHUNK_BYTES + 1)]),
				NEO_UPDATE.CHUNK_BYTES + 1,
			),
		).rejects.toMatchObject({ status: 413 });
	});
});

describe("what finish refuses (and deletes)", () => {
	async function uploaded(tarball: Buffer, name = NAME) {
		const made = make();
		const { uploadId } = await made.store.begin({
			fileName: name,
			sizeBytes: tarball.length,
		});
		await send(made.store, uploadId, tarball);
		return { ...made, uploadId };
	}

	test("a wrong SHA-256: the upload is discarded", async () => {
		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const { store, uploadId } = await uploaded(tarball);
		await expect(
			store.finish(uploadId, `${"0".repeat(64)}  ${NAME}`),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not match"),
		});
		expect(readdirSync(dir)).toEqual([]);
		expect(store.pending()).toBeNull();
		expect(store.inProgress()).toBeNull();
	});

	test("no hash for this file in the text: asked again, the upload stays", async () => {
		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const { store, uploadId } = await uploaded(tarball);
		await expect(
			store.finish(uploadId, "nothing useful"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			store.finish(uploadId, sums(tarball, "other-file.tar.gz")),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(store.inProgress()).not.toBeNull();
		await store.finish(uploadId, sums(tarball));
		expect(store.pending()).not.toBeNull();
	});

	test("the release for the other architecture", async () => {
		const tarball = releaseTarGz({ version: "0.0.0-new0001", arch: "arm64" });
		const { store, uploadId } = await uploaded(tarball);
		await expect(store.finish(uploadId, sums(tarball))).rejects.toMatchObject({
			message: expect.stringContaining("built for arm64"),
		});
		expect(readdirSync(dir)).toEqual([]);
	});

	test("the version that runs now, and a version that is already installed", async () => {
		for (const version of ["0.0.0-old0001", "0.0.0-kept0003"]) {
			installed = ["0.0.0-old0001", "0.0.0-kept0003"];
			const tarball = releaseTarGz({ version });
			const { store, uploadId } = await uploaded(tarball);
			await expect(store.finish(uploadId, sums(tarball))).rejects.toMatchObject(
				{ code: "CONFLICT" },
			);
			expect(readdirSync(dir)).toEqual([]);
			cleanup.pop()?.();
		}
	});

	test("a file that is not a release at all, with the right hash", async () => {
		const junk = Buffer.from("not a tarball, just text");
		const { store, uploadId } = await uploaded(junk);
		await expect(store.finish(uploadId, sums(junk))).rejects.toBeTruthy();
		expect(readdirSync(dir)).toEqual([]);
	});

	test("an incomplete upload cannot be finished", async () => {
		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const { store } = make();
		const { uploadId } = await store.begin({
			fileName: NAME,
			sizeBytes: tarball.length,
		});
		await store.write(
			uploadId,
			0,
			Readable.from([tarball.subarray(0, 10)]),
			10,
		);
		await expect(store.finish(uploadId, sums(tarball))).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});
});

describe("one at a time, space, and cleaning up", () => {
	test("a second upload while one is open or waiting is refused until it is discarded", async () => {
		const { store } = make();
		await store.begin({ fileName: NAME, sizeBytes: 10 });
		await expect(
			store.begin({ fileName: NAME, sizeBytes: 10 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await store.discard();
		expect(readdirSync(dir)).toEqual([]);
		await store.begin({ fileName: NAME, sizeBytes: 10 });
	});

	test("two begins at the same moment: one wins", async () => {
		const { store } = make();
		const results = await Promise.allSettled([
			store.begin({ fileName: NAME, sizeBytes: 10 }),
			store.begin({ fileName: NAME, sizeBytes: 10 }),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
	});

	test("a pending release is thrown away by discard, with its file", async () => {
		const { store } = make();
		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const { uploadId } = await store.begin({
			fileName: NAME,
			sizeBytes: tarball.length,
		});
		await send(store, uploadId, tarball);
		await store.finish(uploadId, sums(tarball));
		await store.discard();
		expect(store.pending()).toBeNull();
		expect(existsSync(store.pendingPath)).toBe(false);
	});

	test("too little free space is refused before anything is written", async () => {
		free = 1024;
		const { store } = make();
		await expect(
			store.begin({ fileName: NAME, sizeBytes: 100 * 2 ** 20 }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("free disk space"),
		});
		expect(existsSync(dir)).toBe(true);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("the sweep removes an upload idle for a day and a pending release after a week, and strays", async () => {
		const { store } = make();
		const { uploadId } = await store.begin({ fileName: NAME, sizeBytes: 10 });
		writeFileSync(join(dir, `upload-${"a".repeat(32)}.part`), "stray");
		now = T0 + 25 * 3_600_000;
		await store.sweep();
		expect(readdirSync(dir)).toEqual([]);
		expect(() => store.status(uploadId)).toThrow();

		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const next = await store.begin({
			fileName: NAME,
			sizeBytes: tarball.length,
		});
		await send(store, next.uploadId, tarball);
		await store.finish(next.uploadId, sums(tarball));
		now += 3 * 24 * 3_600_000;
		await store.sweep();
		expect(store.pending()).not.toBeNull();
		now += 5 * 24 * 3_600_000;
		await store.sweep();
		expect(store.pending()).toBeNull();
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a row whose file is gone (the database came back from an older copy) frees the slot at the next sweep", async () => {
		const { store } = make();
		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const { uploadId } = await store.begin({
			fileName: NAME,
			sizeBytes: tarball.length,
		});
		await send(store, uploadId, tarball);
		await store.finish(uploadId, sums(tarball));
		expect(store.pending()).not.toBeNull();
		rmSync(join(dir, PENDING_FILE));
		await store.sweep();
		expect(store.pending()).toBeNull();
		await expect(
			store.begin({ fileName: NAME, sizeBytes: tarball.length }),
		).resolves.toBeTruthy();
	});

	test("an id that is not 32 hex digits never reaches a path", async () => {
		const { store } = make();
		for (const id of ["../x", "a".repeat(31), "A".repeat(32), "x/y"])
			await expect(
				store.write(id, 0, Readable.from([Buffer.alloc(1)]), 1),
			).rejects.toBeTruthy();
	});

	test("the open upload survives a restart of the store (a new object over the same rows and files)", async () => {
		const first = make();
		const tarball = releaseTarGz({ version: "0.0.0-new0001" });
		const { uploadId } = await first.store.begin({
			fileName: NAME,
			sizeBytes: tarball.length,
		});
		await first.store.write(
			uploadId,
			0,
			Readable.from([tarball.subarray(0, 64)]),
			64,
		);
		const second = new UpdateUploadStore({
			db: first.db,
			dir,
			clock: () => now,
			running: () => ({
				version: "0.0.0-old0001",
				migrations: 28,
				arch: "amd64",
			}),
			installed: async () => installed,
			freeBytes: async () => free,
		});
		expect(second.status(uploadId).receivedBytes).toBe(64);
		await second.write(
			uploadId,
			64,
			Readable.from([tarball.subarray(64)]),
			tarball.length - 64,
		);
		await second.finish(uploadId, sums(tarball));
		expect(second.pending()).not.toBeNull();
	});
});
