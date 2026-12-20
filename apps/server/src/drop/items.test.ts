import { existsSync } from "node:fs";
import { join } from "node:path";
import { type DropItemView, TEXT_MAX_BYTES } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dropItem } from "../db/schema.js";
import { DropError } from "./errors.js";
import { looksLikeImage } from "./image.js";
import { type DropHarness, makeDrop, pieces, sha256 } from "./test-support.js";

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
});
afterEach(() => h.cleanup());

const owner = { by: "owner", deviceId: "dev1" } as const;
const guest = { by: "guest", linkId: "l1", label: "Sam" } as const;

async function addFile(name: string, data: string, at?: number) {
	if (at !== undefined) h.now.value = at;
	const buf = Buffer.from(data);
	const { id } = await h.uploads.begin(
		"owner",
		{ name, size: buf.length, kind: "file" },
		"owner",
	);
	await h.uploads.chunk(id, "owner", 0, pieces(buf), sha256(buf));
	return h.uploads.commit(id, "owner", owner, null);
}

async function addGuestFile(name: string, at: number) {
	h.now.value = at;
	const { id } = await h.uploads.begin(
		"link:l1",
		{ name, size: 3, kind: "file" },
		"guest",
	);
	await h.uploads.chunk(
		id,
		"link:l1",
		0,
		pieces(Buffer.from("abc")),
		sha256("abc"),
	);
	return h.uploads.commit(id, "link:l1", guest, at + 7 * 86_400_000);
}

describe("list", () => {
	test("is newest first, with a cursor that walks the rest", async () => {
		await addFile("one.txt", "1", 1000);
		await addFile("two.txt", "2", 2000);
		h.now.value = 2500;
		await h.items.addText("three", owner);
		h.now.value = 3000;
		await h.items.addText("four", owner);
		const first = h.items.list({ limit: 2 });
		expect(first.items.map((i) => i.text ?? i.name)).toEqual(["four", "three"]);
		expect(first.nextCursor).not.toBeNull();
		const second = h.items.list({ limit: 2, cursor: first.nextCursor ?? "" });
		expect(second.items.map((i) => i.name)).toEqual(["two.txt", "one.txt"]);
		expect(second.nextCursor).toBeNull();
	});

	test("two items of the same millisecond are not skipped or repeated", async () => {
		h.now.value = 5000;
		for (let i = 0; i < 5; i++) await h.items.addText(`note ${i}`, owner);
		const seen: string[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 5; page++) {
			const out = h.items.list({ limit: 2, cursor });
			seen.push(...out.items.map((i) => i.id));
			if (!out.nextCursor) break;
			cursor = out.nextCursor;
		}
		expect(seen).toHaveLength(5);
		expect(new Set(seen).size).toBe(5);
	});

	test("searches the name and the text, and treats % and _ as themselves", async () => {
		await addFile("holiday-photos.zip", "z", 1000);
		await h.items.addText("the wifi password is hunter2", owner);
		await h.items.addText("100% sure_thing", owner);
		const names = (q: string) =>
			h.items.list({ query: q, limit: 50 }).items.map((i) => i.name);
		expect(names("holiday")).toEqual(["holiday-photos.zip"]);
		expect(names("HUNTER2")).toHaveLength(1);
		expect(names("100%")).toHaveLength(1);
		expect(names("sure_thing")).toHaveLength(1);
		expect(names("sure_t")).toHaveLength(1);
		expect(names("%")).toHaveLength(1);
		expect(names("nothing like it")).toEqual([]);
	});

	test("a deleted item is not listed or found", async () => {
		const item = await addFile("gone.txt", "x");
		await h.items.remove(item.id);
		expect(h.items.list({ limit: 50 }).items).toEqual([]);
		expect(h.items.get(item.id)).toBeUndefined();
	});

	test("a bad cursor is refused", () => {
		expect(() => h.items.list({ cursor: "nonsense", limit: 5 })).toThrow(
			DropError,
		);
	});
});

describe("text", () => {
	test("a text item keeps its text, is named by its first line and counts against the quota", async () => {
		const view = await h.items.addText(
			"\n  Remember the milk\nand eggs",
			owner,
		);
		expect(view).toMatchObject({
			kind: "text",
			name: "Remember the milk",
			text: "\n  Remember the milk\nand eggs",
			size: Buffer.byteLength("\n  Remember the milk\nand eggs"),
			kept: true,
			expiresAt: null,
		});
		expect((await h.storage.usage()).usedBytes).toBe(view.size);
	});

	test("a URL stays text", async () => {
		const view = await h.items.addText("https://example.com/a?b=c", owner);
		expect(view.kind).toBe("text");
	});

	test("exactly 64 KiB is fine, one byte more is 413, empty is refused", async () => {
		const ok = await h.items.addText("x".repeat(TEXT_MAX_BYTES), owner);
		expect(ok.size).toBe(TEXT_MAX_BYTES);
		const error = await h.items
			.addText("x".repeat(TEXT_MAX_BYTES + 1), owner)
			.catch((e) => e);
		expect(error).toBeInstanceOf(DropError);
		expect(error.status).toBe(413);
		await expect(h.items.addText("   ", owner)).rejects.toMatchObject({
			reason: "bad-input",
		});
	});

	test("the size limit counts bytes, not characters", async () => {
		await expect(
			h.items.addText("é".repeat(TEXT_MAX_BYTES / 2 + 1), owner),
		).rejects.toMatchObject({
			status: 413,
		});
	});

	test("a text is refused when the quota is full", async () => {
		h.settings.quotaBytes = 1024 ** 3;
		h.db
			.insert(dropItem)
			.values({
				id: "big",
				kind: "file",
				name: "big",
				size: 1024 ** 3,
				originBy: "owner",
				createdAt: 1,
				kept: true,
			})
			.run();
		await expect(h.items.addText("hello", owner)).rejects.toMatchObject({
			reason: "quota",
		});
	});

	test("announces the new item", async () => {
		const seen: DropItemView[] = [];
		h.events.on("item.added", (v) => seen.push(v));
		const view = await h.items.addText("hi", owner);
		expect(seen).toEqual([view]);
	});
});

describe("keep", () => {
	test("turns a guest item into a kept one that no longer expires", async () => {
		const item = await addGuestFile("from-sam.txt", 1000);
		expect(item).toMatchObject({
			kept: false,
			expiresAt: 1000 + 7 * 86_400_000,
		});
		const changed: DropItemView[] = [];
		h.events.on("item.changed", (v) => changed.push(v));
		const kept = h.items.keep(item.id);
		expect(kept).toMatchObject({ kept: true, expiresAt: null });
		expect(changed).toEqual([kept]);
		expect(h.items.get(item.id)).toMatchObject({ kept: true, expiresAt: null });
	});

	test("leaves an owner item as it is and says nothing", async () => {
		const item = await addFile("mine.txt", "x");
		const changed: DropItemView[] = [];
		h.events.on("item.changed", (v) => changed.push(v));
		expect(h.items.keep(item.id)).toEqual(item);
		expect(changed).toEqual([]);
	});

	test("an unknown item is not found", () => {
		expect(() => h.items.keep("nope")).toThrow(/No such item/);
	});
});

describe("remove", () => {
	test("deletes the file and the folder of the item and marks the row", async () => {
		const item = await addFile("bye.txt", "x");
		const row = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, item.id))
			.get();
		expect(existsSync(join(h.root, row?.relPath ?? ""))).toBe(true);
		const seen: string[] = [];
		h.events.on("item.removed", (id) => seen.push(id));
		await h.items.remove(item.id);
		expect(existsSync(join(h.root, "items", item.id))).toBe(false);
		const after = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, item.id))
			.get();
		expect(after?.deletedAt).toBe(h.now.value);
		expect(seen).toEqual([item.id]);
		expect((await h.storage.usage()).usedBytes).toBe(0);
	});

	test("a text item is removed and its text is dropped from the row", async () => {
		const view = await h.items.addText("secret", owner);
		await h.items.remove(view.id);
		const row = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, view.id))
			.get();
		expect(row?.text).toBeNull();
		expect(row?.deletedAt).not.toBeNull();
	});

	test("a second delete is not found", async () => {
		const view = await h.items.addText("x", owner);
		await h.items.remove(view.id);
		await expect(h.items.remove(view.id)).rejects.toMatchObject({
			reason: "not-found",
		});
	});
});

describe("image magic", () => {
	const head = (...bytes: number[]) => Buffer.from(bytes);
	test.each([
		["PNG", head(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0)],
		["JPEG", head(0xff, 0xd8, 0xff, 0xe0, 0, 0x10)],
		["GIF89a", Buffer.from("GIF89a....")],
		["GIF87a", Buffer.from("GIF87a....")],
		[
			"WebP",
			Buffer.concat([
				Buffer.from("RIFF"),
				head(1, 2, 3, 4),
				Buffer.from("WEBPVP8 "),
			]),
		],
		[
			"HEIC",
			Buffer.concat([
				head(0, 0, 0, 0x18),
				Buffer.from("ftypheic"),
				head(0, 0, 0, 0),
			]),
		],
		[
			"AVIF",
			Buffer.concat([
				head(0, 0, 0, 0x1c),
				Buffer.from("ftypavif"),
				head(0, 0, 0, 0),
			]),
		],
	])("%s is an image", (_name, data) => {
		expect(looksLikeImage(data)).toBe(true);
	});

	test.each([
		["text", Buffer.from("<svg onload=alert(1)>")],
		["a zip", Buffer.from("PK\u0003\u0004rest of it")],
		[
			"a RIFF wave",
			Buffer.concat([
				Buffer.from("RIFF"),
				head(1, 2, 3, 4),
				Buffer.from("WAVEfmt "),
			]),
		],
		[
			"an mp4",
			Buffer.concat([
				head(0, 0, 0, 0x18),
				Buffer.from("ftypmp42"),
				head(0, 0, 0, 0),
			]),
		],
		["nothing", Buffer.alloc(0)],
		["a short PNG start", head(0x89, 0x50, 0x4e)],
	])("%s is not", (_name, data) => {
		expect(looksLikeImage(data)).toBe(false);
	});
});
