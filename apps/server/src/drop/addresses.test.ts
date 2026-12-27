import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dropLink, dropRoom, sealedSecret } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { DropAddresses } from "./addresses.js";
import { DropLinks } from "./links.js";
import { type DropHarness, makeDrop, pieces } from "./test-support.js";

// The address of a link or a room, sealed under neod's key so that the owner can copy it again.

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
	h.settings.publicHostname = "drop.example.test";
});
afterEach(() => h.cleanup());

const DAY = 24 * 60 * 60 * 1000;
const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
const names = () =>
	h.db
		.select({ name: sealedSecret.name })
		.from(sealedSecret)
		.all()
		.map((r) => r.name)
		.sort();

async function downloadLink() {
	const item = await h.uploads.ingest(
		"owner",
		"owner",
		{ by: "owner", deviceId: "dev1" },
		{ name: "a.txt", body: pieces(Buffer.from("aaa")), maxBytes: 1024 },
	);
	return h.links.create({ kind: "download", itemId: item.id });
}
const uploadLink = () => h.links.create({ kind: "upload", title: "Trip" });
const room = () => h.rooms.create({ title: "Party" });

describe("the address of a link", () => {
	test("is shown again as it was made, under the hostname of today", async () => {
		const { link, url } = await downloadLink();
		expect(link.canCopy).toBe(true);
		expect(h.links.address(link.id)).toEqual({ url });
		h.settings.publicHostname = "files.example.test";
		expect(h.links.address(link.id)).toEqual({
			url: `https://files.example.test/l/${tokenOf(url)}`,
		});
		h.settings.publicHostname = null;
		expect(() => h.links.address(link.id)).toThrow(/hostname/i);
	});

	test("lies sealed: no table holds the token", async () => {
		const { link, url } = await uploadLink();
		expect(names()).toEqual([`drop/link/${link.id}`]);
		const stored = JSON.stringify([
			h.db.select().from(dropLink).all(),
			h.db.select().from(sealedSecret).all(),
		]);
		expect(stored).not.toContain(tokenOf(url));
		expect(Buffer.from(stored).toString()).not.toContain(
			Buffer.from(tokenOf(url)).toString("base64"),
		);
	});

	test("goes when the link is taken back", async () => {
		const { link } = await downloadLink();
		expect((await h.links.revoke(link.id)).canCopy).toBe(false);
		expect(names()).toEqual([]);
		expect(() => h.links.address(link.id)).toThrow(/No such link/);
	});

	test("is not shown once the link has expired, and the clean-up removes it", async () => {
		const { link } = await uploadLink();
		h.now.value += 8 * DAY;
		expect(h.links.get(link.id)?.canCopy).toBe(false);
		expect(() => h.links.address(link.id)).toThrow(/No such link/);
		await h.dropCleanup.run(h.now.value);
		expect(names()).toEqual([]);
	});

	test("does not open for another link, even if its sealed row is moved there", async () => {
		const first = await uploadLink();
		const second = await uploadLink();
		h.db.$client
			.prepare("delete from sealed_secret where name = ?")
			.run(`drop/link/${second.link.id}`);
		h.db.$client
			.prepare("update sealed_secret set name = ? where name = ?")
			.run(`drop/link/${second.link.id}`, `drop/link/${first.link.id}`);
		expect(() => h.links.address(second.link.id)).toThrow(/cannot show/);
	});

	test("is given only when it is the one the link answers to", async () => {
		const { link } = await uploadLink();
		new SecretStore(h.db, Buffer.alloc(32, 3)).put(
			`drop/link/${link.id}`,
			"AAAAAAAAAAAAAAAAAAAAAA",
		);
		expect(() => h.links.address(link.id)).toThrow(/cannot show/);
	});

	test("a link without one says so", async () => {
		const { link } = await uploadLink();
		h.db.delete(sealedSecret).run();
		expect(h.links.get(link.id)?.canCopy).toBe(false);
		expect(() => h.links.address(link.id)).toThrow(/cannot show/);
	});

	test("without neod's key a link is still made, it just cannot be shown again", async () => {
		const links = new DropLinks({
			db: h.db,
			items: h.items,
			uploads: h.uploads,
			settings: () => h.settings,
			clock: () => h.now.value,
			addresses: new DropAddresses(new SecretStore(h.db, undefined)),
		});
		const { link, url } = await links.create({ kind: "upload", title: "x" });
		expect(url).toMatch(/^https:/);
		expect(link.canCopy).toBe(false);
		expect(() => links.address(link.id)).toThrow(/cannot show/);
		await links.revoke(link.id);
	});
});

describe("the address of a room", () => {
	test("is shown again while the room is open, and goes when it is closed", async () => {
		const made = await room();
		expect(made.room.canCopy).toBe(true);
		expect(h.rooms.address(made.room.id)).toEqual({ url: made.url });
		expect(names()).toEqual([`drop/room/${made.room.id}`]);
		expect(JSON.stringify(h.db.select().from(dropRoom).all())).not.toContain(
			tokenOf(made.url),
		);
		expect((await h.rooms.close(made.room.id)).canCopy).toBe(false);
		expect(names()).toEqual([]);
		expect(() => h.rooms.address(made.room.id)).toThrow(/No such room/);
	});

	test("is not shown once the room has expired, and the clean-up removes it", async () => {
		const made = await room();
		h.now.value += 8 * DAY;
		expect(() => h.rooms.address(made.room.id)).toThrow(/No such room/);
		await h.dropCleanup.run(h.now.value);
		expect(names()).toEqual([]);
	});

	test("the clean-up leaves the addresses of what is still open, and every other secret", async () => {
		const link = await uploadLink();
		const made = await room();
		new SecretStore(h.db, Buffer.alloc(32, 1)).put("backup-servers/x", "y");
		await h.dropCleanup.run(h.now.value);
		expect(names()).toEqual(
			[
				"backup-servers/x",
				`drop/link/${link.link.id}`,
				`drop/room/${made.room.id}`,
			].sort(),
		);
	});
});
