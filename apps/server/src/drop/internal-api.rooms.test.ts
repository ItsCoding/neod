import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNER_MEMBER, type RoomEvent } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { audit } from "../db/schema.js";
import { readZip } from "../files/zip-test-support.js";
import {
	createInternalApi,
	listenDropSocket,
	readGrant,
	signGrant,
} from "./internal-api.js";
import {
	GRANT_HEADER,
	IP_HEADER,
	type JoinReply,
	NEUTRAL_BODY,
	ResolveReply,
	SHA_HEADER,
} from "./internal-protocol.js";
import { PRESENT_MS } from "./rooms.js";
import { type DropHarness, makeDrop, pieces, sha256 } from "./test-support.js";

// The room routes of the socket API: resolve with kind "room", join, post, presence, the event stream, signal, uploads and
// downloads. The stream is read over a real unix socket (that is how the public service reads it).

let h: DropHarness;
let app: FastifyInstance;
let dir: string;
let socket: string;
const KEY = Buffer.alloc(32, 7);
const IP = "203.0.113.9";
const DAY = 24 * 60 * 60 * 1000;
const PASSWORD = "correct horse battery";

beforeEach(async () => {
	h = makeDrop();
	h.settings.publicHostname = "drop.example.test";
	app = createInternalApi({
		db: h.db,
		links: h.links,
		rooms: h.rooms,
		uploads: h.uploads,
		storage: h.storage,
		settings: () => h.settings,
		clock: () => h.now.value,
		key: KEY,
		keepaliveMs: 50,
	});
	dir = mkdtempSync(join(tmpdir(), "neo-rooms-"));
	socket = join(dir, "api.sock");
	await listenDropSocket(app, socket);
});
afterEach(async () => {
	await app.close();
	await h.cleanup();
	rmSync(dir, { recursive: true, force: true });
});

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

const headers = (grant: string, extra: Record<string, string> = {}) => ({
	[GRANT_HEADER]: grant,
	[IP_HEADER]: IP,
	...extra,
});

async function resolve(token: string, password?: string, kind = "room") {
	return app.inject({
		method: "POST",
		url: "/resolve",
		headers: { [IP_HEADER]: IP, "content-type": "application/json" },
		payload: { token, kind, ...(password === undefined ? {} : { password }) },
	});
}

/** A room, the grant the public service holds for its address, and (after `join`) a member's. */
async function makeRoom(
	over: Partial<Parameters<typeof h.rooms.create>[0]> = {},
) {
	const made = await h.rooms.create({
		title: "Trip",
		directAllowed: false,
		...over,
	});
	const reply = ResolveReply.parse((await resolve(tokenOf(made.url))).json());
	if (reply.state !== "ok") throw new Error("no grant");
	return { ...made, id: made.room.id, grant: reply.grant, view: reply.view };
}

async function joinRoom(grant: string, label?: string) {
	const res = await app.inject({
		method: "POST",
		url: "/room/join",
		headers: headers(grant, { "content-type": "application/json" }),
		payload: label === undefined ? {} : { label },
	});
	if (res.statusCode !== 200) throw new Error(`join ${res.statusCode}`);
	return res.json() as JoinReply;
}

/** A room with a guest in it. */
async function guestIn(
	over: Parameters<typeof makeRoom>[0] = {},
	label = "Anna",
) {
	const room = await makeRoom(over);
	const joined = await joinRoom(room.grant, label);
	return { ...room, member: joined.member, memberGrant: joined.grant };
}

const post = (grant: string, text: string) =>
	app.inject({
		method: "POST",
		url: "/room/post",
		headers: headers(grant, { "content-type": "application/json" }),
		payload: { text },
	});

/** Opens the event stream as the public service does, and keeps what arrives. */
function stream(grant: string) {
	const events: RoomEvent[] = [];
	let ended = false;
	let status = 0;
	let raw = "";
	const req = httpRequest({
		socketPath: socket,
		path: "/room/events",
		headers: headers(grant),
	});
	const opened = new Promise<void>((resolve, reject) => {
		req.on("response", (res) => {
			status = res.statusCode ?? 0;
			res.setEncoding("utf8");
			res.on("data", (text: string) => {
				raw += text;
				for (;;) {
					const at = raw.indexOf("\n\n");
					if (at < 0) break;
					const block = raw.slice(0, at);
					raw = raw.slice(at + 2);
					const data = block
						.split("\n")
						.find((line) => line.startsWith("data: "));
					if (data) events.push(JSON.parse(data.slice(6)) as RoomEvent);
				}
			});
			res.on("end", () => {
				ended = true;
			});
			res.on("close", () => {
				ended = true;
			});
			resolve();
		});
		req.on("error", (error) => {
			ended = true;
			if (!status) reject(error);
		});
	});
	req.end();
	return {
		events,
		opened,
		isEnded: () => ended,
		status: () => status,
		types: () => events.map((e) => e.type),
		close: () => req.destroy(),
		/** Waits until `check` is true of what arrived (or the stream ended). */
		until: async (check: () => boolean) => {
			for (let i = 0; i < 200 && !check() && !ended; i++) {
				await new Promise((r) => setTimeout(r, 10));
			}
		},
	};
}

describe("grants of rooms", () => {
	test("a room grant carries its room and, when a member has one, the member", () => {
		const plain = signGrant(KEY, { k: "room", i: "R1", e: 5000 });
		expect(readGrant(KEY, plain, 1000)).toEqual({
			k: "room",
			i: "R1",
			e: 5000,
		});
		const member = signGrant(KEY, { k: "room", i: "R1", m: "M1", e: 5000 });
		expect(readGrant(KEY, member, 1000)).toEqual({
			k: "room",
			i: "R1",
			m: "M1",
			e: 5000,
		});
		expect(readGrant(KEY, member, 5000)).toBeUndefined();
		// a link's grant cannot name a member, and a kind that is neither is nothing
		expect(
			readGrant(
				KEY,
				signGrant(KEY, { k: "link", i: "L1", m: "M1", e: 5000 }),
				1,
			),
		).toBeUndefined();
		expect(
			readGrant(KEY, signGrant(KEY, { k: "x" as "link", i: "L1", e: 5000 }), 1),
		).toBeUndefined();
	});
});

describe("resolve", () => {
	test("a room token with kind room is a grant and a view; the same token as a link is the neutral answer", async () => {
		const room = await makeRoom({ capBytes: 5000, directAllowed: true });
		expect(room.view).toEqual({
			kind: "room",
			title: "Trip",
			expiresAt: h.now.value + 7 * DAY,
			remainingBytes: 5000,
			directAllowed: true,
		});
		expect(readGrant(KEY, room.grant, h.now.value)).toMatchObject({
			k: "room",
			i: room.id,
		});
		const asLink = await app.inject({
			method: "POST",
			url: "/resolve",
			headers: { [IP_HEADER]: IP, "content-type": "application/json" },
			payload: { token: tokenOf(room.url) },
		});
		expect(asLink.statusCode).toBe(404);
		expect(asLink.json()).toEqual(NEUTRAL_BODY);
		const { url } = await h.links.create({ kind: "upload", title: "x" });
		const linkAsRoom = await resolve(tokenOf(url));
		expect(linkAsRoom.statusCode).toBe(404);
		expect(linkAsRoom.json()).toEqual(NEUTRAL_BODY);
	});

	test("a password room asks, and a closed one is neutral", async () => {
		const made = await h.rooms.create({
			title: "x",
			password: PASSWORD,
			directAllowed: false,
		});
		const token = tokenOf(made.url);
		expect((await resolve(token)).json()).toEqual({
			state: "password",
			wrong: false,
		});
		expect((await resolve(token, "wrong wrong wrong")).json()).toEqual({
			state: "password",
			wrong: true,
		});
		expect((await resolve(token, PASSWORD)).json()).toMatchObject({
			state: "ok",
		});
		await h.rooms.close(made.room.id);
		const gone = await resolve(token, PASSWORD);
		expect(gone.statusCode).toBe(404);
		expect(gone.json()).toEqual(NEUTRAL_BODY);
	});
});

describe("join, post and presence", () => {
	test("join makes a member and a grant that names it; the room is told and the audit has the join", async () => {
		const room = await makeRoom();
		const watch = stream(room.grant);
		// a grant without a member cannot open the stream
		await watch.opened;
		expect(watch.status()).toBe(404);
		const joined = await joinRoom(room.grant, "  Anna ");
		expect(joined.member).toEqual({ id: expect.any(String), label: "Anna" });
		expect(readGrant(KEY, joined.grant, h.now.value)).toEqual({
			k: "room",
			i: room.id,
			m: joined.member.id,
			// ends when the grant it replaces ends
			e: readGrant(KEY, room.grant, h.now.value)?.e,
		});
		const rows = h.db
			.select()
			.from(audit)
			.where(eq(audit.action, "drop.room.join"))
			.all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			actor: "guest",
			ip: IP,
			target: "room Trip",
		});
		expect(JSON.stringify(rows)).not.toContain(tokenOf(room.url));
	});

	test("a default name is Guest n; a bad body is refused", async () => {
		const room = await makeRoom();
		expect((await joinRoom(room.grant)).member.label).toBe("Guest 1");
		const bad = await app.inject({
			method: "POST",
			url: "/room/join",
			headers: headers(room.grant, { "content-type": "application/json" }),
			payload: { label: 5 },
		});
		expect(bad.statusCode).toBe(400);
	});

	test("what acts in a room needs a member's grant: the room's own grant gets the neutral answer", async () => {
		const room = await makeRoom();
		for (const [method, url, payload] of [
			["POST", "/room/post", { text: "x" }],
			["POST", "/room/presence", undefined],
			["POST", "/room/signal", { to: "x", data: "y" }],
			["POST", "/room/direct", { to: "x", name: "f", size: 1 }],
			["POST", "/upload/begin", { name: "a", size: 1, kind: "file" }],
		] as const) {
			const res = await app.inject({
				method,
				url,
				headers: headers(
					room.grant,
					payload ? { "content-type": "application/json" } : {},
				),
				...(payload ? { payload } : {}),
			});
			expect([method, url, res.statusCode, res.json()]).toEqual([
				method,
				url,
				404,
				NEUTRAL_BODY,
			]);
		}
	});

	test("a member's text reaches the feed and the cap; a long one and an empty one are refused", async () => {
		const room = await guestIn({ capBytes: 100 });
		expect((await post(room.memberGrant, "hello")).statusCode).toBe(200);
		expect(h.rooms.feed(room.id).map((i) => i.name)).toEqual(["hello"]);
		expect((await post(room.memberGrant, "x".repeat(200))).statusCode).toBe(
			413,
		);
		expect((await post(room.memberGrant, "")).statusCode).toBe(400);
		const big = await post(room.memberGrant, "y".repeat(70_000));
		expect(big.statusCode).toBe(413);
	});

	test("presence is a heartbeat; a member the room has forgotten is neutral", async () => {
		const room = await guestIn();
		h.now.value += PRESENT_MS + 1000;
		expect(h.rooms.presence(room.id)).toEqual([]);
		const beat = await app.inject({
			method: "POST",
			url: "/room/presence",
			headers: headers(room.memberGrant),
		});
		expect(beat.json()).toEqual({ ok: true });
		expect(h.rooms.presence(room.id)).toHaveLength(1);
		// the member row is gone: its grant is no grant
		h.db.run(`delete from drop_room_member`);
		const again = await app.inject({
			method: "POST",
			url: "/room/presence",
			headers: headers(room.memberGrant),
		});
		expect(again.statusCode).toBe(404);
		expect(again.json()).toEqual(NEUTRAL_BODY);
	});

	test("the view route answers for the room's own grant", async () => {
		const room = await makeRoom({ capBytes: 700 });
		const res = await app.inject({
			method: "GET",
			url: "/room/view",
			headers: headers(room.grant),
		});
		expect(res.json()).toEqual({ view: room.view });
		expect(res.headers["cache-control"]).toBe("no-store");
	});
});

describe("one room cannot reach another", () => {
	test("a grant of room A reads nothing of room B: not its items, not its stream, not its members", async () => {
		const a = await guestIn({ title: "A" });
		const b = await guestIn({ title: "B" }, "Ben");
		await h.rooms.post(b.id, b.member.id, "secret of B");
		const item = h.rooms.feed(b.id)[0];
		// an item of B is held by B only
		const downloads = [`/item/${item?.id}/content`, `/item/${item?.id}/zip`];
		for (const url of downloads) {
			for (const grant of [a.grant, a.memberGrant]) {
				const res = await app.inject({
					method: "GET",
					url,
					headers: headers(grant),
				});
				expect(res.statusCode).toBe(404);
				expect(res.json()).toEqual(NEUTRAL_BODY);
			}
		}
		const watch = stream(a.memberGrant);
		await watch.until(() => watch.events.length > 0);
		expect(JSON.stringify(watch.events)).not.toContain("secret of B");
		watch.close();
		// a member id of B in a grant of A: the grant is no grant
		const forged = signGrant(KEY, {
			k: "room",
			i: a.id,
			m: b.member.id,
			e: h.now.value + 1000,
		});
		const res = await post(forged, "x");
		expect(res.statusCode).toBe(404);
		expect(res.json()).toEqual(NEUTRAL_BODY);
	});

	test("a room's grant is not a link's: no download of a link item, no link upload", async () => {
		const room = await guestIn();
		const { url } = await h.links.create({ kind: "upload", title: "x" });
		const linkGrant = ResolveReply.parse(
			(
				await app.inject({
					method: "POST",
					url: "/resolve",
					headers: { [IP_HEADER]: IP, "content-type": "application/json" },
					payload: { token: tokenOf(url) },
				})
			).json(),
		);
		if (linkGrant.state !== "ok") throw new Error("no grant");
		for (const [grant, path] of [
			[linkGrant.grant, "/room/events"],
			[linkGrant.grant, "/room/view"],
		] as const) {
			const res = await app.inject({
				method: "GET",
				url: path,
				headers: headers(grant),
			});
			expect(res.statusCode).toBe(404);
		}
		const post1 = await post(linkGrant.grant, "x");
		expect(post1.statusCode).toBe(404);
		expect(room.memberGrant).toBeTruthy();
	});
});

describe("uploads and downloads in a room", () => {
	async function upload(grant: string, name: string, data: Buffer) {
		const begin = await app.inject({
			method: "POST",
			url: "/upload/begin",
			headers: headers(grant, { "content-type": "application/json" }),
			payload: { name, size: data.length, kind: "file" },
		});
		if (begin.statusCode !== 200) return { begin };
		const { id } = begin.json() as { id: string };
		const chunk = await app.inject({
			method: "PUT",
			url: `/upload/${id}/chunk?offset=0`,
			headers: headers(grant, {
				"content-type": "application/octet-stream",
				[SHA_HEADER]: sha256(data),
			}),
			payload: data,
		});
		const commit = await app.inject({
			method: "POST",
			url: `/upload/${id}/commit`,
			headers: headers(grant),
		});
		return { begin, chunk, commit, id };
	}

	test("a member's file is an item of the room with the member's name; every member of the room can download it", async () => {
		const room = await guestIn();
		const other = await joinRoom(room.grant, "Ben");
		const done = await upload(
			room.memberGrant,
			"photo.jpg",
			Buffer.from("bytes!"),
		);
		expect(done.commit?.json()).toEqual({ state: "done" });
		const [item] = h.rooms.feed(room.id);
		expect(item).toMatchObject({
			name: "photo.jpg",
			by: "guest",
			label: "Anna",
			kept: false,
			expiresAt: h.now.value + 7 * DAY,
		});
		// Ben (another member) and the plain room grant both download it, as an attachment
		for (const grant of [other.grant, room.grant]) {
			const res = await app.inject({
				method: "GET",
				url: `/item/${item?.id}/content`,
				headers: headers(grant),
			});
			expect(res.statusCode).toBe(200);
			expect(res.body).toBe("bytes!");
			expect(res.headers["content-disposition"]).toMatch(/^attachment/);
			expect(res.headers["x-content-type-options"]).toBe("nosniff");
			expect(res.headers["content-security-policy"]).toBe("default-src 'none'");
		}
		// the room's cap now holds it
		expect(h.rooms.get(room.id)?.usedBytes).toBe(6);
		// the upload is the room's: another room's member cannot commit or see it
		const stranger = await guestIn({ title: "Other" }, "Eve");
		const peek = await app.inject({
			method: "GET",
			url: `/upload/${done.id}/status`,
			headers: headers(stranger.memberGrant),
		});
		expect(peek.statusCode).toBe(404);
	});

	test("the room's cap holds across members", async () => {
		const room = await guestIn({ capBytes: 10 });
		const ben = await joinRoom(room.grant, "Ben");
		expect(
			(await upload(room.memberGrant, "a.bin", Buffer.alloc(6))).commit
				?.statusCode,
		).toBe(200);
		const refused = await upload(ben.grant, "b.bin", Buffer.alloc(6));
		expect(refused.begin.statusCode).toBe(413);
		expect(refused.begin.json()).toMatchObject({ reason: "quota" });
		expect(
			(await upload(ben.grant, "c.bin", Buffer.alloc(4))).commit?.statusCode,
		).toBe(200);
	});

	test("an item that is a text, a deleted item and a link's item are not downloadable", async () => {
		const room = await guestIn();
		await post(room.memberGrant, "just text");
		const text = h.rooms.feed(room.id)[0];
		const res = await app.inject({
			method: "GET",
			url: `/item/${text?.id}/content`,
			headers: headers(room.grant),
		});
		expect(res.statusCode).toBe(404);
		const done = await upload(room.memberGrant, "f.bin", Buffer.from("zz"));
		expect(done.commit?.statusCode).toBe(200);
		const file = h.rooms.feed(room.id).find((i) => i.name === "f.bin");
		await h.items.remove(file?.id ?? "");
		const gone = await app.inject({
			method: "GET",
			url: `/item/${file?.id}/content`,
			headers: headers(room.grant),
		});
		expect(gone.statusCode).toBe(404);
	});

	test("a picture in a room is not shown by the page, only downloaded", async () => {
		const room = await guestIn();
		await upload(
			room.memberGrant,
			"a.jpg",
			Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
		);
		const [item] = h.rooms.feed(room.id);
		const res = await app.inject({
			method: "GET",
			url: `/item/${item?.id}/view`,
			headers: headers(room.memberGrant),
		});
		expect(res.statusCode).toBe(404);
	});

	const all = (grant: string) =>
		app.inject({ method: "GET", url: "/room/zip", headers: headers(grant) });

	test("all files of the room come as one zip: no text, no other room's, two of one name both", async () => {
		const room = await guestIn({ title: "Trip: day 1/2" });
		const ben = await joinRoom(room.grant, "Ben");
		await upload(room.memberGrant, "photo.jpg", Buffer.from("one"));
		await upload(ben.grant, "Photo.jpg", Buffer.from("two"));
		await post(room.memberGrant, "just text");
		await h.uploads.ingest(
			"owner",
			"owner",
			{ by: "owner", deviceId: "dev1", roomId: room.id },
			{ name: "plan.pdf", body: pieces(Buffer.from("three")), maxBytes: 1000 },
		);
		const other = await guestIn({ title: "Other" }, "Eve");
		await upload(other.memberGrant, "secret.txt", Buffer.from("not yours"));

		// who opened the link and did not enter is nobody the room shows: they get nothing
		expect((await all(room.grant)).statusCode).toBe(404);
		for (const grant of [room.memberGrant, ben.grant]) {
			const res = await all(grant);
			expect(res.statusCode).toBe(200);
			expect(res.headers["content-type"]).toBe("application/zip");
			expect(res.headers["content-disposition"]).toMatch(/^attachment/);
			expect(res.headers["x-content-type-options"]).toBe("nosniff");
			expect(Number(res.headers["content-length"])).toBe(res.rawPayload.length);
			expect(
				readZip(res.rawPayload)
					.map((e) => [e.name, e.data.toString()])
					.sort(),
			).toEqual(
				[
					["photo.jpg", "one"],
					["Photo (2).jpg", "two"],
					["plan.pdf", "three"],
				].sort(),
			);
		}
	});

	test("a room without a file, a link and a closed room have no such zip", async () => {
		const room = await guestIn();
		await post(room.memberGrant, "just text");
		expect((await all(room.memberGrant)).statusCode).toBe(404);
		await upload(room.memberGrant, "a.txt", Buffer.from("a"));
		expect((await all(room.memberGrant)).statusCode).toBe(200);
		await h.rooms.close(room.id);
		expect((await all(room.memberGrant)).statusCode).toBe(404);
	});

	test("one guest takes the room once at a time; another guest is not held up, and the place is free again", async () => {
		const room = await guestIn();
		const ben = await joinRoom(room.grant, "Ben");
		await upload(room.memberGrant, "a.txt", Buffer.from("a"));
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
		const first = all(room.memberGrant);
		await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
		expect((await all(room.memberGrant)).statusCode).toBe(429);
		expect((await all(ben.grant)).statusCode).toBe(200);
		go();
		expect((await first).statusCode).toBe(200);
		await vi.waitFor(async () =>
			expect((await all(room.memberGrant)).statusCode).toBe(200),
		);
	});

	test("one address takes ten whole rooms at a time, however many names it entered under", async () => {
		const room = await guestIn();
		await upload(room.memberGrant, "a.txt", Buffer.from("a"));
		const others = await Promise.all(
			Array.from({ length: 10 }, (_, i) => joinRoom(room.grant, `G${i}`)),
		);
		let go = () => {};
		const held = new Promise<void>((resolve) => {
			go = resolve;
		});
		const zipItems = h.storage.zipItems.bind(h.storage);
		const slow = vi
			.spyOn(h.storage, "zipItems")
			.mockImplementation(async (list) => {
				await held;
				return zipItems(list);
			});
		const open = others.map((o) => all(o.grant));
		await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(10));
		expect((await all(room.memberGrant)).statusCode).toBe(429);
		go();
		for (const res of await Promise.all(open)) expect(res.statusCode).toBe(200);
		await vi.waitFor(async () =>
			expect((await all(room.memberGrant)).statusCode).toBe(200),
		);
	});

	test("the owner's file in a room is downloadable by the room too", async () => {
		const room = await guestIn();
		const item = await h.uploads.ingest(
			"owner",
			"owner",
			{ by: "owner", deviceId: "dev1", roomId: room.id },
			{
				name: "owner.txt",
				body: pieces(Buffer.from("from owner")),
				maxBytes: 1000,
			},
		);
		const res = await app.inject({
			method: "GET",
			url: `/item/${item.id}/content`,
			headers: headers(room.memberGrant),
		});
		expect(res.body).toBe("from owner");
	});
});

describe("the event stream", () => {
	test("a snapshot first, then what happens: items, presence, a signal for this member only, closed", async () => {
		const room = await guestIn({ directAllowed: true });
		const ben = await joinRoom(room.grant, "Ben");
		const forAnna = stream(room.memberGrant);
		const forBen = stream(ben.grant);
		await forAnna.until(() => forAnna.events.length > 0);
		expect(forAnna.status()).toBe(200);
		expect(forAnna.events[0]).toMatchObject({
			type: "snapshot",
			items: [],
			self: room.member.id,
		});
		await post(ben.grant, "hi anna");
		await forAnna.until(() => forAnna.types().includes("item"));
		expect(forAnna.events.find((e) => e.type === "item")).toMatchObject({
			item: { name: "hi anna", label: "Ben" },
		});
		const relay = await app.inject({
			method: "POST",
			url: "/room/signal",
			headers: headers(room.memberGrant, {
				"content-type": "application/json",
			}),
			payload: { to: ben.member.id, data: '{"sdp":"x"}' },
		});
		expect(relay.json()).toEqual({ ok: true });
		await forBen.until(() => forBen.types().includes("signal"));
		expect(forBen.events.find((e) => e.type === "signal")).toEqual({
			type: "signal",
			from: room.member.id,
			data: '{"sdp":"x"}',
		});
		expect(forAnna.types()).not.toContain("signal");
		await h.rooms.close(room.id);
		await forAnna.until(() => forAnna.isEnded());
		await forBen.until(() => forBen.isEnded());
		expect(forAnna.types().at(-1)).toBe("closed");
		expect(forBen.types().at(-1)).toBe("closed");
		expect(forAnna.isEnded()).toBe(true);
	});

	test("after closing, every call is the neutral answer and a new stream does not open", async () => {
		const room = await guestIn();
		await h.rooms.close(room.id);
		for (const [method, url] of [
			["GET", "/room/view"],
			["GET", "/room/events"],
			["POST", "/room/post"],
			["POST", "/room/presence"],
			["POST", "/room/join"],
			["POST", "/upload/begin"],
		] as const) {
			const res = await app.inject({
				method,
				url,
				headers: headers(room.memberGrant, {
					"content-type": "application/json",
				}),
				...(method === "POST" ? { payload: { text: "x" } } : {}),
			});
			expect([url, res.statusCode, res.json()]).toEqual([
				url,
				404,
				NEUTRAL_BODY,
			]);
		}
	});

	test("a room that runs out ends its streams at the next beat", async () => {
		const room = await guestIn();
		const watch = stream(room.memberGrant);
		await watch.until(() => watch.events.length > 0);
		h.now.value += 8 * DAY;
		await watch.until(() => watch.isEnded());
		expect(watch.types().at(-1)).toBe("closed");
	});

	test("a page that goes away is gone from the room's list, and the others are told", async () => {
		const room = await guestIn();
		const ben = await joinRoom(room.grant, "Ben");
		const forAnna = stream(room.memberGrant);
		const forBen = stream(ben.grant);
		await forAnna.until(() =>
			forAnna.events.some(
				(e) => e.type === "presence" && e.members.length === 2,
			),
		);
		forBen.close();
		await forAnna.until(() =>
			forAnna.events.some(
				(e) => e.type === "presence" && e.members.length === 1,
			),
		);
		expect(h.rooms.presence(room.id).map((m) => m.label)).toEqual(["Anna"]);
		forAnna.close();
	});

	test("the owner's panel is in the same stream: a signal to the owner reaches it", async () => {
		const room = await guestIn({ directAllowed: true });
		const events: RoomEvent[] = [];
		const stop = h.rooms.subscribe(room.id, OWNER_MEMBER, (e) =>
			events.push(e),
		);
		const res = await app.inject({
			method: "POST",
			url: "/room/signal",
			headers: headers(room.memberGrant, {
				"content-type": "application/json",
			}),
			payload: { to: OWNER_MEMBER, data: "offer" },
		});
		expect(res.json()).toEqual({ ok: true });
		expect(events.at(-1)).toEqual({
			type: "signal",
			from: room.member.id,
			data: "offer",
		});
		stop();
	});
});

describe("signalling", () => {
	test("is refused when the room does not allow direct mode, to nobody, to oneself, and over 16 KiB", async () => {
		const closed = await guestIn({ directAllowed: false });
		const ben = await joinRoom(closed.grant, "Ben");
		const send = (grant: string, body: unknown) =>
			app.inject({
				method: "POST",
				url: "/room/signal",
				headers: headers(grant, { "content-type": "application/json" }),
				payload: body as object,
			});
		const off = await send(closed.memberGrant, {
			to: ben.member.id,
			data: "x",
		});
		expect(off.statusCode).toBe(403);

		const open = await guestIn({ directAllowed: true });
		const cleo = await joinRoom(open.grant, "Cleo");
		expect(
			(await send(open.memberGrant, { to: "nobody", data: "x" })).statusCode,
		).toBe(404);
		expect(
			(await send(open.memberGrant, { to: open.member.id, data: "x" }))
				.statusCode,
		).toBe(404);
		// the largest allowed, and one over (the schema answers 400, the service 413 for multi-byte text)
		expect(
			(
				await send(open.memberGrant, {
					to: cleo.member.id,
					data: "a".repeat(16384),
				})
			).statusCode,
		).toBe(200);
		expect(
			(
				await send(open.memberGrant, {
					to: cleo.member.id,
					data: "a".repeat(16385),
				})
			).statusCode,
		).toBe(400);
		expect(
			(
				await send(open.memberGrant, {
					to: cleo.member.id,
					data: "é".repeat(9000),
				})
			).statusCode,
		).toBe(413);
		// bad bodies
		expect(
			(await send(open.memberGrant, { to: cleo.member.id })).statusCode,
		).toBe(400);
		expect(
			(
				await send(open.memberGrant, {
					to: cleo.member.id,
					data: "x",
					extra: 1,
				})
			).statusCode,
		).toBe(400);
	});

	test("a signal to a member of another room is refused, whatever its id", async () => {
		const a = await guestIn({ directAllowed: true }, "Anna");
		const b = await guestIn({ directAllowed: true }, "Ben");
		const res = await app.inject({
			method: "POST",
			url: "/room/signal",
			headers: headers(a.memberGrant, { "content-type": "application/json" }),
			payload: { to: b.member.id, data: "x" },
		});
		expect(res.statusCode).toBe(404);
	});

	test("the sender announces a direct transfer: a name and a size, no file", async () => {
		const room = await guestIn({ directAllowed: true });
		const ben = await joinRoom(room.grant, "Ben");
		const watch = stream(ben.grant);
		await watch.until(() => watch.events.length > 0);
		const res = await app.inject({
			method: "POST",
			url: "/room/direct",
			headers: headers(room.memberGrant, {
				"content-type": "application/json",
			}),
			payload: { to: ben.member.id, name: "movie.mkv", size: 1234 },
		});
		expect(res.json()).toEqual({ ok: true });
		await watch.until(() => watch.types().includes("direct"));
		expect(watch.events.find((e) => e.type === "direct")).toMatchObject({
			direct: { name: "movie.mkv", size: 1234, from: "Anna", to: "Ben" },
		});
		expect(h.rooms.feed(room.id)).toEqual([]);
		watch.close();
	});
});

describe("what a guest who has the link cannot exhaust (review-8)", () => {
	const joinFrom = (grant: string, ip: string) =>
		app.inject({
			method: "POST",
			url: "/room/join",
			headers: {
				[GRANT_HEADER]: grant,
				[IP_HEADER]: ip,
				"content-type": "application/json",
			},
			payload: {},
		});

	test("the 61st join of one address in a room is refused; another address still joins", async () => {
		const room = await makeRoom();
		for (let i = 0; i < 60; i++) {
			const res = await joinFrom(room.grant, "203.0.113.50");
			expect(res.statusCode).toBe(200);
			// the places are freed again (a guest is present for a minute), so only the limit can be what stops the next one
			h.now.value += 10_000;
		}
		const refused = await joinFrom(room.grant, "203.0.113.50");
		expect(refused.statusCode).toBe(429);
		expect(refused.json()).toEqual({
			error: "Too many tries. Wait a few minutes and try again.",
		});
		// an address of the same IPv6 /64 is the same guest
		expect((await joinFrom(room.grant, "203.0.113.51")).statusCode).toBe(200);
		// the count is per room
		const other = await makeRoom({ title: "Other" });
		expect((await joinFrom(other.grant, "203.0.113.50")).statusCode).toBe(200);
		// and it passes with the window
		h.now.value += 16 * 60 * 1000;
		expect((await joinFrom(room.grant, "203.0.113.50")).statusCode).toBe(200);
	});

	test("the 4th open stream of one member is refused, before anything is sent; a closed one frees its place", async () => {
		const room = await guestIn();
		const open = [1, 2, 3].map(() => stream(room.memberGrant));
		for (const s of open) await s.until(() => s.events.length > 0);
		for (const s of open) expect(s.status()).toBe(200);
		const fourth = stream(room.memberGrant);
		await fourth.opened;
		expect(fourth.status()).toBe(429);
		expect(fourth.events).toEqual([]);
		open[0]?.close();
		await open[0]?.until(() => open[0]?.isEnded() ?? true);
		for (
			let i = 0;
			i < 100 && h.rooms.streamRefused(room.id, room.member.id);
			i++
		) {
			await new Promise((r) => setTimeout(r, 10));
		}
		const again = stream(room.memberGrant);
		await again.until(() => again.events.length > 0);
		expect(again.status()).toBe(200);
		for (const s of [...open, again]) s.close();
	});

	test("a stream whose connection is gone is ended by the keepalive even when no close event came, and gives its place back", async () => {
		// a second app whose requests never report `close` to the route (what a missed event would look like)
		await app.close();
		app = createInternalApi({
			db: h.db,
			links: h.links,
			rooms: h.rooms,
			uploads: h.uploads,
			storage: h.storage,
			settings: () => h.settings,
			clock: () => h.now.value,
			key: KEY,
			keepaliveMs: 50,
		});
		app.addHook("onRequest", async (request) => {
			const raw = request.raw;
			const on = raw.on.bind(raw);
			raw.on = ((event: string, listener: (...args: unknown[]) => void) =>
				event === "close" ? raw : on(event, listener)) as typeof raw.on;
		});
		socket = join(dir, "api-no-close.sock");
		await listenDropSocket(app, socket);
		const room = await guestIn();
		const open = [1, 2, 3].map(() => stream(room.memberGrant));
		for (const s of open) await s.until(() => s.events.length > 0);
		expect(h.rooms.streamRefused(room.id, room.member.id)).toBe(true);
		for (const s of open) s.close();
		for (
			let i = 0;
			i < 100 && h.rooms.streamRefused(room.id, room.member.id);
			i++
		) {
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(h.rooms.streamRefused(room.id, room.member.id)).toBe(false);
	});

	test("a snapshot stays small when the feed is full of long texts, and the newest items are in it", async () => {
		const room = await guestIn({ capBytes: 50_000_000 });
		// six texts that are 6 times their size once escaped as JSON, then 40 of 60 KB
		for (let i = 0; i < 6; i++) {
			await h.rooms.post(
				room.id,
				room.member.id,
				`${i}`.padEnd(65_000, "\u0001"),
			);
		}
		for (let i = 0; i < 40; i++) {
			await h.rooms.post(room.id, room.member.id, `${i}:`.padEnd(60_000, "x"));
		}
		const late = stream(room.memberGrant);
		try {
			await late.until(() => late.events.length > 0);
			const snapshot = late.events[0];
			if (snapshot?.type !== "snapshot") throw new Error("no snapshot");
			const bytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
			expect(bytes).toBeLessThan(1.2 * 1024 * 1024);
			expect(snapshot.items.length).toBeGreaterThan(10);
			expect(snapshot.items.length).toBeLessThan(46);
			// the newest are kept, in order
			expect(snapshot.items.at(-1)?.text?.startsWith("39:")).toBe(true);
		} finally {
			late.close();
		}
	});
});
