import { DROP_ENDED_KEEP_DAYS } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	dropItem,
	dropLink,
	dropLinkStat,
	dropRoom,
	dropRoomMember,
	sealedSecret,
} from "../db/schema.js";
import { DropLinks } from "./links.js";
import { type DropHarness, makeDrop } from "./test-support.js";

// Links and rooms that have ended: the owner can remove one at once, and each goes by itself 30 days after it ended.

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
	h.settings.publicHostname = "drop.example.test";
});
afterEach(() => h.cleanup());

const DAY = 24 * 60 * 60 * 1000;
const uploadLink = async () =>
	(await h.links.create({ kind: "upload", title: "Trip" })).link.id;
const room = async () =>
	(await h.rooms.create({ title: "Party", directAllowed: false })).room.id;
const linkIds = () => h.links.list().map((l) => l.id);
const roomIds = () => h.rooms.list().map((r) => r.id);
const run = () => h.dropCleanup.run(h.now.value);

describe("remove now", () => {
	test("takes an ended link away with its count", async () => {
		const id = await uploadLink();
		h.links.downloaded(id);
		await h.links.revoke(id);
		h.links.forget(id);
		expect(linkIds()).toEqual([]);
		expect(h.db.select().from(dropLinkStat).all()).toEqual([]);
		expect(h.db.select().from(sealedSecret).all()).toEqual([]);
	});

	test("takes an ended room away with its members and what guests sent and nobody kept", async () => {
		const id = await room();
		const guest = h.rooms.join(id);
		const sent = await h.rooms.post(id, guest.id, "from a guest");
		const kept = await h.rooms.post(id, guest.id, "kept one");
		h.items.keep(kept.id);
		await h.rooms.close(id);
		await h.rooms.forget(id);
		expect(roomIds()).toEqual([]);
		expect(h.db.select().from(dropRoomMember).all()).toEqual([]);
		expect(h.items.get(sent.id)).toBeUndefined();
		expect(h.items.get(kept.id)).toBeDefined();
	});

	test("refuses one that is still open, and one that is not there", async () => {
		const link = await uploadLink();
		const id = await room();
		expect(() => h.links.forget(link)).toThrow(/still open/);
		await expect(h.rooms.forget(id)).rejects.toThrow(/still open/);
		expect(() => h.links.forget("nope")).toThrow(/No such link/);
		await expect(h.rooms.forget("nope")).rejects.toThrow(/No such room/);
		expect(h.db.select().from(dropLink).all()).toHaveLength(1);
		expect(h.db.select().from(dropRoom).all()).toHaveLength(1);
	});
});

describe("a download that is counted", () => {
	test("is not counted for a link that is gone", () => {
		h.links.downloaded("nope");
		expect(h.db.select().from(dropLinkStat).all()).toEqual([]);
	});

	test("that cannot be written is dropped with a code, and ends nothing", async () => {
		const id = await uploadLink();
		const log = vi.fn();
		const links = new DropLinks({
			db: h.db,
			items: h.items,
			uploads: h.uploads,
			settings: () => h.settings,
			clock: () => h.now.value,
			log,
		});
		h.db.$client.pragma("query_only = ON");
		expect(() => links.downloaded(id)).not.toThrow();
		h.db.$client.pragma("query_only = OFF");
		expect(log).toHaveBeenCalledWith("drop: a download could not be counted", {
			code: "SQLITE_READONLY",
		});
		expect(links.get(id)?.downloads).toBe(0);
	});
});

describe("by itself", () => {
	test("is 30 days", () => expect(DROP_ENDED_KEEP_DAYS).toBe(30));

	test("a link or room goes 30 days after it was taken back or closed", async () => {
		const link = await uploadLink();
		const id = await room();
		h.now.value += 2 * DAY;
		await h.links.revoke(link);
		await h.rooms.close(id);
		h.now.value += 30 * DAY - 1;
		await run();
		expect([linkIds(), roomIds()]).toEqual([[link], [id]]);
		h.now.value += 1;
		await run();
		expect([linkIds(), roomIds()]).toEqual([[], []]);
	});

	test("one that ran out goes 30 days after its end date; an open one stays", async () => {
		const link = await uploadLink();
		const id = await room();
		const longLink = (
			await h.links.create({ kind: "upload", title: "x", expiresDays: 30 })
		).link.id;
		h.now.value += 7 * DAY + 30 * DAY - 1;
		await run();
		expect(linkIds()).toContain(link);
		expect(roomIds()).toEqual([id]);
		h.now.value += 1;
		await run();
		// the one for 30 days ended seven days ago: still in the list
		expect(linkIds()).toEqual([longLink]);
		expect(roomIds()).toEqual([]);
	});

	test("one taken back after it had run out counts from the day it ran out", async () => {
		const link = await uploadLink();
		h.now.value += 36 * DAY;
		await h.links.revoke(link);
		h.now.value += DAY;
		await run();
		expect(linkIds()).toEqual([]);
	});

	test("a room that cannot be emptied is skipped, said once, and tried again", async () => {
		const stuck = await room();
		const empty = await room();
		const guest = h.rooms.join(stuck);
		const sent = await h.rooms.post(stuck, guest.id, "from a guest");
		await h.rooms.close(stuck);
		await h.rooms.close(empty);
		const log = vi.fn();
		(h.rooms as unknown as { deps: { log: typeof log } }).deps.log = log;
		const remove = h.items.remove.bind(h.items);
		const broken = vi
			.spyOn(h.items, "remove")
			.mockRejectedValue(new Error("the share does not answer"));
		h.now.value += 31 * DAY;
		expect(await h.rooms.forgetEnded(h.now.value)).toBe(1);
		expect(await h.rooms.forgetEnded(h.now.value)).toBe(0);
		expect(roomIds()).toEqual([stuck]);
		expect(
			log.mock.calls.filter(
				([message]) => message === "drop: an ended room could not be removed",
			),
		).toEqual([
			["drop: an ended room could not be removed", { roomId: stuck }],
		]);
		broken.mockImplementation(remove);
		expect(await h.rooms.forgetEnded(h.now.value)).toBe(1);
		expect(roomIds()).toEqual([]);
		expect(h.items.get(sent.id)).toBeUndefined();
	});

	test("nothing of an item the owner has is touched when its link or room goes", async () => {
		const id = await room();
		await h.rooms.post(id, "owner", "mine", "dev1");
		await h.rooms.close(id);
		h.now.value += 31 * DAY;
		await run();
		expect(
			h.db
				.select()
				.from(dropItem)
				.all()
				.filter((r) => r.deletedAt === null)
				.map((r) => r.text),
		).toEqual(["mine"]);
	});
});
