import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CHUNK_MAX_BYTES, type DropItemView, NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { dropItem, dropUpload } from "../db/schema.js";
import { DropError } from "./errors.js";
import { type DropHarness, makeDrop, pieces, sha256 } from "./test-support.js";
import { DropUploads } from "./uploads.js";

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
});
afterEach(() => h.cleanup());

const OWNER = "owner";
const origin = { by: "owner", deviceId: "dev1" } as const;

const bytes = (n: number, seed = 1) =>
	Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + seed) & 0xff));

async function send(id: string, offset: number, data: Buffer, owner = OWNER) {
	return h.uploads.chunk(id, owner, offset, pieces(data, 1000), sha256(data));
}

const expectReason = async (promise: Promise<unknown>, reason: string) => {
	const error = await promise.then(
		() => undefined,
		(e) => e,
	);
	expect(error).toBeInstanceOf(DropError);
	expect((error as DropError).reason).toBe(reason);
	return error as DropError;
};

describe("a single file", () => {
	test("is uploaded in 3 chunks, committed, and read back", async () => {
		const data = bytes(2500);
		const { id, chunkBytes } = await h.uploads.begin(
			OWNER,
			{ name: "photo.jpg", size: data.length, kind: "file" },
			"owner",
		);
		expect(chunkBytes).toBe(CHUNK_MAX_BYTES);
		expect(await send(id, 0, data.subarray(0, 1000))).toEqual({
			received: 1000,
		});
		expect(await send(id, 1000, data.subarray(1000, 2000))).toEqual({
			received: 2000,
		});
		expect(await send(id, 2000, data.subarray(2000))).toEqual({
			received: 2500,
		});

		const seen: DropItemView[] = [];
		h.events.on("item.added", (view) => seen.push(view));
		const item = await h.uploads.commit(id, OWNER, origin, null);
		expect(item).toMatchObject({
			kind: "file",
			name: "photo.jpg",
			size: 2500,
			kept: true,
			expiresAt: null,
			origin: { by: "owner", deviceId: "dev1" },
		});
		expect(seen).toEqual([item]);
		const row = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, item.id))
			.get();
		expect(row?.relPath).toBe(`items/${item.id}/photo.jpg`);
		expect(readFileSync(join(h.root, row?.relPath ?? "")).equals(data)).toBe(
			true,
		);
		// The staging folder is gone and the session is closed.
		expect(readdirSync(h.staging)).toEqual([]);
		await expectReason(send(id, 2500, Buffer.alloc(0)), "not-found");
	});

	test("an empty file needs no chunk", async () => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "empty.txt", size: 0, kind: "file" },
			"owner",
		);
		const item = await h.uploads.commit(id, OWNER, origin, null);
		expect(item.size).toBe(0);
		const row = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, item.id))
			.get();
		expect(readFileSync(join(h.root, row?.relPath ?? "")).length).toBe(0);
	});

	test("resumes after a lost chunk: a wrong offset is a 409 that names the right one", async () => {
		const data = bytes(3000);
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 3000, kind: "file" },
			"owner",
		);
		await send(id, 0, data.subarray(0, 1000));
		const error = await expectReason(
			send(id, 2000, data.subarray(2000)),
			"offset",
		);
		expect(error.status).toBe(409);
		expect(error.extra).toEqual({ received: 1000 });
		await send(id, 1000, data.subarray(1000, 2000));
		await send(id, 2000, data.subarray(2000));
		const item = await h.uploads.commit(id, OWNER, origin, null);
		const row = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, item.id))
			.get();
		expect(readFileSync(join(h.root, row?.relPath ?? "")).equals(data)).toBe(
			true,
		);
	});

	test("a chunk sent again after the server had it is refused with the server's offset", async () => {
		const data = bytes(2000);
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 2000, kind: "file" },
			"owner",
		);
		await send(id, 0, data.subarray(0, 1000));
		const error = await expectReason(
			send(id, 0, data.subarray(0, 1000)),
			"offset",
		);
		expect(error.extra).toEqual({ received: 1000 });
	});

	test("a bad SHA-256 discards the bytes and leaves received unchanged", async () => {
		const data = bytes(2000);
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 2000, kind: "file" },
			"owner",
		);
		await send(id, 0, data.subarray(0, 1000));
		const error = await expectReason(
			h.uploads.chunk(
				id,
				OWNER,
				1000,
				pieces(data.subarray(1000)),
				sha256("other"),
			),
			"checksum",
		);
		expect(error.status).toBe(422);
		expect(error.extra).toEqual({ received: 1000 });
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		expect(row?.received).toBe(1000);
		const file = join(row?.stagingDir ?? "", "files", "a.bin");
		expect(readFileSync(file).length).toBe(1000);
		// The retry from the same offset works.
		await send(id, 1000, data.subarray(1000));
		const item = await h.uploads.commit(id, OWNER, origin, null);
		expect(item.size).toBe(2000);
	});

	test("a malformed SHA-256 is refused before anything is read", async () => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 10, kind: "file" },
			"owner",
		);
		await expectReason(
			h.uploads.chunk(id, OWNER, 0, pieces(bytes(10)), "xyz"),
			"bad-input",
		);
	});

	test("a chunk over 50 MiB is refused, and the bytes are cut off", async () => {
		const total = CHUNK_MAX_BYTES + 5000;
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "big.bin", size: total, kind: "file" },
			"owner",
		);
		async function* endless() {
			const piece = Buffer.alloc(1024 * 1024, 7);
			for (let i = 0; i < 52; i++) yield piece;
		}
		const error = await expectReason(
			h.uploads.chunk(id, OWNER, 0, endless(), sha256("x")),
			"too-large",
		);
		expect(error.status).toBe(413);
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		expect(row?.received).toBe(0);
		expect(existsSync(join(row?.stagingDir ?? "", "files", "big.bin"))).toBe(
			false,
		);
	});

	test("a chunk past the declared size is refused", async () => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 10, kind: "file" },
			"owner",
		);
		const data = bytes(11);
		await expectReason(
			h.uploads.chunk(id, OWNER, 0, pieces(data), sha256(data)),
			"too-large",
		);
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		expect(row?.received).toBe(0);
		expect(existsSync(join(row?.stagingDir ?? "", "files", "a.bin"))).toBe(
			false,
		);
	});

	test("a body that breaks off leaves nothing behind", async () => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 5000, kind: "file" },
			"owner",
		);
		async function* broken() {
			yield bytes(1000);
			throw new Error("connection reset");
		}
		await expect(
			h.uploads.chunk(id, OWNER, 0, broken(), sha256("x")),
		).rejects.toThrow("connection reset");
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		expect(row?.received).toBe(0);
		expect(existsSync(join(row?.stagingDir ?? "", "files", "a.bin"))).toBe(
			false,
		);
	});

	test("leftovers of a crashed chunk are cut off before the next one", async () => {
		const data = bytes(2000);
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 2000, kind: "file" },
			"owner",
		);
		await send(id, 0, data.subarray(0, 1000));
		// Pretend a chunk wrote 300 bytes and the process died before it was counted.
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		const file = join(row?.stagingDir ?? "", "files", "a.bin");
		const { appendFileSync } = await import("node:fs");
		appendFileSync(file, Buffer.alloc(300, 9));
		await send(id, 1000, data.subarray(1000));
		const item = await h.uploads.commit(id, OWNER, origin, null);
		const final = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, item.id))
			.get();
		expect(readFileSync(join(h.root, final?.relPath ?? "")).equals(data)).toBe(
			true,
		);
	});

	test("a commit before the upload is complete is refused", async () => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 100, kind: "file" },
			"owner",
		);
		await send(id, 0, bytes(60));
		const error = await expectReason(
			h.uploads.commit(id, OWNER, origin, null),
			"incomplete",
		);
		expect(error.extra).toEqual({ received: 60 });
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("a second chunk while one is arriving is refused", async () => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 100, kind: "file" },
			"owner",
		);
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		async function* slow() {
			yield bytes(10);
			await gate;
		}
		const first = h.uploads.chunk(id, OWNER, 0, slow(), sha256(bytes(10)));
		await new Promise((r) => setTimeout(r, 20));
		await expectReason(send(id, 0, bytes(10)), "offset");
		release();
		await first;
	});
});

describe("a folder", () => {
	const files = [
		{ path: "docs/readme.md", data: bytes(1500, 1) },
		{ path: "docs/empty.txt", data: Buffer.alloc(0) },
		{ path: "src/deep/code.ts", data: bytes(900, 2) },
		{ path: "top.bin", data: bytes(40, 3) },
	];
	const total = files.reduce((n, f) => n + f.data.length, 0);
	const relPaths = files.map((f) => ({ path: f.path, size: f.data.length }));

	test("keeps its relative paths whatever the chunk boundaries are", async () => {
		const all = Buffer.concat(files.map((f) => f.data));
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "project", size: total, kind: "folder", relPaths },
			"owner",
		);
		// Chunks that cut through files.
		let at = 0;
		for (const size of [700, 1300, total - 2000]) {
			await send(id, at, all.subarray(at, at + size));
			at += size;
		}
		const item = await h.uploads.commit(id, OWNER, origin, null);
		expect(item).toMatchObject({
			kind: "folder",
			name: "project",
			size: total,
			fileCount: 4,
		});
		const row = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, item.id))
			.get();
		expect(row?.relPath).toBe(`items/${item.id}`);
		for (const f of files) {
			expect(
				readFileSync(join(h.root, `items/${item.id}`, f.path)).equals(f.data),
			).toBe(true);
		}
	});

	test("a failed chunk across a file boundary restores every file it touched", async () => {
		const all = Buffer.concat(files.map((f) => f.data));
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "project", size: total, kind: "folder", relPaths },
			"owner",
		);
		await send(id, 0, all.subarray(0, 1000));
		await expectReason(
			h.uploads.chunk(
				id,
				OWNER,
				1000,
				pieces(all.subarray(1000, 2500)),
				sha256("bad"),
			),
			"checksum",
		);
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		const dir = join(row?.stagingDir ?? "", "files");
		expect(readFileSync(join(dir, "docs/readme.md")).length).toBe(1000);
		expect(existsSync(join(dir, "src/deep/code.ts"))).toBe(false);
		await send(id, 1000, all.subarray(1000));
		const item = await h.uploads.commit(id, OWNER, origin, null);
		expect(item.fileCount).toBe(4);
	});

	test.each([
		[
			"the same path twice",
			[
				{ path: "a.txt", size: 1 },
				{ path: "a.txt", size: 1 },
			],
		],
		[
			"paths that differ by case",
			[
				{ path: "a.txt", size: 1 },
				{ path: "A.TXT", size: 1 },
			],
		],
		[
			"a file that is also a folder",
			[
				{ path: "a", size: 1 },
				{ path: "a/b", size: 1 },
			],
		],
		[
			"a folder that is also a file",
			[
				{ path: "a/b", size: 1 },
				{ path: "a", size: 1 },
			],
		],
		["a path with ..", [{ path: "a/../b", size: 2 }]],
		["an absolute path", [{ path: "/etc/passwd", size: 2 }]],
		["a Windows device", [{ path: "NUL", size: 2 }]],
	])("refuses %s", async (_what, paths) => {
		const size = paths.reduce((n, p) => n + p.size, 0);
		await expectReason(
			h.uploads.begin(
				OWNER,
				{ name: "f", size, kind: "folder", relPaths: paths },
				"owner",
			),
			"bad-input",
		);
	});

	test("refuses sizes that do not add up and a folder without a list", async () => {
		await expectReason(
			h.uploads.begin(
				OWNER,
				{
					name: "f",
					size: 5,
					kind: "folder",
					relPaths: [{ path: "a", size: 3 }],
				},
				"owner",
			),
			"bad-input",
		);
		await expectReason(
			h.uploads.begin(OWNER, { name: "f", size: 5, kind: "folder" }, "owner"),
			"bad-input",
		);
	});
});

describe("images", () => {
	const png = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		bytes(100),
	]);

	test("a real image stays an image, anything else becomes a file", async () => {
		const a = await h.uploads.begin(
			OWNER,
			{ name: "p.png", size: png.length, kind: "image" },
			"owner",
		);
		await send(a.id, 0, png);
		expect((await h.uploads.commit(a.id, OWNER, origin, null)).kind).toBe(
			"image",
		);

		const text = Buffer.from("<script>alert(1)</script>");
		const b = await h.uploads.begin(
			OWNER,
			{ name: "p.png", size: text.length, kind: "image" },
			"owner",
		);
		await send(b.id, 0, text);
		expect((await h.uploads.commit(b.id, OWNER, origin, null)).kind).toBe(
			"file",
		);
	});
});

describe("limits and ownership", () => {
	test("the quota is refused at begin and nothing is created", async () => {
		h.settings.quotaBytes = 1024 ** 3;
		await expectReason(
			h.uploads.begin(
				OWNER,
				{ name: "huge.iso", size: 1024 ** 3 + 1, kind: "file" },
				"owner",
			),
			"quota",
		);
		expect(h.db.select().from(dropUpload).all()).toEqual([]);
	});

	test("an upload in progress reserves its room", async () => {
		h.settings.quotaBytes = 1024 ** 3;
		await h.uploads.begin(
			OWNER,
			{ name: "a.iso", size: 1024 ** 3 - 10, kind: "file" },
			"owner",
		);
		await expectReason(
			h.uploads.begin(
				OWNER,
				{ name: "b.iso", size: 11, kind: "file" },
				"owner",
			),
			"quota",
		);
	});

	test("another owner gets 404 for chunk, commit and abort", async () => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 4, kind: "file" },
			"owner",
		);
		await expectReason(send(id, 0, bytes(4), "link:other"), "not-found");
		await expectReason(
			h.uploads.commit(id, "link:other", origin, null),
			"not-found",
		);
		await expectReason(h.uploads.abort(id, "link:other"), "not-found");
		await expectReason(send("no-such-id", 0, bytes(4)), "not-found");
		// The real owner is unaffected.
		await send(id, 0, bytes(4));
	});

	test("an owner may have only so many uploads open", async () => {
		for (let i = 0; i < 200; i++) {
			await h.uploads.begin(
				OWNER,
				{ name: `f${i}`, size: 0, kind: "file" },
				"owner",
			);
		}
		await expectReason(
			h.uploads.begin(
				OWNER,
				{ name: "one-more", size: 0, kind: "file" },
				"owner",
			),
			"quota",
		);
		// Another owner is not affected.
		await h.uploads.begin(
			"link:x",
			{ name: "f", size: 0, kind: "file" },
			"guest",
		);
	});

	test("bad names are refused at begin", async () => {
		await expectReason(
			h.uploads.begin(OWNER, { name: "../x", size: 1, kind: "file" }, "owner"),
			"bad-input",
		);
		await expectReason(
			h.uploads.begin(OWNER, { name: "a/b", size: 1, kind: "file" }, "owner"),
			"bad-input",
		);
	});

	test("abort removes the staging folder and the session", async () => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "a.bin", size: 100, kind: "file" },
			"owner",
		);
		await send(id, 0, bytes(50));
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		expect(existsSync(row?.stagingDir ?? "")).toBe(true);
		await h.uploads.abort(id, OWNER);
		expect(existsSync(row?.stagingDir ?? "")).toBe(false);
		expect(h.db.select().from(dropUpload).all()).toEqual([]);
	});

	test("a guest item gets its expiry and is not kept", async () => {
		const { id } = await h.uploads.begin(
			"link:x",
			{ name: "g.txt", size: 3, kind: "file" },
			"guest",
		);
		await send(id, 0, bytes(3), "link:x");
		const item = await h.uploads.commit(
			id,
			"link:x",
			{ by: "guest", linkId: "x", label: "Sam" },
			99,
		);
		expect(item).toMatchObject({
			kept: false,
			expiresAt: 99,
			origin: { by: "guest", linkId: "x", label: "Sam" },
		});
	});

	test("removeOlderThan drops stale sessions with their staging", async () => {
		const old = await h.uploads.begin(
			OWNER,
			{ name: "old", size: 10, kind: "file" },
			"owner",
		);
		h.now.value += 1000;
		const fresh = await h.uploads.begin(
			OWNER,
			{ name: "new", size: 10, kind: "file" },
			"owner",
		);
		const oldRow = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, old.id))
			.get();
		expect(await h.uploads.removeOlderThan(h.now.value - 500)).toBe(1);
		expect(existsSync(oldRow?.stagingDir ?? "")).toBe(false);
		expect(
			h.db
				.select()
				.from(dropUpload)
				.all()
				.map((r) => r.id),
		).toEqual([fresh.id]);
	});
});

describe("the quota is reserved atomically", () => {
	const GIB = 1024 ** 3;
	const FRACTION = Math.floor(GIB * 0.6);

	test("two parallel begins that each ask for 60 % of the quota: one is accepted, one refused", async () => {
		h.settings.quotaBytes = GIB;
		const results = await Promise.allSettled(
			[1, 2].map((n) =>
				h.uploads.begin(
					OWNER,
					{ name: `f${n}.bin`, size: FRACTION, kind: "file" },
					"owner",
				),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const refused = results.find((r) => r.status === "rejected");
		expect((refused as PromiseRejectedResult).reason).toMatchObject({
			reason: "quota",
		});
		// the refused one left no staging folder behind
		expect(readdirSync(h.staging)).toHaveLength(1);
		expect(h.db.select().from(dropUpload).all()).toHaveLength(1);
	});

	test("two parallel guest begins cannot dig into the owner's 10 % either", async () => {
		h.settings.quotaBytes = GIB;
		const size = Math.floor(GIB * 0.5);
		const results = await Promise.allSettled(
			[1, 2].map((n) =>
				h.uploads.begin(
					"guest",
					{ name: `g${n}.bin`, size, kind: "file" },
					"guest",
				),
			),
		);
		// 0.5 + 0.5 would leave nothing: only the first fits with the reserve kept
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	});

	test("parallel inbox calls that each want the whole quota: the first gets it, the second finds no room", async () => {
		h.settings.quotaBytes = GIB;
		const small = Buffer.from("hello");
		const slow = async function* (): AsyncGenerator<Uint8Array> {
			// the first call is still reading its body when the second one starts
			await new Promise((r) => setTimeout(r, 30));
			yield small;
		};
		const ingest = (name: string, body: AsyncIterable<Uint8Array>) =>
			h.uploads.ingest(OWNER, "owner", origin, {
				name,
				body,
				maxBytes: 2 * GIB,
			});
		const results = await Promise.allSettled([
			ingest("a.bin", slow()),
			ingest("b.bin", pieces(small)),
		]);
		const ok = results.filter((r) => r.status === "fulfilled");
		const bad = results.filter((r) => r.status === "rejected");
		// the first one reserved the whole quota; the second reserved nothing and could not keep 5 bytes
		expect(ok).toHaveLength(1);
		expect(bad).toHaveLength(1);
		expect((bad[0] as PromiseRejectedResult).reason).toMatchObject({
			reason: "quota",
		});
	});

	test("parallel begins cannot go past the number of open uploads either", async () => {
		const results = await Promise.allSettled(
			Array.from({ length: 230 }, (_, n) =>
				h.uploads.begin(
					OWNER,
					{ name: `z${n}`, size: 0, kind: "file" },
					"owner",
				),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(200);
		expect(readdirSync(h.staging)).toHaveLength(200);
	});
});

describe("a planted symlink in the staging folder", () => {
	test("is never written through, and a retry never truncates through it", async () => {
		const victim = join(h.dir, "victim.txt");
		writeFileSync(victim, "do not touch");
		const data = bytes(2000);
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "photo.jpg", size: data.length, kind: "file" },
			"owner",
		);
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		const filesDir = join(row?.stagingDir ?? "", "files");
		mkdirSync(filesDir, { recursive: true });
		symlinkSync(victim, join(filesDir, "photo.jpg"));
		await expectReason(send(id, 0, data.subarray(0, 1000)), "forbidden");
		expect(readFileSync(victim, "utf8")).toBe("do not touch");
		// the failed chunk's cleanup does not truncate through the link either
		await expectReason(send(id, 0, data.subarray(0, 1000)), "forbidden");
		expect(readFileSync(victim, "utf8")).toBe("do not touch");
	});

	test("a link where the files folder should be does not carry the bytes out", async () => {
		const outside = join(h.dir, "outside");
		mkdirSync(outside);
		const { id } = await h.uploads.begin(
			OWNER,
			{
				name: "dir",
				size: 3,
				kind: "folder",
				relPaths: [{ path: "a.txt", size: 3 }],
			},
			"owner",
		);
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		symlinkSync(outside, join(row?.stagingDir ?? "", "files"));
		await expectReason(send(id, 0, Buffer.from("abc")), "forbidden");
		expect(readdirSync(outside)).toEqual([]);
	});
});

describe("free space on the staging disk", () => {
	test("begin refuses an upload that would not leave 2 GiB, with a plain message", async () => {
		h.free.value = 5 * 1024 ** 3;
		await h.uploads.begin(
			OWNER,
			{ name: "ok.bin", size: 3 * 1024 ** 3, kind: "file" },
			"owner",
		);
		const error = await expectReason(
			h.uploads.begin(
				OWNER,
				{ name: "big.bin", size: 3 * 1024 ** 3 + 1, kind: "file" },
				"owner",
			),
			"quota",
		);
		expect(error.message).toMatch(/free disk space/);
		// nothing was left behind by the refused one
		expect(readdirSync(h.staging)).toHaveLength(1);
	});

	test("an inbox file is refused when the disk could not hold what the quota allows", async () => {
		h.free.value = 1024 ** 3;
		await expectReason(
			h.uploads.ingest(OWNER, "owner", origin, {
				name: "a.bin",
				body: pieces(Buffer.from("hello")),
				maxBytes: 1000,
			}),
			"quota",
		);
		expect(readdirSync(h.staging)).toHaveLength(0);
	});
});

describe("committing onto a NAS", () => {
	const nasTarget = () => {
		h.settings.target = { kind: "nas", share: "media", subdir: "drop" };
		mkdirSync(join(h.dir, "nas", "media"), { recursive: true });
	};
	const uploadAll = async (data: Buffer) => {
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "movie.bin", size: data.length, kind: "file" },
			"owner",
		);
		await send(id, 0, data);
		return id;
	};
	/** Holds the copy until `release()`, so the "committing" state can be looked at. */
	const holdCopy = () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const real = h.storage.commitInto.bind(h.storage);
		const spy = vi
			.spyOn(h.storage, "commitInto")
			.mockImplementation(async (...args) => {
				await gate;
				return real(...args);
			});
		return { release, spy };
	};
	/** Waits until no move to the NAS is running any more (however slow the machine is). */
	const settle = (uploads: DropUploads = h.uploads) =>
		vi.waitFor(() => {
			const jobs = (
				uploads as unknown as { jobs: Map<string, { state: string }> }
			).jobs;
			for (const job of jobs.values()) {
				if (job.state === "committing") throw new Error("still copying");
			}
		});

	test("answers at once with committing, then done with the item", async () => {
		nasTarget();
		const id = await uploadAll(bytes(300));
		const { release } = holdCopy();
		const seen: DropItemView[] = [];
		h.events.on("item.added", (view) => seen.push(view));
		const done: DropItemView[] = [];
		const result = await h.uploads.commitInBackground(
			id,
			OWNER,
			origin,
			null,
			(item) => done.push(item),
		);
		expect(result).toEqual({ state: "committing" });
		expect(h.uploads.status(id, OWNER)).toEqual({ state: "committing" });
		// asking again says the same and starts no second copy
		expect(await h.uploads.commitInBackground(id, OWNER, origin, null)).toEqual(
			{ state: "committing" },
		);
		// no item yet, the upload still counts against the quota, chunks and abort are refused while it runs
		expect(h.db.select().from(dropItem).all()).toEqual([]);
		expect(h.storage.usage().usedBytes).toBe(300);
		await expectReason(send(id, 300, Buffer.alloc(0)), "offset");
		await expectReason(h.uploads.abort(id, OWNER), "offset");

		release();
		await settle();
		const status = h.uploads.status(id, OWNER);
		expect(status.state).toBe("done");
		const item = (status as { item: DropItemView }).item;
		expect(item).toMatchObject({ name: "movie.bin", size: 300 });
		expect(seen).toEqual([item]);
		expect(done).toEqual([item]);
		// counted once: the row, not the upload any more
		expect(h.storage.usage().usedBytes).toBe(300);
		expect(
			readFileSync(
				join(h.dir, "nas", "media", "drop", `items/${item.id}/movie.bin`),
			),
		).toHaveLength(300);
		// asking once more (a client that missed the answer) gets the item
		expect(await h.uploads.commitInBackground(id, OWNER, origin, null)).toEqual(
			{
				state: "done",
				item,
			},
		);
	});

	test("a copy in progress is known to the clean-up by its folder", async () => {
		nasTarget();
		const id = await uploadAll(bytes(10));
		const { release } = holdCopy();
		await h.uploads.commitInBackground(id, OWNER, origin, null);
		const row = h.db.select().from(dropUpload).get();
		expect(row?.committedAt).toBeNull();
		const inFlight = (
			h.uploads as unknown as {
				jobs: Map<string, { itemId: string }>;
			}
		).jobs.get(id)?.itemId as string;
		expect(h.uploads.copying(inFlight)).toBe(true);
		expect(h.uploads.copying("someone-else")).toBe(false);
		release();
		await settle();
		expect(h.uploads.copying(inFlight)).toBe(false);
	});

	test("a failed copy leaves nothing, says why, and the upload can be committed again", async () => {
		nasTarget();
		const id = await uploadAll(bytes(50));
		const spy = vi
			.spyOn(h.storage, "commitInto")
			.mockRejectedValueOnce(
				new DropError("forbidden", "A symlink is in the way"),
			);
		expect(await h.uploads.commitInBackground(id, OWNER, origin, null)).toEqual(
			{
				state: "committing",
			},
		);
		await settle();
		expect(h.uploads.status(id, OWNER)).toEqual({
			state: "failed",
			error: "A symlink is in the way",
		});
		expect(h.db.select().from(dropItem).all()).toEqual([]);
		// the upload is still open and still counted, so a retry works
		expect(h.db.select().from(dropUpload).get()?.committedAt).toBeNull();
		spy.mockRestore();
		expect(await h.uploads.commitInBackground(id, OWNER, origin, null)).toEqual(
			{ state: "committing" },
		);
		await settle();
		expect(h.uploads.status(id, OWNER).state).toBe("done");
		expect(h.db.select().from(dropItem).all()).toHaveLength(1);
	});

	test("an upload that is not complete is refused at once, not in the background", async () => {
		nasTarget();
		const { id } = await h.uploads.begin(
			OWNER,
			{ name: "x.bin", size: 10, kind: "file" },
			"owner",
		);
		await expectReason(
			h.uploads.commitInBackground(id, OWNER, origin, null),
			"incomplete",
		);
	});

	test("a local target commits before it answers", async () => {
		const id = await uploadAll(bytes(20));
		const result = await h.uploads.commitInBackground(id, OWNER, origin, null);
		expect(result.state).toBe("done");
		expect(h.db.select().from(dropItem).all()).toHaveLength(1);
	});

	test("a commit whose row cannot be written keeps the staged files, so it can be asked again (rename and copy)", async () => {
		for (const how of ["renamed", "copied"] as const) {
			if (how === "copied") nasTarget();
			const id = await uploadAll(bytes(40));
			const staged = h.db
				.select()
				.from(dropUpload)
				.where(eq(dropUpload.id, id))
				.get()?.stagingDir as string;
			const commitSpy =
				how === "copied"
					? vi
							.spyOn(h.storage, "commitInto")
							.mockImplementationOnce(async (from, target) => {
								// what a copy onto another file system does: the target gets the files, staging keeps them
								const dest = join(h.dir, "nas", "media", "drop", target);
								mkdirSync(dest, { recursive: true });
								cpSync(from, dest, { recursive: true });
							})
					: undefined;
			const txSpy = vi.spyOn(h.db, "transaction").mockImplementationOnce(() => {
				throw Object.assign(new Error("disk full"), { code: "SQLITE_FULL" });
			});
			await expect(h.uploads.commit(id, OWNER, origin, null)).rejects.toThrow(
				"disk full",
			);
			txSpy.mockRestore();
			commitSpy?.mockRestore();
			expect(readFileSync(join(staged, "files", "movie.bin"))).toHaveLength(40);
			const item = await h.uploads.commit(id, OWNER, origin, null);
			expect(item.size).toBe(40);
			// once the row exists, the staged copy goes
			expect(existsSync(staged)).toBe(false);
		}
	});

	test("the item folder is recorded in the upload's row before anything is written there", async () => {
		nasTarget();
		const id = await uploadAll(bytes(10));
		const recorded: (string | null | undefined)[] = [];
		const real = h.storage.commitInto.bind(h.storage);
		vi.spyOn(h.storage, "commitInto").mockImplementation(
			async (from, target) => {
				recorded.push(
					h.db.select().from(dropUpload).where(eq(dropUpload.id, id)).get()
						?.itemId,
				);
				return real(from, target);
			},
		);
		const item = await h.uploads.commit(id, OWNER, origin, null);
		expect(recorded).toEqual([item.id]);
	});

	test("a retry after a cut-off copy removes the recorded leftovers first and writes the same folder again", async () => {
		nasTarget();
		const id = await uploadAll(bytes(10));
		// a copy that a restart cut off: recorded, half there, no job any more
		h.db
			.update(dropUpload)
			.set({ itemId: "CutOffCopy" })
			.where(eq(dropUpload.id, id))
			.run();
		const left = join(h.dir, "nas", "media", "drop", "items", "CutOffCopy");
		mkdirSync(left, { recursive: true });
		writeFileSync(join(left, "movie.bin"), "half");
		expect(h.uploads.status(id, OWNER)).toEqual({
			state: "open",
			received: 10,
		});
		await h.uploads.commitInBackground(id, OWNER, origin, null);
		await settle();
		const status = h.uploads.status(id, OWNER);
		expect(status).toMatchObject({ state: "done", item: { id: "CutOffCopy" } });
		expect(readFileSync(join(left, "movie.bin"))).toHaveLength(10);
	});

	test("abort removes the recorded folder of a copy that did not finish", async () => {
		nasTarget();
		const id = await uploadAll(bytes(10));
		h.db
			.update(dropUpload)
			.set({ itemId: "AbortedCopy" })
			.where(eq(dropUpload.id, id))
			.run();
		const left = join(h.dir, "nas", "media", "drop", "items", "AbortedCopy");
		mkdirSync(left, { recursive: true });
		await h.uploads.abort(id, OWNER);
		expect(existsSync(left)).toBe(false);
		expect(h.db.select().from(dropUpload).all()).toEqual([]);
	});

	describe("a folder that cannot be removed keeps its record (review 4, m-A)", () => {
		const leftFolder = (itemId: string) =>
			join(h.dir, "nas", "media", "drop", "items", itemId);
		/** An upload whose copy was cut off: the row names the folder, the folder is on the NAS, the NAS then goes away. */
		async function cutOff(itemId: string) {
			nasTarget();
			const id = await uploadAll(bytes(10));
			h.db
				.update(dropUpload)
				.set({ itemId })
				.where(eq(dropUpload.id, id))
				.run();
			mkdirSync(leftFolder(itemId), { recursive: true });
			writeFileSync(join(leftFolder(itemId), "movie.bin"), "half");
			return id;
		}
		const rowOf = (id: string) =>
			h.db.select().from(dropUpload).where(eq(dropUpload.id, id)).get();
		const nasAway = () =>
			vi
				.spyOn(h.storage, "removeItemFolder")
				.mockRejectedValue(
					new NeoError("UNAVAILABLE", "The NAS share media is not mounted"),
				);

		test("abort fails while the NAS is away, keeps the upload, and works once it is back", async () => {
			const id = await cutOff("AwayAbort");
			const away = nasAway();
			await expect(h.uploads.abort(id, OWNER)).rejects.toMatchObject({
				code: "UNAVAILABLE",
			});
			expect(rowOf(id)).toMatchObject({
				itemId: "AwayAbort",
				committedAt: null,
			});
			expect(existsSync(leftFolder("AwayAbort"))).toBe(true);
			expect(existsSync(rowOf(id)?.stagingDir ?? "")).toBe(true);
			away.mockRestore();
			await h.uploads.abort(id, OWNER);
			expect(existsSync(leftFolder("AwayAbort"))).toBe(false);
			expect(rowOf(id)).toBeUndefined();
		});

		test("the stale sweep keeps the row of a folder it cannot remove, and removes both on the next run", async () => {
			const logs: string[] = [];
			const uploads = new DropUploads({
				db: h.db,
				storage: h.storage,
				events: h.events,
				clock: () => h.now.value,
				log: (message) => logs.push(message),
			});
			const id = await cutOff("AwaySweep");
			const away = nasAway();
			const cutoff = h.now.value + 1;
			expect(await uploads.removeOlderThan(cutoff)).toBe(0);
			expect(rowOf(id)).toMatchObject({ itemId: "AwaySweep" });
			expect(existsSync(leftFolder("AwaySweep"))).toBe(true);
			expect(existsSync(rowOf(id)?.stagingDir ?? "")).toBe(true);
			expect(logs).toEqual([
				"drop: the folder of an unfinished commit could not be removed, its record is kept",
			]);
			away.mockRestore();
			expect(await uploads.removeOlderThan(cutoff)).toBe(1);
			expect(existsSync(leftFolder("AwaySweep"))).toBe(false);
			expect(rowOf(id)).toBeUndefined();
		});

		test("an inbox commit that fails keeps its row too, when its folder cannot be removed", async () => {
			nasTarget();
			const logs: string[] = [];
			const uploads = new DropUploads({
				db: h.db,
				storage: h.storage,
				events: h.events,
				clock: () => h.now.value,
				log: (message) => logs.push(message),
			});
			const real = h.storage.commitInto.bind(h.storage);
			vi.spyOn(h.storage, "commitInto").mockImplementation(async (from, to) => {
				await real(from, to);
				throw new Error("the disk went");
			});
			const away = nasAway();
			await expect(
				uploads.ingest(OWNER, "owner", origin, {
					name: "shot.png",
					body: pieces(bytes(10)),
					maxBytes: 1024,
				}),
			).rejects.toThrow("the disk went");
			const [row] = h.db.select().from(dropUpload).all();
			expect(row?.itemId).toBeTruthy();
			expect(existsSync(leftFolder(row?.itemId ?? ""))).toBe(true);
			expect(logs).toEqual([
				"drop: the folder of a failed inbox commit could not be removed, its record is kept",
			]);
			away.mockRestore();
			vi.restoreAllMocks();
			expect(await uploads.removeOlderThan(h.now.value + 1)).toBe(1);
			expect(existsSync(leftFolder(row?.itemId ?? ""))).toBe(false);
			expect(h.db.select().from(dropUpload).all()).toEqual([]);
		});

		test("an inbox commit that fails and can clean up leaves nothing", async () => {
			nasTarget();
			const real = h.storage.commitInto.bind(h.storage);
			vi.spyOn(h.storage, "commitInto").mockImplementation(async (from, to) => {
				await real(from, to);
				throw new Error("the disk went");
			});
			await expect(
				h.uploads.ingest(OWNER, "owner", origin, {
					name: "shot.png",
					body: pieces(bytes(10)),
					maxBytes: 1024,
				}),
			).rejects.toThrow("the disk went");
			expect(h.db.select().from(dropUpload).all()).toEqual([]);
			expect(readdirSync(join(h.dir, "nas", "media", "drop", "items"))).toEqual(
				[],
			);
			expect(readdirSync(h.staging)).toEqual([]);
		});
	});

	test("a local commit above the inline size goes on in the background like a NAS copy", async () => {
		const uploads = new DropUploads({
			db: h.db,
			storage: h.storage,
			events: h.events,
			clock: () => h.now.value,
			inlineCommitBytes: 8,
		});
		const small = await uploads.begin(
			OWNER,
			{ name: "s.bin", size: 8, kind: "file" },
			"owner",
		);
		await uploads.chunk(small.id, OWNER, 0, pieces(bytes(8)), sha256(bytes(8)));
		expect(
			(await uploads.commitInBackground(small.id, OWNER, origin, null)).state,
		).toBe("done");
		const big = await uploads.begin(
			OWNER,
			{ name: "b.bin", size: 9, kind: "file" },
			"owner",
		);
		await uploads.chunk(big.id, OWNER, 0, pieces(bytes(9)), sha256(bytes(9)));
		expect(
			await uploads.commitInBackground(big.id, OWNER, origin, null),
		).toEqual({
			state: "committing",
		});
		await settle(uploads);
		expect(uploads.status(big.id, OWNER)).toMatchObject({ state: "done" });
	});

	test("a throwing onDone (the audit) is logged, the item stays done, and nothing rejects unhandled", async () => {
		nasTarget();
		const logs: string[] = [];
		const uploads = new DropUploads({
			db: h.db,
			storage: h.storage,
			events: h.events,
			clock: () => h.now.value,
			log: (message) => logs.push(message),
		});
		const { id } = await uploads.begin(
			OWNER,
			{ name: "a.bin", size: 5, kind: "file" },
			"owner",
		);
		const data = bytes(5);
		await uploads.chunk(id, OWNER, 0, pieces(data), sha256(data));
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			expect(
				await uploads.commitInBackground(id, OWNER, origin, null, () => {
					throw new Error("SQLITE_FULL");
				}),
			).toEqual({ state: "committing" });
			await settle(uploads);
			// an unhandled rejection would be reported once the microtasks have run
			await new Promise((r) => setTimeout(r, 20));
			expect(uploads.status(id, OWNER).state).toBe("done");
			expect(logs).toEqual(["drop: after a commit, recording it failed"]);
			expect(unhandled).toEqual([]);
			// a local target: the answer is still the item
			h.settings.target = { kind: "local" };
			const second = await uploads.begin(
				OWNER,
				{ name: "b.bin", size: 5, kind: "file" },
				"owner",
			);
			await uploads.chunk(second.id, OWNER, 0, pieces(data), sha256(data));
			const result = await uploads.commitInBackground(
				second.id,
				OWNER,
				origin,
				null,
				() => {
					throw new Error("SQLITE_FULL");
				},
			);
			expect(result.state).toBe("done");
			expect(logs).toHaveLength(2);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("the status of someone else's upload is not found", async () => {
		const id = await uploadAll(bytes(20));
		expect(() => h.uploads.status(id, "someone")).toThrow(
			expect.objectContaining({ reason: "not-found" }),
		);
	});
});
