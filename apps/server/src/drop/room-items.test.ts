import { DropRoomCreateInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dropItem, dropRoom } from "../db/schema.js";
import { type DropHarness, makeDrop, pieces } from "./test-support.js";

// A room made for items the owner already has ("Several people"): guests see exactly the chosen ones.

let h: DropHarness;
beforeEach(() => {
	h = makeDrop({ publicHostname: "drop.example.test" });
});
afterEach(() => h.cleanup());

const DAY = 24 * 60 * 60 * 1000;
const owner = { by: "owner" as const, deviceId: "dev1" };

const ownerFile = (name: string) =>
	h.uploads.ingest("owner", "owner", owner, {
		name,
		body: pieces(Buffer.from("data")),
		maxBytes: 1024,
	});

const room = (itemIds?: string[]) =>
	h.rooms.create({
		title: "Birthday",
		directAllowed: false,
		...(itemIds ? { itemIds } : {}),
	});

const rooms = () => h.db.select().from(dropRoom).all();
const inRoom = (id: string) => h.rooms.feed(id).map((item) => item.name);

describe("a room made with items", () => {
	test("holds the chosen items and nothing else", async () => {
		const a = await ownerFile("a.txt");
		const b = await ownerFile("b.txt");
		const other = await ownerFile("private.txt");
		const text = await h.items.addText("see you at 8", owner);
		const made = await room([a.id, text.id, b.id]);
		expect(inRoom(made.room.id).sort()).toEqual([
			"a.txt",
			"b.txt",
			"see you at 8",
		]);
		expect(h.rooms.holds(made.room.id, a.id)).toBe(true);
		expect(h.rooms.holds(made.room.id, other.id)).toBe(false);
		// the files, not the text; and they are the owner's, not what guests sent
		expect(made.room).toMatchObject({ ownFiles: 2, files: 0, usedBytes: 0 });
		// still the owner's items, and they stay when the room is gone
		await h.rooms.close(made.room.id);
		await h.rooms.forget(made.room.id);
		expect(h.items.get(a.id)).toBeDefined();
		expect(h.items.get(text.id)).toBeDefined();
	});

	test("takes 1 to 100 items", () => {
		const input = { title: "x" };
		expect(
			DropRoomCreateInput.safeParse({ ...input, itemIds: [] }).success,
		).toBe(false);
		const many = Array.from({ length: 101 }, (_, i) => `i${i}`);
		expect(
			DropRoomCreateInput.safeParse({ ...input, itemIds: many }).success,
		).toBe(false);
	});

	test("refuses an item it is not sure about, and makes no room", async () => {
		const a = await ownerFile("a.txt");
		const taken = await ownerFile("taken.txt");
		await room([taken.id]);
		const guest = await h.uploads.ingest(
			"guest",
			"guest",
			{ by: "guest", linkId: "l1" },
			{
				name: "g.txt",
				body: pieces(Buffer.from("g")),
				maxBytes: 1024,
				expiresAt: h.now.value + 7 * DAY,
			},
		);
		// kept too: the room would show the other guest's name to these guests
		h.items.keep(guest.id);
		h.db
			.insert(dropItem)
			.values({
				id: "copy1",
				kind: "file",
				name: "copy.txt",
				size: 1,
				relPath: "items/copy1/files/copy.txt",
				originBy: "owner",
				originDeviceId: "dev1",
				createdAt: h.now.value,
				hidden: true,
			})
			.run();
		const before = rooms().length;
		for (const other of [taken.id, guest.id, "copy1", "nothing", a.id]) {
			await expect(room([a.id, other])).rejects.toThrow();
		}
		expect(rooms()).toHaveLength(before);
		expect(h.db.select().from(dropItem).all()).toContainEqual(
			expect.objectContaining({ id: a.id, originRoomId: null }),
		);
	});

	test("takes an item whose room has ended", async () => {
		const a = await ownerFile("a.txt");
		const first = await room([a.id]);
		await h.rooms.close(first.room.id);
		const second = await room([a.id]);
		expect(inRoom(second.room.id)).toEqual(["a.txt"]);
		expect(h.rooms.holds(first.room.id, a.id)).toBe(false);
	});
});
