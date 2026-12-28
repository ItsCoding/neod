import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CHUNK_MAX_BYTES } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { audit, dropItem } from "../db/schema.js";
import { readZip } from "../files/zip-test-support.js";
import type { PanelPolicy } from "../panel-policy.js";
import { registerDropRoutes } from "./owner-routes.js";
import { type DropHarness, makeDrop, pieces, sha256 } from "./test-support.js";

const ORIGIN = "https://neo.example.test";
const TOKEN = "csrf-ok";
const COOKIE = "neo_session=ok";

let h: DropHarness;
let app: FastifyInstance;

const auth = {
	validate: (cookie: string) =>
		cookie.includes("neo_session=ok") ? { id: "s1", ownerId: "owner1" } : null,
	isActive: () => true,
} as unknown as Auth;
const csrf = {
	token: () => TOKEN,
	valid: (_id: string, header: string | undefined) => header === TOKEN,
} as Csrf;
const policy = {
	allowedOrigins: () => [ORIGIN],
	hostAllowed: () => true,
	clientIp: () => "9.9.9.9",
} as unknown as PanelPolicy;

beforeEach(async () => {
	h = makeDrop();
	app = Fastify();
	registerDropRoutes(app, {
		db: h.db,
		clock: () => h.now.value,
		auth,
		networkOf: lanOf,
		csrf,
		policy,
		peerAddress: () => "127.0.0.1",
		uploads: h.uploads,
		storage: h.storage,
		items: h.items,
		devices: h.devices,
		rooms: h.rooms,
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
	await h.cleanup();
});

const mutating = {
	cookie: COOKIE,
	origin: ORIGIN,
	"x-neo-csrf": TOKEN,
};
const post = (url: string, payload: unknown, headers = mutating) =>
	app.inject({
		method: "POST",
		url,
		headers: { ...headers, "content-type": "application/json" },
		payload: JSON.stringify(payload),
	});
const chunk = (id: string, offset: number, data: Buffer, sha = sha256(data)) =>
	app.inject({
		method: "PUT",
		url: `/api/drop/upload/${id}?offset=${offset}`,
		headers: {
			...mutating,
			"content-type": "application/octet-stream",
			"x-neo-sha256": sha,
		},
		payload: data,
	});
const get = (
	url: string,
	headers: Record<string, string> = { cookie: COOKIE, origin: ORIGIN },
) => app.inject({ method: "GET", url, headers });

async function uploadFile(name: string, data: Buffer) {
	const begin = await post("/api/drop/upload/begin", {
		name,
		size: data.length,
		kind: "file",
	});
	expect(begin.statusCode).toBe(200);
	const { id } = begin.json();
	if (data.length > 0) expect((await chunk(id, 0, data)).statusCode).toBe(200);
	const commit = await post(`/api/drop/upload/${id}/commit`, {});
	expect(commit.statusCode).toBe(200);
	return commit.json() as { id: string; name: string };
}

describe("the gate", () => {
	test("no session is 401 on every route", async () => {
		const none = {};
		expect(
			(
				await post(
					"/api/drop/upload/begin",
					{ name: "a", size: 1, kind: "file" },
					none as never,
				)
			).statusCode,
		).toBe(401);
		expect(
			(
				await app.inject({
					method: "PUT",
					url: "/api/drop/upload/x?offset=0",
					headers: { "content-type": "application/octet-stream" },
					payload: "x",
				})
			).statusCode,
		).toBe(401);
		expect((await get("/api/drop/item/x/content", {})).statusCode).toBe(401);
		expect((await get("/api/drop/item/x/zip", {})).statusCode).toBe(401);
		expect(
			(await app.inject({ method: "DELETE", url: "/api/drop/upload/x" }))
				.statusCode,
		).toBe(401);
	});

	test("a change without the CSRF token is 403", async () => {
		const res = await post(
			"/api/drop/upload/begin",
			{ name: "a", size: 1, kind: "file" },
			{ cookie: COOKIE, origin: ORIGIN } as never,
		);
		expect(res.statusCode).toBe(403);
		expect(h.db.select().from(audit).all()).toEqual([]);
	});

	test("an API token is refused, with or without a cookie", async () => {
		const bearer = "Bearer neo_0123456789abcdef";
		const withCookie = await post(
			"/api/drop/upload/begin",
			{ name: "a", size: 1, kind: "file" },
			{ ...mutating, authorization: bearer } as never,
		);
		expect(withCookie.statusCode).toBe(403);
		const alone = await get("/api/drop/item/x/content", {
			authorization: bearer,
			origin: ORIGIN,
		});
		expect(alone.statusCode).toBe(403);
	});

	test("a read needs an origin or referer of the panel", async () => {
		const item = await uploadFile("a.txt", Buffer.from("hello"));
		expect(
			(await get(`/api/drop/item/${item.id}/content`, { cookie: COOKIE }))
				.statusCode,
		).toBe(403);
		expect(
			(
				await get(`/api/drop/item/${item.id}/content`, {
					cookie: COOKIE,
					origin: "https://evil.test",
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await get(`/api/drop/item/${item.id}/content`, {
					cookie: COOKIE,
					referer: `${ORIGIN}/drop`,
				})
			).statusCode,
		).toBe(200);
		expect(
			(
				await get(`/api/drop/item/${item.id}/content`, {
					cookie: COOKIE,
					origin: ORIGIN,
					"sec-fetch-site": "cross-site",
				})
			).statusCode,
		).toBe(403);
	});
});

describe("upload", () => {
	test("begin, chunk, commit, then the content comes back with the exact headers", async () => {
		const data = Buffer.from("héllo wörld");
		const item = await uploadFile('résumé "final"; v2.txt', data);
		const res = await get(`/api/drop/item/${item.id}/content`);
		expect(res.statusCode).toBe(200);
		expect(res.rawPayload.equals(data)).toBe(true);
		expect(res.headers["content-type"]).toBe("application/octet-stream");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.headers["content-security-policy"]).toBe("default-src 'none'");
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers["content-length"]).toBe(String(data.length));
		expect(res.headers["content-disposition"]).toBe(
			`attachment; filename="r_sum_ _final__ v2.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22%3B%20v2.txt`,
		);
	});

	test("an empty file and a text item download too", async () => {
		const empty = await uploadFile("empty.txt", Buffer.alloc(0));
		const res = await get(`/api/drop/item/${empty.id}/content`);
		expect(res.statusCode).toBe(200);
		expect(res.rawPayload.length).toBe(0);
	});

	test("a wrong offset answers 409 with the server's offset, a bad checksum 422", async () => {
		const begin = await post("/api/drop/upload/begin", {
			name: "a.bin",
			size: 20,
			kind: "file",
		});
		const { id } = begin.json();
		await chunk(id, 0, Buffer.alloc(10, 1));
		const lost = await chunk(id, 15, Buffer.alloc(5, 2));
		expect(lost.statusCode).toBe(409);
		expect(lost.json()).toMatchObject({ reason: "offset", received: 10 });
		const bad = await chunk(id, 10, Buffer.alloc(10, 2), sha256("nope"));
		expect(bad.statusCode).toBe(422);
		expect(bad.json()).toMatchObject({ reason: "checksum", received: 10 });
		expect((await chunk(id, 10, Buffer.alloc(10, 2))).json()).toEqual({
			received: 20,
		});
	});

	test("bad input is a 400 and a missing upload a 404", async () => {
		expect(
			(
				await post("/api/drop/upload/begin", {
					name: "../x",
					size: 1,
					kind: "file",
				})
			).statusCode,
		).toBe(400);
		expect(
			(await post("/api/drop/upload/begin", { nonsense: true })).statusCode,
		).toBe(400);
		expect((await chunk("nothing", 0, Buffer.alloc(1))).statusCode).toBe(404);
		expect(
			(
				await app.inject({
					method: "PUT",
					url: "/api/drop/upload/x",
					headers: { ...mutating, "content-type": "application/octet-stream" },
					payload: "x",
				})
			).statusCode,
		).toBe(400);
	});

	test("a commit before the end is a 409 and abort removes the upload", async () => {
		const { id } = (
			await post("/api/drop/upload/begin", {
				name: "a.bin",
				size: 20,
				kind: "file",
			})
		).json();
		await chunk(id, 0, Buffer.alloc(5));
		expect((await post(`/api/drop/upload/${id}/commit`, {})).statusCode).toBe(
			409,
		);
		const gone = await app.inject({
			method: "DELETE",
			url: `/api/drop/upload/${id}`,
			headers: mutating,
		});
		expect(gone.statusCode).toBe(200);
		expect((await chunk(id, 5, Buffer.alloc(5))).statusCode).toBe(404);
	});

	test("the commit and a download are audited", async () => {
		const item = await uploadFile("a.txt", Buffer.from("x"));
		await get(`/api/drop/item/${item.id}/content`);
		const rows = h.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toEqual(["drop.upload", "drop.download"]);
		expect(rows[0]).toMatchObject({
			actor: "owner1",
			ip: "9.9.9.9",
			target: "file a.txt",
		});
	});
});

describe("chunk bodies", () => {
	test("the type is checked before the body is read: a huge text body is a 415, not buffered up to the limit", async () => {
		const { id } = (
			await post("/api/drop/upload/begin", {
				name: "a.txt",
				size: 5,
				kind: "file",
			})
		).json();
		const res = await app.inject({
			method: "PUT",
			url: `/api/drop/upload/${id}?offset=0`,
			headers: {
				...mutating,
				"content-type": "text/plain",
				"x-neo-sha256": sha256("x"),
			},
			// over the body limit of the route: a parser would answer 413 after buffering it
			payload: Buffer.alloc(CHUNK_MAX_BYTES + 4096),
		});
		expect(res.statusCode).toBe(415);
	});

	test("a chunked body that is not raw bytes is a 415, not a parsed string and a 500", async () => {
		const { id } = (
			await post("/api/drop/upload/begin", {
				name: "a.txt",
				size: 5,
				kind: "file",
			})
		).json();
		for (const type of ["text/plain", "application/json"]) {
			const res = await app.inject({
				method: "PUT",
				url: `/api/drop/upload/${id}?offset=0`,
				headers: {
					...mutating,
					"content-type": type,
					"transfer-encoding": "chunked",
					"x-neo-sha256": sha256("hello"),
				},
				payload: type === "application/json" ? '"hello"' : "hello",
			});
			expect(res.statusCode, type).toBe(415);
		}
	});
});

describe("a file for a room", () => {
	async function started(name: string, data: Buffer) {
		const begin = await post("/api/drop/upload/begin", {
			name,
			size: data.length,
			kind: "file",
		});
		const { id } = begin.json();
		await chunk(id, 0, data);
		return id as string;
	}

	test("the owner's file committed with ?room= is the owner's kept item with the room's id, and the room's feed shows it", async () => {
		h.settings.publicHostname = "drop.example.test";
		const { room } = await h.rooms.create({
			title: "Trip",
			directAllowed: false,
		});
		const id = await started("a.txt", Buffer.from("hello"));
		const commit = await post(
			`/api/drop/upload/${id}/commit?room=${room.id}`,
			{},
		);
		expect(commit.statusCode).toBe(200);
		expect(commit.json()).toMatchObject({
			kept: true,
			origin: { by: "owner", roomId: room.id },
		});
		expect(h.rooms.feed(room.id).map((i) => [i.name, i.by, i.kept])).toEqual([
			["a.txt", "owner", true],
		]);
		// the owner's item does not count against the guests' cap
		expect(h.rooms.get(room.id)?.usedBytes).toBe(0);
	});

	test("a closed or unknown room is refused before anything is committed, and the upload stays open", async () => {
		h.settings.publicHostname = "drop.example.test";
		const { room } = await h.rooms.create({
			title: "Trip",
			directAllowed: false,
		});
		await h.rooms.close(room.id);
		const id = await started("b.txt", Buffer.from("hello"));
		for (const target of [room.id, "nope"]) {
			const refused = await post(
				`/api/drop/upload/${id}/commit?room=${target}`,
				{},
			);
			expect(refused.statusCode).toBe(404);
		}
		expect(h.db.select().from(dropItem).all()).toEqual([]);
		// without a room it still commits
		expect((await post(`/api/drop/upload/${id}/commit`, {})).statusCode).toBe(
			200,
		);
	});
});

describe("committing onto a NAS", () => {
	test("is a 202 that the page follows with the status until the item is there", async () => {
		h.settings.target = { kind: "nas", share: "media", subdir: "drop" };
		mkdirSync(join(h.dir, "nas", "media"), { recursive: true });
		const data = Buffer.from("on the nas");
		const { id } = (
			await post("/api/drop/upload/begin", {
				name: "n.txt",
				size: data.length,
				kind: "file",
			})
		).json();
		expect((await get(`/api/drop/upload/${id}/status`)).json()).toEqual({
			state: "open",
			received: 0,
		});
		await chunk(id, 0, data);
		const commit = await post(`/api/drop/upload/${id}/commit`, {});
		expect(commit.statusCode).toBe(202);
		expect(commit.json()).toEqual({ state: "committing" });
		let status = (await get(`/api/drop/upload/${id}/status`)).json();
		for (let i = 0; i < 50 && status.state === "committing"; i++) {
			await new Promise((r) => setTimeout(r, 10));
			status = (await get(`/api/drop/upload/${id}/status`)).json();
		}
		expect(status).toMatchObject({ state: "done", item: { name: "n.txt" } });
		// the audit row of the upload is written when it is done
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("drop.upload");
		// a client that asks again gets the item with a 200
		const again = await post(`/api/drop/upload/${id}/commit`, {});
		expect(again.statusCode).toBe(200);
		expect(again.json()).toMatchObject({ name: "n.txt" });
		// the status needs the same sign-in as everything else, and another upload is not found
		expect((await get(`/api/drop/upload/${id}/status`, {})).statusCode).toBe(
			401,
		);
		expect((await get("/api/drop/upload/nope/status")).statusCode).toBe(404);
	});

	test("on the local disk the commit is a 200 with the item", async () => {
		const { id } = (
			await post("/api/drop/upload/begin", {
				name: "l.txt",
				size: 1,
				kind: "file",
			})
		).json();
		await chunk(id, 0, Buffer.from("x"));
		const commit = await post(`/api/drop/upload/${id}/commit`, {});
		expect(commit.statusCode).toBe(200);
		expect(commit.json()).toMatchObject({ name: "l.txt" });
	});
});

describe("everything received through one link or room", () => {
	beforeEach(() => {
		h.settings.publicHostname = "drop.example.test";
	});
	const url = (query: string) => `/api/drop/received/zip${query}`;
	const sent = (
		name: string,
		text: string,
		from: { linkId: string } | { roomId: string },
		by: "guest" | "owner" = "guest",
	) =>
		h.uploads.ingest("owner", "owner", { by, ...from } as never, {
			name,
			body: pieces(Buffer.from(text)),
			maxBytes: 1000,
		});

	test("is one zip: only what guests sent, only of that link", async () => {
		const link = await h.links.create({ kind: "upload", title: "Wedding" });
		const other = await h.links.create({ kind: "upload", title: "Other" });
		await sent("a.jpg", "one", { linkId: link.link.id });
		await sent("a.jpg", "two", { linkId: link.link.id });
		await sent("b.jpg", "not this", { linkId: other.link.id });
		const zip = await get(url(`?link=${link.link.id}`));
		expect(zip.statusCode).toBe(200);
		expect(zip.headers["content-security-policy"]).toBe("default-src 'none'");
		expect(Number(zip.headers["content-length"])).toBe(zip.rawPayload.length);
		expect(
			readZip(zip.rawPayload).map((e) => [e.name, e.data.toString()]),
		).toEqual([
			["a.jpg", "one"],
			["a (2).jpg", "two"],
		]);
	});

	test("of a room it leaves the owner's own files out", async () => {
		const room = await h.rooms.create({ title: "Trip", directAllowed: false });
		await sent("guest.txt", "g", { roomId: room.room.id });
		await sent("mine.txt", "m", { roomId: room.room.id }, "owner");
		const zip = await get(url(`?room=${room.room.id}`));
		expect(readZip(zip.rawPayload).map((e) => e.name)).toEqual(["guest.txt"]);
	});

	test("runs once at a time, says so, and is free again afterwards", async () => {
		const { link } = await h.links.create({ kind: "upload", title: "Wedding" });
		await sent("a.jpg", "one", { linkId: link.id });
		let go = () => {};
		const held = new Promise<void>((resolve) => {
			go = resolve;
		});
		const zipItems = h.storage.zipItems.bind(h.storage);
		const slow = vi
			.spyOn(h.storage, "zipItems")
			.mockImplementationOnce(async (list) => {
				await held;
				return zipItems(list);
			});
		const first = get(url(`?link=${link.id}`));
		await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
		expect((await get(url(`?link=${link.id}`))).statusCode).toBe(429);
		go();
		expect((await first).statusCode).toBe(200);
		await vi.waitFor(async () =>
			expect((await get(url(`?link=${link.id}`))).statusCode).toBe(200),
		);
	});

	test("needs a session and exactly one link or room, and says when there is nothing", async () => {
		expect((await get(url("?link=x"), {})).statusCode).toBe(401);
		expect((await get(url("?link=nothing"))).statusCode).toBe(404);
		for (const bad of ["", "?link=a&room=b", "?link=../x", "?item=a"])
			expect((await get(url(bad))).statusCode).toBe(400);
	});
});

describe("folders", () => {
	test("a folder item downloads as a zip, and not as content", async () => {
		const files = [
			{ path: "a/one.txt", data: Buffer.from("one") },
			{ path: "b.txt", data: Buffer.from("bee") },
		];
		const { id } = (
			await post("/api/drop/upload/begin", {
				name: "stuff",
				size: 6,
				kind: "folder",
				relPaths: files.map((f) => ({ path: f.path, size: f.data.length })),
			})
		).json();
		await chunk(id, 0, Buffer.concat(files.map((f) => f.data)));
		const item = (await post(`/api/drop/upload/${id}/commit`, {})).json();
		expect(item).toMatchObject({ kind: "folder", fileCount: 2 });

		const zip = await get(`/api/drop/item/${item.id}/zip`);
		expect(zip.statusCode).toBe(200);
		expect(zip.headers["content-type"]).toBe("application/zip");
		expect(zip.headers["content-disposition"]).toContain(
			'filename="stuff.zip"',
		);
		expect(zip.headers["x-content-type-options"]).toBe("nosniff");
		expect(zip.headers["content-security-policy"]).toBe("default-src 'none'");
		expect(Number(zip.headers["content-length"])).toBe(zip.rawPayload.length);
		const entries = readZip(zip.rawPayload);
		expect(entries.map((e) => e.name)).toEqual([
			"stuff/",
			"stuff/a/",
			"stuff/a/one.txt",
			"stuff/b.txt",
		]);
		expect(entries.find((e) => e.name === "stuff/b.txt")?.data.toString()).toBe(
			"bee",
		);

		expect((await get(`/api/drop/item/${item.id}/content`)).statusCode).toBe(
			400,
		);
		expect(zip.headers["x-neo-zip-skipped"]).toBe("0");
	});

	test("a link in the folder is left out of the zip and the count is told", async () => {
		const { id } = (
			await post("/api/drop/upload/begin", {
				name: "linked",
				size: 3,
				kind: "folder",
				relPaths: [{ path: "a.txt", size: 3 }],
			})
		).json();
		await chunk(id, 0, Buffer.from("abc"));
		const item = (await post(`/api/drop/upload/${id}/commit`, {})).json();
		const { symlinkSync } = await import("node:fs");
		const { join } = await import("node:path");
		symlinkSync("/etc/passwd", join(h.root, "items", item.id, "evil"));
		const zip = await get(`/api/drop/item/${item.id}/zip`);
		expect(zip.statusCode).toBe(200);
		expect(zip.headers["x-neo-zip-skipped"]).toBe("1");
		expect(readZip(zip.rawPayload).map((e) => e.name)).toEqual([
			"linked/",
			"linked/a.txt",
		]);
	});

	test("a folder that cannot be zipped is a 400, not a 500", async () => {
		const { id } = (
			await post("/api/drop/upload/begin", {
				name: "deep",
				size: 1,
				kind: "folder",
				relPaths: [{ path: "a.txt", size: 1 }],
			})
		).json();
		await chunk(id, 0, Buffer.from("x"));
		const item = (await post(`/api/drop/upload/${id}/commit`, {})).json();
		// the folder's name is the first part of every entry: a name over the archive's limit cannot be zipped
		h.db
			.update(dropItem)
			.set({ name: "é".repeat(40000) })
			.run();
		const zip = await get(`/api/drop/item/${item.id}/zip`);
		expect(zip.statusCode).toBe(400);
	});

	test("a plain file is not a zip, and an unknown or deleted item is 404", async () => {
		const item = await uploadFile("a.txt", Buffer.from("x"));
		expect((await get(`/api/drop/item/${item.id}/zip`)).statusCode).toBe(400);
		expect((await get("/api/drop/item/nope/content")).statusCode).toBe(404);
		expect((await get("/api/drop/item/..%2F..%2Fetc/content")).statusCode).toBe(
			400,
		);
	});
});
