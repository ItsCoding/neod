import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type DropHarness, makeDrop, pieces } from "./test-support.js";

// How long what a guest sent stays when nobody kept it.

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
	h.settings.publicHostname = "drop.example.test";
	h.liveSessions.add("mac").add("phone");
});
afterEach(() => h.cleanup());

const DAY = 24 * 60 * 60 * 1000;
const run = () => h.dropCleanup.run(h.now.value);
const there = (id: string) => h.items.get(id) !== undefined;

const room = async (expiresDays = 30) =>
	(
		await h.rooms.create({
			title: "Party",
			directAllowed: false,
			expiresDays,
		})
	).room.id;
const say = (id: string, text = "from a guest") =>
	h.rooms.post(id, h.rooms.join(id).id, text);

/** A guest's file, as it comes through a link to receive files. */
const guestFile = () =>
	h.uploads.ingest(
		"link:x",
		"guest",
		{ by: "guest", linkId: "x" },
		{
			name: "a.txt",
			body: pieces(Buffer.from("aaa")),
			maxBytes: 1024,
			expiresAt: h.now.value + 7 * DAY,
		},
	);

describe("what guests sent into a room", () => {
	test("stays 7 days after the room is closed, and says so at once", async () => {
		const id = await room();
		const sent = await say(id);
		h.now.value += 5 * DAY;
		await h.rooms.close(id);
		expect(h.items.get(sent.id)?.expiresAt).toBe(h.now.value + 7 * DAY);
		h.now.value += 7 * DAY - 1;
		await run();
		expect(there(sent.id)).toBe(true);
		h.now.value += 1;
		await run();
		expect(there(sent.id)).toBe(false);
	});

	test("stays 7 days after the room has run out", async () => {
		const id = await room(3);
		h.now.value += 2 * DAY;
		const sent = await say(id);
		h.now.value += DAY;
		await run();
		expect(h.items.get(sent.id)?.expiresAt).toBe(h.now.value + 7 * DAY);
		h.now.value += 7 * DAY;
		await run();
		expect(there(sent.id)).toBe(false);
	});

	test("that had run out before the room ended is not brought back", async () => {
		const id = await room();
		const sent = await say(id);
		h.now.value += 8 * DAY;
		await h.rooms.close(id);
		await run();
		expect(there(sent.id)).toBe(false);
	});

	test("is removed at once with the room, when the owner removes it now", async () => {
		const id = await room();
		const sent = await say(id);
		await h.rooms.close(id);
		await h.rooms.forget(id);
		expect(there(sent.id)).toBe(false);
	});
});

describe("a guest item that is still needed", () => {
	test("by an open link stays until the link ends", async () => {
		const item = await guestFile();
		const made = await h.links.create({
			kind: "download",
			itemId: item.id,
			expiresDays: 30,
		});
		h.now.value += 8 * DAY;
		await run();
		expect(there(item.id)).toBe(true);
		await h.links.revoke(made.link.id);
		await run();
		expect(there(item.id)).toBe(false);
	});

	test("by a send that still waits stays until the device has it", async () => {
		h.devices.touch("mac", "Macintosh");
		const phone = h.devices.touch("phone", "iPhone");
		const item = await guestFile();
		h.devices.sendTo("mac", phone.id, item.id);
		h.now.value += 8 * DAY;
		await run();
		expect(there(item.id)).toBe(true);
		h.devices.arrived("phone", item.id);
		await run();
		expect(there(item.id)).toBe(false);
	});

	test("by a send to a device that can no longer come does not stay", async () => {
		h.devices.touch("mac", "Macintosh");
		const phone = h.devices.touch("phone", "iPhone");
		const item = await guestFile();
		h.devices.sendTo("mac", phone.id, item.id);
		h.liveSessions.delete("phone");
		h.now.value += 8 * DAY;
		await run();
		expect(there(item.id)).toBe(false);
	});

	test("stays when its ended room is removed", async () => {
		const id = await room();
		const member = h.rooms.join(id);
		const file = await h.uploads.ingest(
			`room:${id}`,
			"guest",
			{ by: "guest", roomId: id, label: member.label },
			{
				name: "a.txt",
				body: pieces(Buffer.from("aaa")),
				maxBytes: 1024,
				expiresAt: h.now.value + 7 * DAY,
			},
		);
		await h.links.create({ kind: "download", itemId: file.id });
		await h.rooms.close(id);
		await h.rooms.forget(id);
		expect(there(file.id)).toBe(true);
	});
});
