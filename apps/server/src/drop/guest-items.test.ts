import { DROP_GUEST_KEEP_DAYS } from "@neo/shared";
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

describe("what came through a link to receive files", () => {
	const link = async (expiresDays = 30) =>
		(
			await h.links.create({ kind: "upload", title: "Photos", expiresDays })
		).link;
	const through = (linkId: string) =>
		h.uploads.ingest(
			`link:${linkId}`,
			"guest",
			{ by: "guest", linkId },
			{
				name: "a.txt",
				body: pieces(Buffer.from("aaa")),
				maxBytes: 1024,
				expiresAt: h.now.value + 7 * DAY,
			},
		);
	const dateOf = (id: string) => h.items.get(id)?.expiresAt;

	// The question before a link or a room is ended says how long what was received stays. Both do the same.
	test(`stays ${DROP_GUEST_KEEP_DAYS} days after the link is taken back or the room is closed`, async () => {
		const made = await link();
		const byLink = await through(made.id);
		const id = await room();
		const byRoom = await say(id);
		h.now.value += 6 * DAY;
		await h.links.revoke(made.id);
		await h.rooms.close(id);
		for (const sent of [byLink, byRoom])
			expect(dateOf(sent.id)).toBe(
				h.now.value + DROP_GUEST_KEEP_DAYS * DAY,
			);
		h.now.value += DROP_GUEST_KEEP_DAYS * DAY - 1;
		await run();
		expect([there(byLink.id), there(byRoom.id)]).toEqual([true, true]);
		h.now.value += 1;
		await run();
		expect([there(byLink.id), there(byRoom.id)]).toEqual([false, false]);
	});

	test("stays 7 days after the link has run out", async () => {
		const made = await link(3);
		h.now.value += 2 * DAY;
		const sent = await through(made.id);
		h.now.value += DAY;
		await run();
		expect(dateOf(sent.id)).toBe(h.now.value + 7 * DAY);
	});

	test("is held too when the run-out link is removed before the clean-up came by", async () => {
		const made = await link(3);
		h.now.value += 2 * DAY;
		const sent = await through(made.id);
		h.now.value += DAY + 1000;
		h.links.forget(made.id);
		expect(dateOf(sent.id)).toBe(made.expiresAt + 7 * DAY);
	});

	test("keeps an earlier date it already had, is not brought back, and a kept item has no date", async () => {
		const made = await link();
		const gone = await through(made.id);
		const kept = await through(made.id);
		h.items.keep(kept.id);
		h.now.value += 8 * DAY;
		await h.links.revoke(made.id);
		expect(dateOf(kept.id)).toBeNull();
		await run();
		expect(there(gone.id)).toBe(false);
		expect(there(kept.id)).toBe(true);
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
