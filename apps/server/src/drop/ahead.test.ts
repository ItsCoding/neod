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
