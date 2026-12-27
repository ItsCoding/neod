import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dropItem } from "../db/schema.js";
import { type DropHarness, makeDrop, pieces, sha256 } from "./test-support.js";

// A link for a file that is still being uploaded: it can be copied at once, says so to whoever opens it, and is the
// file's link when the upload is done.

let h: DropHarness;
beforeEach(() => {
	h = makeDrop({ publicHostname: "drop.example.test" });
});
afterEach(() => h.cleanup());

const owner = { by: "owner" as const, deviceId: "dev1" };
const DATA = Buffer.from("all of it");

const begin = async (who = "owner") =>
	(
		await h.uploads.begin(
			who,
			{ name: "film.mp4", size: DATA.length, kind: "file" },
			who === "owner" ? "owner" : "guest",
		)
	).id;

async function finish(id: string) {
	await h.uploads.chunk(id, "owner", 0, pieces(DATA), sha256(DATA));
	return h.uploads.commit(id, "owner", owner, null);
}

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
const open = (url: string, password?: string) =>
	h.links.resolve(tokenOf(url), password, "192.0.2.7");

describe("a link for a file that is still uploading", () => {
	test("is there at once, and hands out the file when the upload is done", async () => {
		const upload = await begin();
		const made = await h.links.ahead({ uploadId: upload });
		expect(made.link).toMatchObject({
			kind: "download",
			title: "film.mp4",
			itemId: null,
			uploading: true,
			state: "active",
			canCopy: expect.any(Boolean),
		});
		expect(await open(made.url)).toMatchObject({
			ok: true,
			link: { uploading: true, itemId: null },
		});

		const item = await finish(upload);
		expect(h.links.get(made.link.id)).toMatchObject({
			itemId: item.id,
			itemName: "film.mp4",
			state: "active",
		});
		expect(h.links.get(made.link.id)?.uploading).toBeUndefined();
		expect(await open(made.url)).toMatchObject({
			ok: true,
			link: { itemId: item.id },
		});
		expect(h.links.handsOut(item.id)).toBe(true);
	});

	test("ends with an upload that is given up", async () => {
		const upload = await begin();
		const made = await h.links.ahead({ uploadId: upload });
		await h.uploads.abort(upload, "owner");
		expect(await open(made.url)).toEqual({ ok: false });
		expect(h.links.list()).toMatchObject([
			{ id: made.link.id, state: "revoked" },
		]);
	});

	test("asks for its password first, like any link", async () => {
		const upload = await begin();
		const made = await h.links.ahead({
			uploadId: upload,
			password: "a long password",
		});
		expect(await open(made.url)).toEqual({ ok: "password" });
		expect(await open(made.url, "a long password")).toMatchObject({
			ok: true,
			link: { uploading: true },
		});
	});

	test("is the plain link of an upload that has just finished", async () => {
		const upload = await begin();
		const item = await finish(upload);
		const made = await h.links.ahead({ uploadId: upload, expiresDays: 3 });
		expect(made.link).toMatchObject({ itemId: item.id });
	});

	test("is made for the owner's own upload only", async () => {
		const guest = await begin("link:l1");
		for (const uploadId of [guest, "nothing"]) {
			await expect(h.links.ahead({ uploadId })).rejects.toThrow();
		}
		expect(h.links.list()).toEqual([]);
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});
});

const MINUTE = 60 * 1000;

describe("a link whose upload stops", () => {
	test("ends after 15 minutes without a byte, and says why", async () => {
		const upload = await begin();
		const made = await h.links.ahead({ uploadId: upload });
		h.now.value += 14 * MINUTE;
		expect(await open(made.url)).toMatchObject({ ok: true });
		h.now.value += 2 * MINUTE;
		expect(await open(made.url)).toEqual({ ok: false });
		expect(h.links.list()).toMatchObject([
			{ id: made.link.id, state: "revoked", stopped: true, itemId: null },
		]);
		expect(h.links.list()[0]?.uploading).toBeUndefined();
		// finishing the upload later does not bring the link back
		await finish(upload);
		expect(await open(made.url)).toEqual({ ok: false });
	});

	test("goes on while bytes keep arriving", async () => {
		const upload = await begin();
		const made = await h.links.ahead({ uploadId: upload });
		h.now.value += 14 * MINUTE;
		const part = DATA.subarray(0, 3);
		await h.uploads.chunk(upload, "owner", 0, pieces(part), sha256(part));
		h.now.value += 14 * MINUTE;
		expect(await open(made.url)).toMatchObject({
			ok: true,
			link: { uploading: true },
		});
	});

	test("says why when the upload is given up, and not when the owner takes the link back", async () => {
		const given = await begin();
		const first = await h.links.ahead({ uploadId: given });
		await h.uploads.abort(given, "owner");
		expect(h.links.get(first.link.id)).toMatchObject({ stopped: true });

		const taken = await h.links.ahead({ uploadId: await begin() });
		await h.links.revoke(taken.link.id);
		expect(h.links.get(taken.link.id)?.stopped).toBeUndefined();
		expect(h.links.get(taken.link.id)?.uploading).toBeUndefined();
	});

	test("waits another 15 minutes after a move to the store that failed", async () => {
		const upload = await begin();
		const made = await h.links.ahead({ uploadId: upload });
		await h.uploads.chunk(upload, "owner", 0, pieces(DATA), sha256(DATA));
		// the move to the store takes long and fails
		const commitInto = h.storage.commitInto.bind(h.storage);
		h.storage.commitInto = async () => {
			h.now.value += 20 * MINUTE;
			throw new Error("the NAS is gone");
		};
		await expect(
			h.uploads.commit(upload, "owner", owner, null),
		).rejects.toThrow();
		h.storage.commitInto = commitInto;
		expect(await open(made.url)).toMatchObject({ ok: true });
		h.now.value += 16 * MINUTE;
		expect(await open(made.url)).toEqual({ ok: false });
	});

	test("tells the owner's pages when a guest's look ends it", async () => {
		const upload = await begin();
		const made = await h.links.ahead({ uploadId: upload });
		h.now.value += 16 * MINUTE;
		let told = 0;
		h.events.on("links", () => told++);
		await open(made.url);
		expect(told).toBeGreaterThan(0);
	});

	test("does not count the looks at a file that is not there yet", async () => {
		const upload = await begin();
		const made = await h.links.ahead({ uploadId: upload });
		await open(made.url);
		await open(made.url);
		expect(h.links.get(made.link.id)?.uses).toBe(0);
		await finish(upload);
		expect(h.links.get(made.link.id)).toMatchObject({
			uses: 0,
			lastUsedAt: null,
		});
		await open(made.url);
		expect(h.links.get(made.link.id)?.uses).toBe(1);
	});
});
