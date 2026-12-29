import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dropItem } from "../db/schema.js";
import { type DropHarness, makeDrop, pieces } from "./test-support.js";

// What the owner's list says about a link or a room without reading its items: what a link hands out, and how many
// things came in through a link or into a room.

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
	h.settings.publicHostname = "drop.example.test";
});
afterEach(() => h.cleanup());

const DAY = 24 * 60 * 60 * 1000;

const ownerFile = (name: string, data: string) =>
	h.uploads.ingest(
		"owner",
		"owner",
		{ by: "owner", deviceId: "dev1" },
		{ name, body: pieces(Buffer.from(data)), maxBytes: 1024 },
	);

const guestFile = (
	through: { linkId: string } | { roomId: string },
	name = "a.txt",
) =>
	h.uploads.ingest(
		"guest",
		"guest",
		{ by: "guest", ...through },
		{
			name,
			body: pieces(Buffer.from("aaa")),
			maxBytes: 1024,
			expiresAt: h.now.value + 7 * DAY,
		},
	);

const uploadLink = async (title: string) =>
	(await h.links.create({ kind: "upload", title })).link.id;

describe("what a link hands out", () => {
	test("a download link says the kind and size of its file", async () => {
		const item = await ownerFile("photo.jpg", "some bytes");
		const { link } = await h.links.create({
			kind: "download",
			itemId: item.id,
		});
		expect(h.links.get(link.id)).toMatchObject({
			itemKind: item.kind,
			itemSize: 10,
		});
		expect(h.links.get(link.id)?.itemFiles).toBeUndefined();
	});

	test("a folder also says how many files it holds, though the copy is not in the history", async () => {
		h.db
			.insert(dropItem)
			.values({
				id: "folder1",
				kind: "folder",
				name: "Trip",
				size: 52,
				relPath: "folder1",
				originBy: "owner",
				originDeviceId: "dev1",
				createdAt: h.now.value,
				fileCount: 3,
				hidden: true,
			})
			.run();
		const { link } = await h.links.create({
			kind: "download",
			itemId: "folder1",
		});
		expect(link).toMatchObject({
			itemKind: "folder",
			itemSize: 52,
			itemFiles: 3,
		});
	});
});

describe("how many things came in", () => {
	test("a link to receive files counts what came through it and is still there", async () => {
		const id = await uploadLink("Photos");
		const other = await uploadLink("Other");
		expect(h.links.get(id)?.files).toBe(0);
		const first = await guestFile({ linkId: id });
		await guestFile({ linkId: id }, "b.txt");
		await guestFile({ linkId: other });
		expect(h.links.get(id)?.files).toBe(2);
		await h.items.remove(first.id);
		expect(h.links.get(id)?.files).toBe(1);
		expect(h.links.list().find((l) => l.id === other)?.files).toBe(1);
	});

	test("a room counts what guests sent, not what the owner put there", async () => {
		const { room } = await h.rooms.create({
			title: "Party",
			directAllowed: false,
		});
		expect(h.rooms.get(room.id)?.files).toBe(0);
		await guestFile({ roomId: room.id });
		await h.uploads.ingest(
			"owner",
			"owner",
			{ by: "owner", deviceId: "dev1", roomId: room.id },
			{ name: "mine.txt", body: pieces(Buffer.from("m")), maxBytes: 1024 },
		);
		expect(h.rooms.get(room.id)?.files).toBe(1);
	});
});
