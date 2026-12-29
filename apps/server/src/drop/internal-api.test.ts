import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHUNK_MAX_BYTES, NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { dropItem, dropLink } from "../db/schema.js";
import { TargetResolver } from "./files/target.js";
import {
	createInternalApi,
	listenDropSocket,
	readGrant,
	signGrant,
} from "./internal-api.js";
import {
	GRANT_HEADER,
	IP_HEADER,
	NEUTRAL_BODY,
	PROBE_HEADER,
	ResolveReply,
	SHA_HEADER,
} from "./internal-protocol.js";
import { DropLinks } from "./links.js";
import { type DropHarness, makeDrop, pieces, sha256 } from "./test-support.js";

let h: DropHarness;
let app: FastifyInstance;
const KEY = Buffer.alloc(32, 7);
const PASSWORD = "correct horse battery";
const DAY = 24 * 60 * 60 * 1000;
const origin = { by: "owner", deviceId: "dev1" } as const;
const IP = "203.0.113.9";

beforeEach(() => {
	h = makeDrop();
	h.settings.publicHostname = "drop.example.test";
	app = createInternalApi({
		db: h.db,
		links: h.links,
		uploads: h.uploads,
		storage: h.storage,
		settings: () => h.settings,
		clock: () => h.now.value,
		key: KEY,
	});
});
afterEach(async () => {
	await app.close();
	await h.cleanup();
});

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

async function historyFile(name = "photo.jpg", data = "some bytes") {
	return h.uploads.ingest("owner", "owner", origin, {
		name,
		body: pieces(Buffer.from(data)),
		maxBytes: 1024 * 1024,
	});
}

async function resolve(token: string, password?: string, ip = IP) {
	return app.inject({
		method: "POST",
		url: "/resolve",
		headers: { [IP_HEADER]: ip, "content-type": "application/json" },
		payload: { token, ...(password === undefined ? {} : { password }) },
	});
}

/** A download link for a fresh file, and the grant the public service would hold for it. */
async function downloadLink(name = "photo.jpg", data = "some bytes") {
	const item = await historyFile(name, data);
	const { link, url } = await h.links.create({
		kind: "download",
		itemId: item.id,
	});
	const res = await resolve(tokenOf(url));
	const reply = ResolveReply.parse(res.json());
	if (reply.state !== "ok") throw new Error("no grant");
	return { item, link, url, grant: reply.grant, reply };
}

async function uploadLink(over: { capBytes?: number } = {}) {
	const { link, url } = await h.links.create({
		kind: "upload",
		title: "Trip",
		...over,
	});
	const reply = ResolveReply.parse((await resolve(tokenOf(url))).json());
	if (reply.state !== "ok") throw new Error("no grant");
	return { link, url, grant: reply.grant };
}

const withGrant = (grant: string, extra: Record<string, string> = {}) => ({
	[GRANT_HEADER]: grant,
	[IP_HEADER]: IP,
	...extra,
});

async function begin(grant: string, size: number, name = "a.bin") {
	return app.inject({
		method: "POST",
		url: "/upload/begin",
		headers: withGrant(grant, { "content-type": "application/json" }),
		payload: { name, size, kind: "file" },
	});
}

async function chunk(grant: string, id: string, data: Buffer, offset = 0) {
	return app.inject({
		method: "PUT",
		url: `/upload/${id}/chunk?offset=${offset}`,
		headers: withGrant(grant, {
			"content-type": "application/octet-stream",
			[SHA_HEADER]: sha256(data),
		}),
		payload: data,
	});
}

describe("grants", () => {
	test("a grant carries its link and ends; a wrong key, a changed byte or a malformed value reads as nothing", () => {
		const grant = signGrant(KEY, { k: "link", i: "L1", e: 5000 });
		expect(readGrant(KEY, grant, 1000)).toEqual({
			k: "link",
			i: "L1",
			e: 5000,
		});
		expect(readGrant(KEY, grant, 5000)).toBeUndefined();
		expect(readGrant(Buffer.alloc(32, 8), grant, 1000)).toBeUndefined();
		const [payload, mac] = grant.split(".") as [string, string];
		const other = Buffer.from(
			JSON.stringify({ k: "link", i: "L2", e: 5000 }),
		).toString("base64url");
		expect(readGrant(KEY, `${other}.${mac}`, 1000)).toBeUndefined();
		expect(readGrant(KEY, `${payload}.`, 1000)).toBeUndefined();
		expect(readGrant(KEY, payload, 1000)).toBeUndefined();
		expect(readGrant(KEY, "", 1000)).toBeUndefined();
		expect(readGrant(KEY, undefined, 1000)).toBeUndefined();
		expect(readGrant(KEY, "x".repeat(1000), 1000)).toBeUndefined();
	});
});

describe("config and resolve", () => {
	test("config tells the hostname, or null before one is published", async () => {
		const on = await app.inject({ method: "GET", url: "/config" });
		expect(on.json()).toEqual({ hostname: "drop.example.test" });
		h.settings.publicHostname = null;
		const off = await app.inject({ method: "GET", url: "/config" });
		expect(off.json()).toEqual({ hostname: null });
	});

	test("a look through the grant counts like a look, once there is a file", async () => {
		const { link, grant } = await downloadLink();
		const before = h.links.get(link.id)?.uses ?? 0;
		await app.inject({
			method: "GET",
			url: "/link",
			headers: withGrant(grant),
		});
		expect(h.links.get(link.id)?.uses).toBe(before + 1);
	});

	test("a name stored with a character that turns the reading direction reaches a guest with a mark", async () => {
		const { item, link, grant } = await downloadLink();
		const stored = `holiday${String.fromCodePoint(0x202e)}gpj.exe`;
		h.db
			.update(dropItem)
			.set({ name: stored })
			.where(eq(dropItem.id, item.id))
			.run();
		h.db
			.update(dropLink)
			.set({ title: stored })
			.where(eq(dropLink.id, link.id))
			.run();
		const res = await app.inject({
			method: "GET",
			url: "/link",
			headers: withGrant(grant),
		});
		expect(res.json()).toMatchObject({
			title: "holiday\ufffdgpj.exe",
			item: { name: "holiday\ufffdgpj.exe" },
		});
		// and on the owner's page
		expect(h.links.get(link.id)).toMatchObject({
			title: "holiday\ufffdgpj.exe",
			itemName: "holiday\ufffdgpj.exe",
		});
		expect(h.items.get(item.id)?.name).toBe("holiday\ufffdgpj.exe");
	});

	test("a link whose file is still uploading says only that, and hands out nothing yet", async () => {
		const { id } = await h.uploads.begin(
			"owner",
			{ name: "film.mp4", size: 4, kind: "file" },
			"owner",
		);
		const { url } = await h.links.ahead({ uploadId: id });
		const reply = ResolveReply.parse((await resolve(tokenOf(url))).json());
		expect(reply).toMatchObject({
			state: "ok",
			view: { kind: "pending", title: "film.mp4" },
		});
		if (reply.state !== "ok") return;
		expect(JSON.stringify(reply.view)).not.toContain(id);
		// the same view again, for the guest who already holds the grant; without one there is nothing
		const again = await app.inject({
			method: "GET",
			url: "/link",
			headers: withGrant(reply.grant),
		});
		expect(again.json()).toEqual(reply.view);
		for (const headers of [{}, withGrant("x.y")]) {
			const none = await app.inject({ method: "GET", url: "/link", headers });
			expect(none.statusCode).toBe(404);
		}
		for (const itemId of [id, `upload:${id}`, "null"]) {
			const res = await app.inject({
				method: "GET",
				url: `/item/${encodeURIComponent(itemId)}/content`,
				headers: withGrant(reply.grant),
			});
			expect(res.statusCode).toBe(404);
		}
	});

	test("a download link resolves to a grant and the item, a folder with its files", async () => {
		const { reply, item } = await downloadLink("photo.jpg", "abc");
		expect(reply.state).toBe("ok");
		if (reply.state !== "ok") return;
		expect(reply.view).toMatchObject({
			kind: "download",
			title: "photo.jpg",
			item: { id: item.id, name: "photo.jpg", size: 3, moreFiles: 0 },
		});
		const folder = await h.uploads.ingestFiles("owner", "owner", origin, {
			name: "docs",
			kind: "folder",
			files: [
				{ path: "a.txt", size: 2, open: () => pieces(Buffer.from("aa")) },
				{ path: "sub/b.txt", size: 3, open: () => pieces(Buffer.from("bbb")) },
			],
		});
		const { url } = await h.links.create({
			kind: "download",
			itemId: folder.id,
		});
		const view = ResolveReply.parse((await resolve(tokenOf(url))).json());
		expect(view.state === "ok" && view.view).toMatchObject({
			kind: "download",
			item: {
				kind: "folder",
				files: expect.arrayContaining([
					{ path: "a.txt", size: 2 },
					{ path: "sub/b.txt", size: 3 },
				]),
				moreFiles: 0,
			},
		});
	});

	test("an upload link resolves to what it can still take", async () => {
		const { url } = await h.links.create({
			kind: "upload",
			title: "Trip",
			capBytes: 1000,
		});
		const reply = ResolveReply.parse((await resolve(tokenOf(url))).json());
		expect(reply.state === "ok" && reply.view).toEqual({
			kind: "upload",
			title: "Trip",
			expiresAt: h.now.value + 7 * DAY,
			remainingBytes: 1000,
		});
	});

	test("a password link asks first, says when it was wrong, and gives a grant for the right one", async () => {
		const { url } = await h.links.create({
			kind: "upload",
			title: "Locked",
			password: PASSWORD,
		});
		const token = tokenOf(url);
		expect((await resolve(token)).json()).toEqual({
			state: "password",
			wrong: false,
		});
		expect((await resolve(token, "not the password")).json()).toEqual({
			state: "password",
			wrong: true,
		});
		const ok = ResolveReply.parse((await resolve(token, PASSWORD)).json());
		expect(ok.state).toBe("ok");
	});

	test("an unknown, revoked or expired token and a blocked address are the same 404", async () => {
		const b = await h.links.create({ kind: "upload", title: "B" });
		await h.links.revoke(b.link.id);
		const c = await h.links.create({
			kind: "upload",
			title: "C",
			expiresDays: 1,
		});
		h.now.value += 2 * DAY;
		const responses = await Promise.all([
			resolve("A".repeat(22)),
			resolve(tokenOf(b.url)),
			resolve(tokenOf(c.url)),
		]);
		const locked = await h.links.create({
			kind: "upload",
			title: "L",
			password: PASSWORD,
		});
		for (let i = 0; i < 5; i++) {
			await resolve(tokenOf(locked.url), "wrong password!", "198.51.100.1");
		}
		// five wrong tries block the address: even the right password is the neutral answer now
		responses.push(
			await resolve(tokenOf(locked.url), PASSWORD, "198.51.100.1"),
		);
		for (const res of responses) {
			expect(res.statusCode).toBe(404);
			expect(res.body).toBe(JSON.stringify(NEUTRAL_BODY));
		}
	});

	test("bad input is a 400 that does not echo it", async () => {
		const secret = "SECRET-INPUT-VALUE";
		for (const payload of [
			{ token: 5, extra: secret },
			{ token: "" },
			{ token: "x", password: secret.repeat(100) },
			{ password: secret },
		]) {
			const res = await app.inject({
				method: "POST",
				url: "/resolve",
				headers: { [IP_HEADER]: IP, "content-type": "application/json" },
				payload,
			});
			expect(res.statusCode).toBe(400);
			expect(res.body).not.toContain(secret);
		}
		const noIp = await app.inject({
			method: "POST",
			url: "/resolve",
			headers: { "content-type": "application/json" },
			payload: { token: "x" },
		});
		expect(noIp.statusCode).toBe(400);
		const badIp = await app.inject({
			method: "POST",
			url: "/resolve",
			headers: { [IP_HEADER]: "not-an-ip", "content-type": "application/json" },
			payload: { token: "x" },
		});
		expect(badIp.statusCode).toBe(400);
		const broken = await app.inject({
			method: "POST",
			url: "/resolve",
			headers: { [IP_HEADER]: IP, "content-type": "application/json" },
			payload: `{"token": "${secret}`,
		});
		expect(broken.statusCode).toBe(400);
		expect(broken.body).not.toContain(secret);
	});

	test("an unknown route and a wrong method are the neutral 404", async () => {
		for (const [method, url] of [
			["GET", "/"],
			["GET", "/nothing"],
			["GET", "/resolve"],
			["POST", "/config"],
			["GET", "/item/x/other"],
			["DELETE", "/upload/x/chunk"],
		] as const) {
			const res = await app.inject({ method, url, headers: withGrant("") });
			expect(res.statusCode).toBe(404);
			expect(res.body).toBe(JSON.stringify(NEUTRAL_BODY));
		}
	});
});

describe("the grant is needed", () => {
	test("no grant, a forged grant, an expired grant and a grant of a link that is gone are the neutral 404 on every route", async () => {
		const { item, link } = await downloadLink();
		const expired = signGrant(KEY, {
			k: "link",
			i: link.id,
			e: h.now.value - 1,
		});
		const forged = signGrant(Buffer.alloc(32, 1), {
			k: "link",
			i: link.id,
			e: h.now.value + DAY,
		});
		const unknown = signGrant(KEY, {
			k: "link",
			i: "nothing",
			e: h.now.value + DAY,
		});
		const routes = [
			{ method: "GET", url: `/item/${item.id}/content` },
			{ method: "GET", url: `/item/${item.id}/zip` },
			{ method: "POST", url: "/upload/begin" },
			{ method: "PUT", url: "/upload/abc/chunk?offset=0" },
			{ method: "POST", url: "/upload/abc/commit" },
			{ method: "GET", url: "/upload/abc/status" },
			{ method: "POST", url: "/upload/abc/abort" },
		] as const;
		for (const grant of [undefined, "", "junk", expired, forged, unknown]) {
			for (const route of routes) {
				const res = await app.inject({
					...route,
					headers: grant === undefined ? { [IP_HEADER]: IP } : withGrant(grant),
				});
				expect(res.statusCode, `${route.method} ${route.url}`).toBe(404);
				expect(res.body).toBe(JSON.stringify(NEUTRAL_BODY));
			}
		}
	});

	test("a revoked link ends its grants at once; so does an expired one", async () => {
		const { item, link, grant } = await downloadLink();
		const ok = await app.inject({
			method: "GET",
			url: `/item/${item.id}/content`,
			headers: withGrant(grant),
		});
		expect(ok.statusCode).toBe(200);
		await h.links.revoke(link.id);
		const gone = await app.inject({
			method: "GET",
			url: `/item/${item.id}/content`,
			headers: withGrant(grant),
		});
		expect(gone.statusCode).toBe(404);
		expect(gone.body).toBe(JSON.stringify(NEUTRAL_BODY));

		const second = await downloadLink("b.bin", "bb");
		h.now.value += 8 * DAY;
		const late = await app.inject({
			method: "GET",
			url: `/item/${second.item.id}/content`,
			// a grant that has not run out (12 h from `resolve`) of a link that has
			headers: withGrant(
				signGrant(KEY, {
					k: "link",
					i: second.link.id,
					e: h.now.value + DAY,
				}),
			),
		});
		expect(late.statusCode).toBe(404);
	});
});

describe("downloads", () => {
	test("a file comes as an attachment with the security headers", async () => {
		const { item, grant } = await downloadLink('re"port;\n.txt', "hello");
		const res = await app.inject({
			method: "GET",
			url: `/item/${item.id}/content`,
			headers: withGrant(grant),
		});
		expect(res.statusCode).toBe(200);
		expect(res.body).toBe("hello");
		expect(res.headers).toMatchObject({
			"content-type": "application/octet-stream",
			"content-length": "5",
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'",
			"cache-control": "no-store",
		});
		const disposition = String(res.headers["content-disposition"]);
		expect(disposition).toMatch(/^attachment; filename="/);
		expect(disposition).toContain("filename*=UTF-8''");
		expect(disposition).not.toMatch(/[\r\n]/);
	});

	const JPEG = `${Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("latin1")}0123456789`;
	const picture = async (name: string, data: Buffer) => {
		const item = await h.uploads.ingest("owner", "owner", origin, {
			name,
			body: pieces(data),
			maxBytes: 1000,
		});
		const { url, link } = await h.links.create({
			kind: "download",
			itemId: item.id,
		});
		const reply = ResolveReply.parse((await resolve(tokenOf(url))).json());
		if (reply.state !== "ok" || reply.view.kind !== "download")
			throw new Error("no grant");
		const view = (headers: Record<string, string> = {}) =>
			app.inject({
				method: "GET",
				url: `/item/${item.id}/view`,
				headers: withGrant(reply.grant, headers),
			});
		return { item, link, view, preview: reply.view.item.preview };
	};
	const jpeg = Buffer.from(JPEG, "latin1");

	test("a picture is shown by its bytes, in a sandbox, and showing it is no download", async () => {
		const shown = await picture("notes.txt", jpeg);
		expect(shown.preview).toBe("image");
		const res = await shown.view();
		expect(res.statusCode).toBe(200);
		expect(res.rawPayload.equals(jpeg)).toBe(true);
		expect(res.headers).toMatchObject({
			"content-type": "image/jpeg",
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'; sandbox",
			"cache-control": "no-store",
		});
		expect(String(res.headers["content-disposition"])).toMatch(/^inline/);
		await new Promise((r) => setTimeout(r, 20));
		expect(h.links.get(shown.link.id)?.downloads).toBe(0);
	});

	test("what is no picture by its bytes is not shown, whatever its name", async () => {
		for (const [name, data] of [
			["photo.jpg", "<script>alert(1)</script>"],
			["photo.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>'],
			["page.html", "<!doctype html>"],
		] as const) {
			const other = await picture(name, Buffer.from(data));
			expect(other.preview).toBeUndefined();
			expect((await other.view()).statusCode).toBe(404);
		}
	});

	test("one range comes as 206, one outside the file as 416, and several as the whole file", async () => {
		const { view } = await picture("a.jpg", jpeg);
		const part = await view({ range: "bytes=4-6" });
		expect(part.statusCode).toBe(206);
		expect(part.body).toBe("012");
		expect(part.headers["content-range"]).toBe(`bytes 4-6/${jpeg.length}`);
		expect(part.headers["content-length"]).toBe("3");
		expect((await view({ range: "bytes=-2" })).body).toBe("89");
		const out = await view({ range: "bytes=500-" });
		expect(out.statusCode).toBe(416);
		expect(out.headers["content-range"]).toBe(`bytes */${jpeg.length}`);
		expect((await view({ range: "bytes=0-1,4-5" })).statusCode).toBe(200);
	});

	/** Holds every call of a storage method until `go`. */
	const holdAll = (method: "headOf" | "openRead") => {
		let go = () => {};
		const held = new Promise<void>((resolve) => {
			go = resolve;
		});
		const real = h.storage[method].bind(h.storage) as (
			...args: unknown[]
		) => Promise<never>;
		const spy = vi
			.spyOn(h.storage, method)
			.mockImplementation(async (...args: unknown[]) => {
				await held;
				return real(...args);
			});
		return { go, spy };
	};
	const from = (n: number) => ({ [IP_HEADER]: `203.0.113.${n}` });

	test("a guest has six previews open at once, all guests 24, and the places come back", async () => {
		const { view } = await picture("a.jpg", jpeg);
		const { go, spy } = holdAll("headOf");
		const open = [1, 2, 3, 4].flatMap((n) =>
			Array.from({ length: 6 }, () => view(from(n))),
		);
		await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(24));
		expect((await view(from(1))).statusCode).toBe(429);
		expect((await view(from(5))).statusCode).toBe(429);
		go();
		for (const res of await Promise.all(open)) expect(res.statusCode).toBe(200);
		await vi.waitFor(async () =>
			expect((await view(from(1))).statusCode).toBe(200),
		);
	});

	test("one address has 60 downloads open at once; another address still gets its file", async () => {
		const { grant, item } = await downloadLink("a.txt", "abc");
		const get = (n: number) =>
			app.inject({
				method: "GET",
				url: `/item/${item.id}/content`,
				headers: withGrant(grant, from(n)),
			});
		const { go, spy } = holdAll("openRead");
		const open = Array.from({ length: 60 }, () => get(1));
		await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(60));
		expect((await get(1)).statusCode).toBe(429);
		const other = get(2);
		await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(61));
		go();
		expect((await other).body).toBe("abc");
		await Promise.all(open);
		await vi.waitFor(async () => expect((await get(1)).statusCode).toBe(200));
	});

	test("the link of another file does not show it", async () => {
		const mine = await picture("a.jpg", jpeg);
		const { grant } = await downloadLink("b.txt", "bbb");
		const res = await app.inject({
			method: "GET",
			url: `/item/${mine.item.id}/view`,
			headers: withGrant(grant),
		});
		expect(res.statusCode).toBe(404);
	});

	test("a folder comes as a zip, and only as a zip", async () => {
		const folder = await h.uploads.ingestFiles("owner", "owner", origin, {
			name: "docs",
			kind: "folder",
			files: [
				{ path: "a.txt", size: 2, open: () => pieces(Buffer.from("aa")) },
			],
		});
		const { url } = await h.links.create({
			kind: "download",
			itemId: folder.id,
		});
		const reply = ResolveReply.parse((await resolve(tokenOf(url))).json());
		if (reply.state !== "ok") throw new Error("no grant");
		const zip = await app.inject({
			method: "GET",
			url: `/item/${folder.id}/zip`,
			headers: withGrant(reply.grant),
		});
		expect(zip.statusCode).toBe(200);
		expect(zip.headers["content-type"]).toBe("application/zip");
		expect(zip.rawPayload.subarray(0, 2).toString()).toBe("PK");
		expect(String(zip.headers["content-disposition"])).toContain("docs.zip");
		const content = await app.inject({
			method: "GET",
			url: `/item/${folder.id}/content`,
			headers: withGrant(reply.grant),
		});
		expect(content.statusCode).toBe(404);
	});

	test("a file that left whole is counted, with its time; a look, a probe and a refusal are not", async () => {
		const { item, link, grant } = await downloadLink("a.txt", "aaa");
		const count = () => h.links.get(link.id);
		const get = (headers: Record<string, string> = {}, path = "content") =>
			app.inject({
				method: "GET",
				url: `/item/${item.id}/${path}`,
				headers: withGrant(grant, headers),
			});
		expect(count()).toMatchObject({ downloads: 0, lastDownloadAt: null });
		await get({ [PROBE_HEADER]: "1" });
		await get({}, "zip");
		expect(count()?.downloads).toBe(0);
		h.now.value += 1000;
		await get();
		await get();
		await vi.waitFor(() => expect(count()?.downloads).toBe(2));
		expect(count()?.lastDownloadAt).toBe(h.now.value);
	});

	test("a folder taken as a zip is counted", async () => {
		const folder = await h.uploads.ingestFiles("owner", "owner", origin, {
			name: "docs",
			kind: "folder",
			files: [
				{ path: "a.txt", size: 2, open: () => pieces(Buffer.from("aa")) },
			],
		});
		const made = await h.links.create({ kind: "download", itemId: folder.id });
		const reply = ResolveReply.parse((await resolve(tokenOf(made.url))).json());
		if (reply.state !== "ok") throw new Error("no grant");
		const zip = await app.inject({
			method: "GET",
			url: `/item/${folder.id}/zip`,
			headers: withGrant(reply.grant),
		});
		expect(zip.statusCode).toBe(200);
		await vi.waitFor(() =>
			expect(h.links.get(made.link.id)?.downloads).toBe(1),
		);
	});

	test("a download the guest breaks off is not counted", async () => {
		const { item, link, grant } = await downloadLink(
			"big.bin",
			"x".repeat(1024 * 1024),
		);
		// far more than the sockets hold, so that breaking off leaves most of it unsent
		truncateSync(join(h.root, "items", item.id, "big.bin"), 64 * 1024 * 1024);
		await app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.server.address() as AddressInfo;
		const closed = new Promise<void>((resolve) => {
			app.server.once("connection", (socket) => socket.once("close", resolve));
		});
		await new Promise<void>((resolve, reject) => {
			const req = httpRequest(
				{
					host: "127.0.0.1",
					port,
					path: `/item/${item.id}/content`,
					headers: withGrant(grant),
				},
				(res) => {
					res.once("data", () => {
						req.destroy();
						resolve();
					});
				},
			);
			req.on("error", reject);
			req.end();
		});
		await closed;
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(h.links.get(link.id)?.downloads).toBe(0);
	});

	test("the guest is never told how often the file was taken", async () => {
		const { item, grant, url } = await downloadLink("a.txt", "aaa");
		await app.inject({
			method: "GET",
			url: `/item/${item.id}/content`,
			headers: withGrant(grant),
		});
		const again = await resolve(tokenOf(url));
		expect(again.statusCode).toBe(200);
		expect(again.body).not.toMatch(/downloads|lastDownload/);
	});

	test("a file is not a zip", async () => {
		const { item, grant } = await downloadLink();
		const res = await app.inject({
			method: "GET",
			url: `/item/${item.id}/zip`,
			headers: withGrant(grant),
		});
		expect(res.statusCode).toBe(404);
	});

	test("the grant of link A cannot read the item of link B, nor an item that has no link", async () => {
		const a = await downloadLink("a.txt", "aaa");
		const b = await downloadLink("b.txt", "bbb");
		const loose = await historyFile("loose.txt", "xxx");
		for (const id of [b.item.id, loose.id, "nothing"]) {
			const res = await app.inject({
				method: "GET",
				url: `/item/${id}/content`,
				headers: withGrant(a.grant),
			});
			expect(res.statusCode).toBe(404);
			expect(res.body).toBe(JSON.stringify(NEUTRAL_BODY));
		}
	});

	test("an item that was deleted is gone from its link", async () => {
		const { item, grant } = await downloadLink();
		await h.items.remove(item.id);
		const res = await app.inject({
			method: "GET",
			url: `/item/${item.id}/content`,
			headers: withGrant(grant),
		});
		expect(res.statusCode).toBe(404);
	});

	test("an upload-only grant cannot download", async () => {
		const { item } = await downloadLink();
		const up = await uploadLink();
		const res = await app.inject({
			method: "GET",
			url: `/item/${item.id}/content`,
			headers: withGrant(up.grant),
		});
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe(JSON.stringify(NEUTRAL_BODY));
	});
});

describe("uploads through an upload-only link", () => {
	test("begin, chunk, commit make a guest item that expires in 7 days and remembers its link", async () => {
		const { link, grant } = await uploadLink();
		const data = Buffer.from("guest bytes");
		const started = await begin(grant, data.length, "hello.txt");
		expect(started.statusCode).toBe(200);
		const { id } = started.json() as { id: string };
		expect((await chunk(grant, id, data)).json()).toEqual({
			received: data.length,
		});
		const status = await app.inject({
			method: "GET",
			url: `/upload/${id}/status`,
			headers: withGrant(grant),
		});
		expect(status.json()).toEqual({ state: "open", received: data.length });
		const done = await app.inject({
			method: "POST",
			url: `/upload/${id}/commit`,
			headers: withGrant(grant),
		});
		expect(done.statusCode).toBe(200);
		expect(done.json()).toEqual({ state: "done" });
		const rows = h.db.select().from(dropItem).all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			name: "hello.txt",
			originBy: "guest",
			originLinkId: link.id,
			// m-8 of review-5: the history says which link the guest used ("Guest Trip"), not only "A guest"
			originLabel: "Trip",
			kept: false,
			expiresAt: h.now.value + 7 * DAY,
			hidden: false,
		});
	});

	test("the cap holds across two uploads; an abort gives the room back", async () => {
		const { link, grant } = await uploadLink({ capBytes: 100 });
		const first = await begin(grant, 60, "one.bin");
		expect(first.statusCode).toBe(200);
		const second = await begin(grant, 60, "two.bin");
		expect(second.statusCode).toBe(413);
		expect(second.json()).toMatchObject({ reason: "quota" });
		const { id } = first.json() as { id: string };
		expect(
			(
				await app.inject({
					method: "POST",
					url: `/upload/${id}/abort`,
					headers: withGrant(grant),
				})
			).statusCode,
		).toBe(200);
		expect(h.links.get(link.id)?.usedBytes).toBe(0);
		const third = await begin(grant, 60, "two.bin");
		expect(third.statusCode).toBe(200);
		expect(h.links.get(link.id)?.usedBytes).toBe(60);
	});

	test("a begin that fails gives its room back", async () => {
		const { link, grant } = await uploadLink({ capBytes: 100 });
		h.free.value = 0;
		const res = await begin(grant, 50);
		expect(res.statusCode).toBeGreaterThanOrEqual(400);
		expect(h.links.get(link.id)?.usedBytes).toBe(0);
	});

	// Review-5, I-2: the room was taken from the link at `begin` and given back only by /abort, kept in a map in memory.
	describe("the room of an upload goes back on every end path (it lives in the upload's row)", () => {
		const commitOf = (grant: string, id: string) =>
			app.inject({
				method: "POST",
				url: `/upload/${id}/commit`,
				headers: withGrant(grant),
			});
		const abortOf = (grant: string, id: string) =>
			app.inject({
				method: "POST",
				url: `/upload/${id}/abort`,
				headers: withGrant(grant),
			});
		const idOf = (res: { json(): unknown }) =>
			(res.json() as { id: string }).id;
		/**
		 * What the stale sweep of the clean-up does once the uploads are a day old (the clock stays: the grant of the guest is only
		 * good for 12 hours, and the test goes on with it).
		 */
		const sweep = () => h.uploads.removeOlderThan(h.now.value + 1);

		test("the stale sweep: a dropped big upload no longer blocks the retry (no 413)", async () => {
			const { link, grant } = await uploadLink({ capBytes: 100 });
			expect((await begin(grant, 80, "big.bin")).statusCode).toBe(200);
			// the tab was closed: no chunk, no abort. The retry is refused while the first is open.
			expect((await begin(grant, 80, "big.bin")).statusCode).toBe(413);
			expect(await sweep()).toBe(1);
			expect(h.links.get(link.id)?.usedBytes).toBe(0);
			const retry = await begin(grant, 80, "big.bin");
			expect(retry.statusCode).toBe(200);
			expect(h.links.get(link.id)?.usedBytes).toBe(80);
		});

		test("a neod restart keeps what the open uploads hold, and the sweep gives it back afterwards", async () => {
			const { link, grant } = await uploadLink({ capBytes: 100 });
			const data = Buffer.alloc(80, 1);
			const id = idOf(await begin(grant, 80, "big.bin"));
			expect((await chunk(grant, id, data)).statusCode).toBe(200);
			// A new process: new objects over the same database, nothing in memory.
			await app.close();
			const links = new DropLinks({
				db: h.db,
				items: h.items,
				uploads: h.uploads,
				settings: () => h.settings,
				clock: () => h.now.value,
			});
			app = createInternalApi({
				db: h.db,
				links,
				uploads: h.uploads,
				storage: h.storage,
				settings: () => h.settings,
				clock: () => h.now.value,
				key: KEY,
			});
			expect(links.get(link.id)?.usedBytes).toBe(80);
			expect((await begin(grant, 80, "again.bin")).statusCode).toBe(413);
			// the upload goes on where it was, and the abort of the new process gives the room back
			expect((await abortOf(grant, id)).statusCode).toBe(200);
			expect(links.get(link.id)?.usedBytes).toBe(0);
			const next = idOf(await begin(grant, 80, "again.bin"));
			await app.close();
			await sweep();
			expect(next).toBeTruthy();
			expect(links.get(link.id)?.usedBytes).toBe(0);
		});

		test("a commit keeps the bytes (once): the link stays at its total, whatever else happens to the row", async () => {
			const { link, grant } = await uploadLink({ capBytes: 100 });
			const data = Buffer.alloc(60, 2);
			const id = idOf(await begin(grant, 60, "one.bin"));
			await chunk(grant, id, data);
			expect((await commitOf(grant, id)).statusCode).toBe(200);
			expect(h.links.get(link.id)?.usedBytes).toBe(60);
			expect((await begin(grant, 41, "x.bin")).statusCode).toBe(413);
			expect((await begin(grant, 40, "two.bin")).statusCode).toBe(200);
			expect(h.links.get(link.id)?.usedBytes).toBe(100);
			// the sweep of a day later removes the committed row and the open one: only the open one's room goes back
			await sweep();
			expect(h.links.get(link.id)?.usedBytes).toBe(60);
		});

		test("a failed commit leaves the upload open with its room (it can be committed again), and abort or sweep give it back", async () => {
			const { link, grant } = await uploadLink({ capBytes: 100 });
			const data = Buffer.alloc(60, 3);
			const id = idOf(await begin(grant, 60, "one.bin"));
			await chunk(grant, id, data);
			const spy = vi
				.spyOn(h.storage, "commitInto")
				.mockRejectedValueOnce(new Error("the disk is gone"));
			expect((await commitOf(grant, id)).statusCode).toBeGreaterThanOrEqual(
				400,
			);
			spy.mockRestore();
			// still open and still counted: not twice, not zero
			expect(h.links.get(link.id)?.usedBytes).toBe(60);
			expect((await begin(grant, 41, "x.bin")).statusCode).toBe(413);
			// the retry works and counts once
			expect((await commitOf(grant, id)).statusCode).toBe(200);
			expect(h.links.get(link.id)?.usedBytes).toBe(60);
			// a second upload whose commit fails and is then aborted
			const second = idOf(await begin(grant, 40, "two.bin"));
			await chunk(grant, second, Buffer.alloc(40, 4));
			vi.spyOn(h.storage, "commitInto").mockRejectedValueOnce(new Error("x"));
			await commitOf(grant, second);
			expect(h.links.get(link.id)?.usedBytes).toBe(100);
			expect((await abortOf(grant, second)).statusCode).toBe(200);
			expect(h.links.get(link.id)?.usedBytes).toBe(60);
			// and one whose commit fails and that is then left to the sweep
			const third = idOf(await begin(grant, 40, "three.bin"));
			await chunk(grant, third, Buffer.alloc(40, 5));
			vi.spyOn(h.storage, "commitInto").mockRejectedValueOnce(new Error("y"));
			await commitOf(grant, third);
			expect(h.links.get(link.id)?.usedBytes).toBe(100);
			await sweep();
			expect(h.links.get(link.id)?.usedBytes).toBe(60);
		});

		test("two begins at once cannot both take the last room", async () => {
			const { link, grant } = await uploadLink({ capBytes: 100 });
			const answers = await Promise.all([
				begin(grant, 60, "a.bin"),
				begin(grant, 60, "b.bin"),
				begin(grant, 60, "c.bin"),
			]);
			expect(answers.map((r) => r.statusCode).sort()).toEqual([200, 413, 413]);
			expect(h.links.get(link.id)?.usedBytes).toBe(60);
		});

		test("the guest's view of the link counts the room open uploads hold", async () => {
			const { link, url, grant } = await uploadLink({ capBytes: 100 });
			await begin(grant, 70, "a.bin");
			const reply = ResolveReply.parse((await resolve(tokenOf(url))).json());
			expect(reply).toMatchObject({
				state: "ok",
				view: { kind: "upload", remainingBytes: 30 },
			});
			expect(h.links.get(link.id)?.usedBytes).toBe(70);
		});
	});

	test("a chunk over 50 MiB is a 413", async () => {
		const { grant } = await uploadLink({ capBytes: 2 ** 31 });
		const started = await begin(grant, CHUNK_MAX_BYTES + 10);
		const { id } = started.json() as { id: string };
		const res = await chunk(grant, id, Buffer.alloc(CHUNK_MAX_BYTES + 1));
		expect(res.statusCode).toBe(413);
	});

	test("a chunk with a wrong SHA-256 is a 422 and leaves the upload where it was", async () => {
		const { grant } = await uploadLink();
		const { id } = (await begin(grant, 4)).json() as { id: string };
		const res = await app.inject({
			method: "PUT",
			url: `/upload/${id}/chunk?offset=0`,
			headers: withGrant(grant, {
				"content-type": "application/octet-stream",
				[SHA_HEADER]: sha256("other"),
			}),
			payload: Buffer.from("data"),
		});
		expect(res.statusCode).toBe(422);
		expect(res.json()).toMatchObject({ reason: "checksum", received: 0 });
	});

	test("a chunk that is not octet-stream is a 415, one at the wrong offset a 409", async () => {
		const { grant } = await uploadLink();
		const { id } = (await begin(grant, 8)).json() as { id: string };
		const wrongType = await app.inject({
			method: "PUT",
			url: `/upload/${id}/chunk?offset=0`,
			headers: withGrant(grant, {
				"content-type": "application/json",
				[SHA_HEADER]: sha256("{}"),
			}),
			payload: "{}",
		});
		expect(wrongType.statusCode).toBe(415);
		const wrongOffset = await chunk(grant, id, Buffer.from("data"), 4);
		expect(wrongOffset.statusCode).toBe(409);
		expect(wrongOffset.json()).toMatchObject({ received: 0 });
	});

	test("bad input is a 400 without the input in the answer", async () => {
		const { grant } = await uploadLink();
		const secret = "SECRET-NAME";
		for (const payload of [
			{ name: secret, size: -1, kind: "file" },
			{ name: secret, size: 1, kind: "other" },
			{ name: secret, size: 1, kind: "folder" },
			{ size: 1, kind: "file" },
		]) {
			const res = await app.inject({
				method: "POST",
				url: "/upload/begin",
				headers: withGrant(grant, { "content-type": "application/json" }),
				payload,
			});
			expect(res.statusCode).toBe(400);
			expect(res.body).not.toContain(secret);
		}
		const badId = await app.inject({
			method: "GET",
			url: `/upload/${encodeURIComponent("../x")}/status`,
			headers: withGrant(grant),
		});
		expect([400, 404]).toContain(badId.statusCode);
		const noSha = await app.inject({
			method: "PUT",
			url: "/upload/abc/chunk?offset=0",
			headers: withGrant(grant, { "content-type": "application/octet-stream" }),
			payload: Buffer.from("x"),
		});
		expect(noSha.statusCode).toBe(400);
		const noOffset = await app.inject({
			method: "PUT",
			url: "/upload/abc/chunk",
			headers: withGrant(grant, {
				"content-type": "application/octet-stream",
				[SHA_HEADER]: sha256("x"),
			}),
			payload: Buffer.from("x"),
		});
		expect(noOffset.statusCode).toBe(400);
	});

	test("a download grant cannot upload", async () => {
		const { grant } = await downloadLink();
		const res = await begin(grant, 5);
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe(JSON.stringify(NEUTRAL_BODY));
		expect(h.db.select().from(dropItem).all()).toHaveLength(1);
	});

	test("the upload of one link is not reachable with the grant of another", async () => {
		const a = await uploadLink();
		const b = await uploadLink();
		const { id } = (await begin(a.grant, 4)).json() as { id: string };
		for (const call of [
			() => chunk(b.grant, id, Buffer.from("data")),
			() =>
				app.inject({
					method: "POST",
					url: `/upload/${id}/commit`,
					headers: withGrant(b.grant),
				}),
			() =>
				app.inject({
					method: "GET",
					url: `/upload/${id}/status`,
					headers: withGrant(b.grant),
				}),
			() =>
				app.inject({
					method: "POST",
					url: `/upload/${id}/abort`,
					headers: withGrant(b.grant),
				}),
		]) {
			const res = await call();
			expect(res.statusCode).toBe(404);
		}
		expect((await chunk(a.grant, id, Buffer.from("data"))).statusCode).toBe(
			200,
		);
	});

	test("a commit before every byte is in is a 409", async () => {
		const { grant } = await uploadLink();
		const { id } = (await begin(grant, 10)).json() as { id: string };
		await chunk(grant, id, Buffer.from("half"));
		const res = await app.inject({
			method: "POST",
			url: `/upload/${id}/commit`,
			headers: withGrant(grant),
		});
		expect(res.statusCode).toBe(409);
		expect(res.json()).toMatchObject({ reason: "incomplete", received: 4 });
	});
});

describe("the socket", () => {
	test("listens on a unix socket with mode 0660 and answers over it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-drop-api-"));
		const path = join(dir, "api.sock");
		try {
			await listenDropSocket(app, path);
			expect(statSync(path).mode & 0o777).toBe(0o660);
			const body = await new Promise<string>((resolve, reject) => {
				const req = httpRequest(
					{ socketPath: path, path: "/config" },
					(res) => {
						const parts: Buffer[] = [];
						res.on("data", (c: Buffer) => parts.push(c));
						res.on("end", () => resolve(Buffer.concat(parts).toString()));
					},
				);
				req.on("error", reject);
				req.end();
			});
			expect(JSON.parse(body)).toEqual({ hostname: "drop.example.test" });
		} finally {
			await app.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the disk with Drop's files is away", () => {
	const NAME = "Holiday-Archive";
	const calls = (grant: string, itemId: string, uploadGrant: string) => [
		{ method: "GET" as const, url: `/item/${itemId}/content`, grant },
		{ method: "GET" as const, url: `/item/${itemId}/zip`, grant },
		{
			method: "POST" as const,
			url: "/upload/begin",
			grant: uploadGrant,
			payload: { name: "a.txt", size: 3, kind: "file" },
		},
		{ method: "GET" as const, url: "/nothing-of-this-name", grant },
	];

	test("a guest reads nothing of it either when something on the disk is in the way, or root's side refuses", async () => {
		const { grant, item } = await downloadLink("a.txt", "abc");
		const upload = await uploadLink();
		const unknown = await app.inject({
			method: "POST",
			url: "/resolve",
			headers: { [IP_HEADER]: IP },
			payload: { token: "x".repeat(43) },
		});
		const mount = mkdtempSync(join(tmpdir(), "neo-drop-guest-"));
		mkdirSync(join(mount, "elsewhere"));
		mkdirSync(join(mount, "neod"));
		symlinkSync(join(mount, "elsewhere"), join(mount, "neod", "drop"));
		const disk = {
			name: NAME,
			mount,
			folder: join(mount, "neod", "drop"),
			encrypted: false,
			since: "1",
		};
		for (const ready of [
			async () => disk,
			async () => {
				throw new NeoError("CONFLICT", `Something is in ${NAME}/neod`);
			},
			async () => {
				throw new Error(`EACCES: ${NAME}`);
			},
		]) {
			const logged: unknown[] = [];
			const target = new TargetResolver({
				settings: () => ({
					...h.settings,
					target: { kind: "disk", disk: "disk1", diskId: "a".repeat(32) },
				}),
				storage: { ensureMounted: async () => {}, pathOf: () => mount },
				disks: { ready },
				localRoot: join(mount, "local"),
				stagingRoot: join(mount, "staging"),
				log: (message, detail) => logged.push([message, detail]),
			});
			const spies = (["files", "root"] as const).map((method) =>
				vi
					.spyOn(h.storage, method)
					.mockImplementation(() => target.resolve() as never),
			);
			for (const { grant: with_, ...call } of calls(
				grant,
				item.id,
				upload.grant,
			)) {
				const res = await app.inject({ ...call, headers: withGrant(with_) });
				expect(res.statusCode, call.url).toBe(404);
				expect(res.body, call.url).toBe(unknown.body);
			}
			// the reason is kept for the owner
			expect(logged.length).toBeGreaterThan(0);
			for (const spy of spies) spy.mockRestore();
		}
		rmSync(mount, { recursive: true, force: true });
	});

	test("a guest gets the same answer as for an unknown link, with no word of the disk", async () => {
		const { grant, item, url } = await downloadLink("a.txt", "abc");
		const upload = await uploadLink();
		const unknown = await app.inject({
			method: "POST",
			url: "/resolve",
			headers: { [IP_HEADER]: IP },
			payload: { token: "x".repeat(43) },
		});
		expect(unknown.statusCode).toBe(404);
		// neod knows it is away, or finds out only when it asks for a file
		for (const known of [true, false]) {
			const spies = (["files", "root"] as const).map((method) =>
				vi
					.spyOn(h.storage, method)
					.mockRejectedValue(
						new NeoError("UNAVAILABLE", `The disk ${NAME} is not connected`),
					),
			);
			const guests = createInternalApi({
				db: h.db,
				links: h.links,
				uploads: h.uploads,
				storage: h.storage,
				settings: () => h.settings,
				away: () => known,
				clock: () => h.now.value,
				key: KEY,
			});
			for (const { grant: with_, ...call } of calls(
				grant,
				item.id,
				upload.grant,
			)) {
				const res = await guests.inject({ ...call, headers: withGrant(with_) });
				expect(res.statusCode, `${call.url} ${known}`).toBe(404);
				expect(res.body, call.url).toBe(unknown.body);
				expect(JSON.stringify(res.headers)).not.toContain(NAME);
			}
			if (known) {
				const res = await guests.inject({
					method: "POST",
					url: "/resolve",
					headers: { [IP_HEADER]: IP },
					payload: { token: tokenOf(url) },
				});
				expect(res.body).toBe(unknown.body);
			}
			await guests.close();
			for (const spy of spies) spy.mockRestore();
		}
	});
});
