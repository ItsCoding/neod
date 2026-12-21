import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NEO_UPDATE } from "@neo/shared";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import {
	makeReleaseTestKey,
	type ReleaseTestKey,
} from "../../../../tests/support/release-test-key.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	asReleaseKey,
	type SignedBuild,
	type SignedBuildOptions,
	signedBuild,
} from "./signed-fixtures.js";
import {
	PENDING_FILE,
	PENDING_MANIFEST,
	PENDING_SIGNATURE,
	UpdateUploadError,
	UpdateUploadStore,
} from "./upload.js";

const T0 = 1_800_000_000_000;

let dir: string;
let now: number;
let installed: string[];
let free: number;
let highest: string | null;
let key: ReleaseTestKey;
let other: ReleaseTestKey;
let trusted: ReleaseTestKey[];
const cleanup: Array<() => void> = [];
const builds = new Map<string, SignedBuild>();

beforeAll(() => {
	// Ephemeral keys made once for the file (SLH-DSA signing is slow).
	key = makeReleaseTestKey("node");
	other = makeReleaseTestKey("node");
});

/** A signed build, made once per option set. */
function build(
	options: SignedBuildOptions = {},
	signer: "key" | "other" = "key",
): SignedBuild {
	const id = JSON.stringify([options, signer]);
	let b = builds.get(id);
	if (!b) {
		b = signedBuild(signer === "key" ? key : other, options);
		builds.set(id, b);
	}
	return b;
}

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
		running: () => ({ version: "1.0.0", migrations: 28, arch: "amd64" }),
		installed: async () => installed,
		freeBytes: async () => free,
		keys: async () => trusted.map((k) => asReleaseKey(k)),
		highest: async () => highest,
		...over,
	});
	return { db, store };
}

beforeEach(() => {
	dir = join(mkdtempSync(join(tmpdir(), "neo-update-upload-")), "updates");
	now = T0;
	installed = ["1.0.0"];
	free = 100 * 2 ** 30;
	highest = null;
	trusted = [key];
});
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	rmSync(join(dir, ".."), { recursive: true, force: true });
});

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

async function uploaded(b: SignedBuild, name = b.fileName) {
	const made = make();
	const { uploadId } = await made.store.begin({
		fileName: name,
		sizeBytes: b.tarball.length,
	});
	await send(made.store, uploadId, b.tarball);
	return { ...made, uploadId };
}

describe("a complete upload", () => {
	test("is checked against the signed manifest, scanned, and becomes the pending release", async () => {
		const { store } = make();
		const b = build({ version: "1.1.0", migrations: 31 });
		const { uploadId, chunkBytes } = await store.begin({
			fileName: b.fileName,
			sizeBytes: b.tarball.length,
		});
		expect(chunkBytes).toBe(NEO_UPDATE.CHUNK_BYTES);
		await send(store, uploadId, b.tarball);
		expect(store.inProgress()).toMatchObject({
			uploadId,
			receivedBytes: b.tarball.length,
		});
		const summary = await store.finish(uploadId, b.manifest, b.signature);
		expect(summary).toMatchObject({
			version: "1.1.0",
			arch: "amd64",
			migrations: 31,
			runningVersion: "1.0.0",
			runningMigrations: 28,
			fileName: b.fileName,
			sha256: b.sha256,
			channel: "release",
			keyId: key.keyId,
			source: "upload",
		});
		expect(store.pending()?.summary.version).toBe("1.1.0");
		expect(store.inProgress()).toBeNull();
		for (const name of [PENDING_FILE, PENDING_MANIFEST, PENDING_SIGNATURE])
			expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir).sort()).toEqual(
			[PENDING_FILE, PENDING_MANIFEST, PENDING_SIGNATURE].sort(),
		);
		expect(readFileSync(join(dir, PENDING_MANIFEST), "utf8")).toBe(b.manifest);
	});

	test("a build made on this machine (channel local) is taken when a host key signed it", async () => {
		const { store } = make();
		const b = build({ version: "1.1.0-local.20270112100411.gabc1234" });
		const { uploadId } = await store.begin({
			fileName: b.fileName,
			sizeBytes: b.tarball.length,
		});
		await send(store, uploadId, b.tarball);
		await expect(
			store.finish(uploadId, b.manifest, b.signature),
		).resolves.toMatchObject({ channel: "local" });
	});

	test("a status call tells how far it is, and a resumed chunk with a wrong offset gets 409 with the true count", async () => {
		const { store } = make();
		const b = build();
		const { uploadId } = await store.begin({
			fileName: b.fileName,
			sizeBytes: b.tarball.length,
		});
		await store.write(
			uploadId,
			0,
			Readable.from([b.tarball.subarray(0, 100)]),
			100,
		);
		expect(store.status(uploadId)).toEqual({
			receivedBytes: 100,
			sizeBytes: b.tarball.length,
		});
		await expect(
			store.write(
				uploadId,
				0,
				Readable.from([b.tarball.subarray(0, 100)]),
				100,
			),
		).rejects.toMatchObject({ status: 409, receivedBytes: 100 });
		await expect(
			store.write(
				uploadId,
				100,
				Readable.from([b.tarball.subarray(100, 150)]),
				60,
			),
		).rejects.toMatchObject({ status: 400 });
		expect(store.status(uploadId).receivedBytes).toBe(100);
	});

	test("a chunk that says one length and sends another, or goes past the declared size, is refused", async () => {
		const { store } = make();
		const { uploadId } = await store.begin({
			fileName: build().fileName,
			sizeBytes: 50,
		});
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
	const refused = async (
		b: SignedBuild,
		manifest = b.manifest,
		signature = b.signature,
	) => {
		const { store, uploadId } = await uploaded(b);
		const result = store.finish(uploadId, manifest, signature);
		return { store, result };
	};

	test("a signature from a key this host does not trust: discarded, nothing is left", async () => {
		const b = build({}, "other");
		const { store, result } = await refused(b);
		await expect(result).rejects.toMatchObject({ code: "INVALID" });
		expect(readdirSync(dir)).toEqual([]);
		expect(store.pending()).toBeNull();
		expect(store.inProgress()).toBeNull();
	});

	test("a manifest that was changed after it was signed", async () => {
		const b = build();
		const { result } = await refused(
			b,
			b.manifest.replace('"security": false', '"security": true'),
		);
		await expect(result).rejects.toMatchObject({ code: "INVALID" });
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a trusted comment that is not the one the manifest asks for", async () => {
		const b = build({
			comment:
				"neo-release format=1 channel=release version=9.9.9 arch=amd64 file=x",
		});
		const { result } = await refused(b);
		await expect(result).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a tarball that is not the one the manifest describes (hash)", async () => {
		const b = build();
		const tampered = Buffer.from(b.tarball);
		tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
		const made = make();
		const { uploadId } = await made.store.begin({
			fileName: b.fileName,
			sizeBytes: tampered.length,
		});
		await send(made.store, uploadId, tampered);
		await expect(
			made.store.finish(uploadId, b.manifest, b.signature),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not match"),
		});
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a file name that is not the manifest's file", async () => {
		const b = build();
		const { store, uploadId } = await uploaded(
			b,
			"neo-1.1.0-linux-arm64.tar.gz",
		);
		await expect(
			store.finish(uploadId, b.manifest, b.signature),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(readdirSync(dir)).toEqual([]);
	});

	test("the release for the other architecture", async () => {
		const b = build({ arch: "arm64" });
		const { result } = await refused(b);
		await expect(result).rejects.toMatchObject({
			message: expect.stringContaining("built for arm64"),
		});
		expect(readdirSync(dir)).toEqual([]);
	});

	test("the version that runs now, one that is not newer, one below the highest, and one already installed", async () => {
		const cases: Array<[SignedBuildOptions, string | null, string[]]> = [
			[{ version: "1.0.0" }, null, ["1.0.0"]],
			[{ version: "0.9.0" }, null, ["1.0.0"]],
			[{ version: "1.1.0" }, "1.2.0", ["1.0.0"]],
			[{ version: "1.1.0" }, null, ["1.0.0", "1.1.0"]],
		];
		for (const [options, high, inst] of cases) {
			installed = inst;
			highest = high;
			const { store, uploadId } = await uploaded(build(options));
			const b = build(options);
			await expect(
				store.finish(uploadId, b.manifest, b.signature),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(readdirSync(dir)).toEqual([]);
			cleanup.pop()?.();
		}
	});

	test("minFrom above the running version, and fewer migrations than the running release", async () => {
		for (const options of [
			{ version: "1.1.0", minFrom: "1.0.5" },
			{ version: "1.1.0", migrations: 20 },
		] as SignedBuildOptions[]) {
			const b = build(options);
			const { store, uploadId } = await uploaded(b);
			await expect(
				store.finish(uploadId, b.manifest, b.signature),
			).rejects.toMatchObject({ code: "CONFLICT" });
			cleanup.pop()?.();
		}
	});

	test("what is inside the tarball is not what the manifest says", async () => {
		const b = build({ tar: { migrations: 12 } });
		const { store, uploadId } = await uploaded(b);
		await expect(
			store.finish(uploadId, b.manifest, b.signature),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a host without any key refuses everything", async () => {
		trusted = [];
		const b = build();
		const { store, uploadId } = await uploaded(b);
		await expect(
			store.finish(uploadId, b.manifest, b.signature),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("an incomplete upload cannot be finished", async () => {
		const b = build();
		const { store } = make();
		const { uploadId } = await store.begin({
			fileName: b.fileName,
			sizeBytes: b.tarball.length,
		});
		await store.write(
			uploadId,
			0,
			Readable.from([b.tarball.subarray(0, 10)]),
			10,
		);
		await expect(
			store.finish(uploadId, b.manifest, b.signature),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("one at a time, space, and cleaning up", () => {
	const NAME = "neo-1.1.0-linux-amd64.tar.gz";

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

	test("a pending release is thrown away by discard, with its three files", async () => {
		const { store, uploadId } = await uploaded(build());
		const b = build();
		await store.finish(uploadId, b.manifest, b.signature);
		await store.discard();
		expect(store.pending()).toBeNull();
		expect(readdirSync(dir)).toEqual([]);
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

		const b = build();
		const next = await store.begin({
			fileName: b.fileName,
			sizeBytes: b.tarball.length,
		});
		await send(store, next.uploadId, b.tarball);
		await store.finish(next.uploadId, b.manifest, b.signature);
		now += 3 * 24 * 3_600_000;
		await store.sweep();
		expect(store.pending()).not.toBeNull();
		now += 5 * 24 * 3_600_000;
		await store.sweep();
		expect(store.pending()).toBeNull();
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a row whose file is gone (the database came back from an older copy) frees the slot at the next sweep", async () => {
		const b = build();
		const { store, uploadId } = await uploaded(b);
		await store.finish(uploadId, b.manifest, b.signature);
		expect(store.pending()).not.toBeNull();
		rmSync(join(dir, PENDING_FILE));
		await store.sweep();
		expect(store.pending()).toBeNull();
		await expect(
			store.begin({ fileName: b.fileName, sizeBytes: b.tarball.length }),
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
		const b = build();
		const { uploadId } = await first.store.begin({
			fileName: b.fileName,
			sizeBytes: b.tarball.length,
		});
		await first.store.write(
			uploadId,
			0,
			Readable.from([b.tarball.subarray(0, 64)]),
			64,
		);
		const second = new UpdateUploadStore({
			db: first.db,
			dir,
			clock: () => now,
			running: () => ({ version: "1.0.0", migrations: 28, arch: "amd64" }),
			installed: async () => installed,
			freeBytes: async () => free,
			keys: async () => [asReleaseKey(key)],
			highest: async () => highest,
		});
		expect(second.status(uploadId).receivedBytes).toBe(64);
		await second.write(
			uploadId,
			64,
			Readable.from([b.tarball.subarray(64)]),
			b.tarball.length - 64,
		);
		await second.finish(uploadId, b.manifest, b.signature);
		expect(second.pending()).not.toBeNull();
	});
});
