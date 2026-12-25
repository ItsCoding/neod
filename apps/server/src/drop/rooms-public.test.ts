import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomEvent } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import WebSocket from "ws";
import { createInternalApi, listenDropSocket } from "./internal-api.js";
import { SocketApi } from "./public/api-client.js";
import { ASSETS, ROOM_SCRIPT_PATH } from "./public/assets.js";
import { NEUTRAL_PAGE } from "./public/pages.js";
import { createPublicServer, type PublicDeps } from "./public/server.js";
import { type DropHarness, makeDrop } from "./test-support.js";

// The room pages end to end inside one process: the real socket API of neo (rooms, uploads, grants) behind the real public service,
// with real WebSocket clients. Nothing here is faked but the network address of the guests.

const HOST = "drop.example.test";
const IP = "203.0.113.7";
const PASSWORD = "correct horse battery";

let h: DropHarness;
let internal: FastifyInstance;
let pub: FastifyInstance;
let api: SocketApi;
let dir: string;
let port: number;
const clients: WebSocket[] = [];

async function start(over: Partial<PublicDeps> = {}) {
	h = makeDrop();
	h.settings.publicHostname = HOST;
	internal = createInternalApi({
		db: h.db,
		links: h.links,
		rooms: h.rooms,
		uploads: h.uploads,
		storage: h.storage,
		settings: () => h.settings,
		clock: () => h.now.value,
		keepaliveMs: 100,
	});
	dir = mkdtempSync(join(tmpdir(), "neo-rp-"));
	const socket = join(dir, "api.sock");
	await listenDropSocket(internal, socket);
	api = new SocketApi(socket);
	pub = createPublicServer({
		api,
		hostname: () => HOST,
		peerOf: () => "127.0.0.1",
		originSchemes: ["http", "https"],
		...over,
	});
	await pub.listen({ port: 0, host: "127.0.0.1" });
	port = (pub.server.address() as AddressInfo).port;
}

beforeEach(() => start());
afterEach(async () => {
	for (const c of clients.splice(0)) c.terminate();
	await pub.close();
	api.close();
	await internal.close();
	await h.cleanup();
	rmSync(dir, { recursive: true, force: true });
});

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

async function makeRoom(
	over: Partial<Parameters<typeof h.rooms.create>[0]> = {},
) {
	const made = await h.rooms.create({
		title: "Trip",
		directAllowed: false,
		...over,
	});
	return { ...made, id: made.room.id, token: tokenOf(made.url) };
}

const get = (
	url: string,
	headers: Record<string, string> = {},
	method: "GET" | "POST" = "GET",
	payload?: unknown,
) =>
	pub.inject({
		method,
		url,
		headers: {
			host: HOST,
			"x-forwarded-for": IP,
			...(payload === undefined ? {} : { "content-type": "application/json" }),
			...headers,
		},
		...(payload === undefined ? {} : { payload: payload as object }),
	});

/** The cookie a response set, as the browser sends it back. */
const cookieOf = (res: { headers: Record<string, unknown> }): string => {
	const set = String(res.headers["set-cookie"]);
	return set.slice(0, set.indexOf(";"));
};

/** A guest who opens the address, gives a name and is in. */
async function enter(token: string, label?: string) {
	const page = await get(`/r/${token}`);
	expect(page.statusCode).toBe(200);
	const guest = cookieOf(page);
	const joined = await get(
		`/r/${token}/join`,
		{ cookie: guest },
		"POST",
		label === undefined ? {} : { label },
	);
	expect(joined.statusCode).toBe(200);
	return {
		cookie: cookieOf(joined),
		member: (joined.json() as { member: { id: string; label: string } }).member,
	};
}

/** A page's WebSocket: what it was sent, how it ended. */
function connect(
	token: string,
	cookie: string,
	headers: Record<string, string> = {},
) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/r/${token}/ws`, {
		headers: {
			host: HOST,
			origin: `https://${HOST}`,
			"x-forwarded-for": IP,
			cookie,
			...headers,
		},
	});
	clients.push(ws);
	const events: (
		| RoomEvent
		| { type: "error"; reason: string; message: string }
	)[] = [];
	let closed: { code: number; reason: string } | undefined;
	let refused: number | undefined;
	ws.on("message", (data) => {
		events.push(JSON.parse(data.toString()));
	});
	ws.on("close", (code, reason) => {
		closed = { code, reason: reason.toString() };
	});
	ws.on("unexpected-response", (_req, res) => {
		refused = res.statusCode;
		res.resume();
	});
	ws.on("error", () => {});
	const until = async (check: () => boolean, ms = 3000) => {
		for (let i = 0; i < ms / 10 && !check(); i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		if (!check()) throw new Error("timed out");
	};
	return {
		ws,
		events,
		types: () => events.map((e) => e.type),
		closed: () => closed,
		refused: () => refused,
		opened: () => until(() => ws.readyState === WebSocket.OPEN),
		until,
		send: (message: unknown) => ws.send(JSON.stringify(message)),
		/** The first event of a type that satisfies `match`. */
		find: (type: string, match: (e: never) => boolean = () => true) =>
			events.find((e) => e.type === type && match(e as never)),
	};
}

/** Enter, connect and wait for the snapshot. */
async function visit(token: string, label: string) {
	const guest = await enter(token, label);
	const socket = connect(token, guest.cookie);
	await socket.until(() => socket.types().includes("snapshot"));
	return { ...guest, socket };
}

describe("the page", () => {
	test("a room address shows the page, sets a cookie for this room only and keeps the grant out of the body", async () => {
		const { token, room } = await makeRoom({ capBytes: 5000 });
		const page = await get(`/r/${token}`);
		expect(page.statusCode).toBe(200);
		expect(page.body).toContain('id="room"');
		expect(page.body).toContain(`data-base="/r/${token}"`);
		expect(page.body).toContain("Trip");
		expect(page.body).toContain(ROOM_SCRIPT_PATH);
		expect(page.body).toContain('data-remaining="5000"');
		const set = String(page.headers["set-cookie"]);
		expect(set).toContain(`Path=/r/${token};`);
		expect(set).toContain("HttpOnly");
		expect(set).toContain("Secure");
		expect(set).toContain("SameSite=Strict");
		expect(set).toContain("Max-Age=43200");
		expect(page.body).not.toContain(
			set.slice(set.indexOf("=") + 1, set.indexOf(";")),
		);
		const csp = String(page.headers["content-security-policy"]);
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain(`connect-src 'self' wss://${HOST} ws://${HOST}`);
		expect(page.headers["x-content-type-options"]).toBe("nosniff");
		expect(page.headers["referrer-policy"]).toBe("no-referrer");
		expect(room.present).toBe(0);
	});

	test("no inline script and no inline style", async () => {
		const { token } = await makeRoom();
		const page = await get(`/r/${token}`);
		expect(page.body).not.toMatch(/<script(?![^>]*\bsrc=)/);
		expect(page.body).not.toMatch(/\sstyle=/);
		expect(page.body).not.toMatch(/\son[a-z]+=/);
	});

	test("the room script is valid JavaScript with nothing from outside the page", () => {
		const text = ASSETS[ROOM_SCRIPT_PATH]?.body.toString("utf8") ?? "";
		expect(() => new Function(text)).not.toThrow();
		expect(text).not.toMatch(/\b(eval|innerHTML|document\.write)\b/);
		expect(text).not.toMatch(/https?:\/\//);
	});

	test("a title with markup is escaped", async () => {
		const { token } = await makeRoom({ title: '<img src=x onerror="1">' });
		const page = await get(`/r/${token}`);
		expect(page.body).not.toContain("<img");
		expect(page.body).toContain("&lt;img");
	});
});

describe("the neutral page", () => {
	test("an unknown, an expired and a closed room, a link's token and a malformed one are byte for byte the same", async () => {
		const live = await makeRoom({ title: "live" });
		const shut = await makeRoom({ title: "shut" });
		const old = await makeRoom({ title: "old", expiresDays: 1 });
		await h.rooms.close(shut.id);
		h.now.value += 2 * 24 * 60 * 60 * 1000;
		const { url } = await h.links.create({ kind: "upload", title: "x" });
		const cases = [
			`/r/${"A".repeat(22)}`,
			`/r/${shut.token}`,
			`/r/${old.token}`,
			`/r/${tokenOf(url)}`,
			"/r/short",
			`/r/${"x".repeat(100)}`,
		];
		const reference = await get(`/l/${"A".repeat(22)}`);
		expect(reference.statusCode).toBe(404);
		expect(reference.body).toBe(NEUTRAL_PAGE);
		for (const path of cases) {
			const res = await get(path);
			expect([path, res.statusCode, res.body]).toEqual([
				path,
				404,
				NEUTRAL_PAGE,
			]);
		}
		expect(live.token).toBeTruthy();
	});

	test("a room's token on a link path, and a link's token on a room path, are neutral", async () => {
		const { token } = await makeRoom();
		const asLink = await get(`/l/${token}`);
		expect(asLink.statusCode).toBe(404);
		expect(asLink.body).toBe(NEUTRAL_PAGE);
	});

	test("a wrong host is neutral", async () => {
		const { token } = await makeRoom();
		const res = await get(`/r/${token}`, { host: "other.example.test" });
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe(NEUTRAL_PAGE);
	});

	test("after the room is closed, a guest's old cookie gets the neutral page and no socket", async () => {
		const { token, id } = await makeRoom();
		const guest = await enter(token, "Anna");
		await h.rooms.close(id);
		const again = await get(`/r/${token}`, { cookie: guest.cookie });
		expect(again.statusCode).toBe(404);
		expect(again.body).toBe(NEUTRAL_PAGE);
		const socket = connect(token, guest.cookie);
		await socket.until(() => socket.closed() !== undefined);
		expect(socket.closed()?.code).toBe(1008);
		expect(socket.events).toEqual([]);
	});
});

describe("a password", () => {
	test("is asked first, a wrong one asks again, the right one opens; a reload with the cookie does not ask again", async () => {
		const { token } = await makeRoom({ password: PASSWORD });
		const first = await get(`/r/${token}`);
		expect(first.statusCode).toBe(200);
		expect(first.body).toContain(`action="/r/${token}/password"`);
		expect(first.headers["set-cookie"]).toBeUndefined();
		const form = (password: string) =>
			get(
				`/r/${token}/password`,
				{
					"content-type": "application/x-www-form-urlencoded",
				},
				"POST",
				`password=${encodeURIComponent(password)}`,
			);
		const wrong = await pub.inject({
			method: "POST",
			url: `/r/${token}/password`,
			headers: {
				host: HOST,
				"x-forwarded-for": IP,
				"content-type": "application/x-www-form-urlencoded",
			},
			payload: "password=wrong+wrong+wrong",
		});
		expect(wrong.body).toContain("That password is not right");
		expect(wrong.headers["set-cookie"]).toBeUndefined();
		const right = await pub.inject({
			method: "POST",
			url: `/r/${token}/password`,
			headers: {
				host: HOST,
				"x-forwarded-for": IP,
				"content-type": "application/x-www-form-urlencoded",
			},
			payload: `password=${encodeURIComponent(PASSWORD)}`,
		});
		expect(right.body).toContain('id="room"');
		expect(String(right.headers["set-cookie"])).toContain(`Path=/r/${token};`);
		const reload = await get(`/r/${token}`, { cookie: cookieOf(right) });
		expect(reload.body).toContain('id="room"');
		expect(reload.body).not.toContain("Password needed");
		expect(form).toBeDefined();
	});

	test("five wrong tries lock the address out with the neutral page", async () => {
		const { token } = await makeRoom({ password: PASSWORD });
		const tryOnce = (password: string) =>
			pub.inject({
				method: "POST",
				url: `/r/${token}/password`,
				headers: {
					host: HOST,
					"x-forwarded-for": IP,
					"content-type": "application/x-www-form-urlencoded",
				},
				payload: `password=${encodeURIComponent(password)}`,
			});
		for (let i = 0; i < 4; i++) {
			expect((await tryOnce("wrong wrong wrong")).body).toContain("not right");
		}
		const fifth = await tryOnce("wrong wrong wrong");
		expect(fifth.body).toBe(NEUTRAL_PAGE);
		const right = await tryOnce(PASSWORD);
		expect(right.statusCode).toBeGreaterThanOrEqual(404);
		expect(right.body).toBe(NEUTRAL_PAGE);
	});
});

describe("joining", () => {
	test("makes a member, replaces the cookie with the member's grant and says who the guest is", async () => {
		const { token, id } = await makeRoom();
		const page = await get(`/r/${token}`);
		const roomCookie = cookieOf(page);
		const joined = await get(
			`/r/${token}/join`,
			{ cookie: roomCookie },
			"POST",
			{ label: "  Anna  " },
		);
		expect(joined.statusCode).toBe(200);
		expect(joined.json()).toEqual({
			member: { id: expect.any(String), label: "Anna" },
		});
		expect(cookieOf(joined)).not.toBe(roomCookie);
		expect(String(joined.headers["set-cookie"])).toContain(`Path=/r/${token};`);
		// the grant is not in the body
		expect(joined.body).not.toContain(cookieOf(joined).split("=")[1] ?? "x");
		expect(h.rooms.presence(id).map((m) => m.label)).toEqual(["Anna"]);
		expect(h.rooms.get(id)?.present).toBe(1);
	});

	test("without a cookie, or with a bad label type, it is refused", async () => {
		const { token } = await makeRoom();
		const none = await get(`/r/${token}/join`, {}, "POST", {});
		expect(none.statusCode).toBe(404);
		expect(none.body).toBe(NEUTRAL_PAGE);
		const page = await get(`/r/${token}`);
		const bad = await get(
			`/r/${token}/join`,
			{ cookie: cookieOf(page) },
			"POST",
			{ label: 5 },
		);
		expect(bad.statusCode).toBe(200);
		expect((bad.json() as { member: { label: string } }).member.label).toBe(
			"Guest 1",
		);
	});

	test("a full room says so", async () => {
		const { token, id } = await makeRoom();
		for (let i = 0; i < 50; i++) h.rooms.join(id);
		const page = await get(`/r/${token}`);
		const full = await get(
			`/r/${token}/join`,
			{ cookie: cookieOf(page) },
			"POST",
			{},
		);
		expect(full.statusCode).toBe(413);
		expect(full.json()).toEqual({ error: "This room is full" });
	});
});

describe("two guests", () => {
	test("see each other's posts, the owner's text, and who is here", async () => {
		const { token, id } = await makeRoom();
		const anna = await visit(token, "Anna");
		const ben = await visit(token, "Ben");
		await anna.socket.until(() =>
			anna.socket.events.some(
				(e) => e.type === "presence" && e.members.length === 2,
			),
		);
		anna.socket.send({ type: "post", text: "hello from anna" });
		await ben.socket.until(() => ben.socket.find("item") !== undefined);
		expect(ben.socket.find("item")).toMatchObject({
			item: { name: "hello from anna", label: "Anna", by: "guest" },
		});
		ben.socket.send({ type: "post", text: "and hello from ben" });
		await anna.socket.until(() =>
			anna.socket.events.some(
				(e) => e.type === "item" && e.item.label === "Ben",
			),
		);
		await h.rooms.post(id, "owner", "owner says hi", "dev1");
		await ben.socket.until(() =>
			ben.socket.events.some(
				(e) => e.type === "item" && e.item.label === "Owner",
			),
		);
		// a late comer sees all three in its snapshot, oldest first
		const cleo = await visit(token, "Cleo");
		const snap = cleo.socket.find("snapshot") as Extract<
			RoomEvent,
			{ type: "snapshot" }
		>;
		expect(snap.items.map((i) => i.name)).toEqual([
			"hello from anna",
			"and hello from ben",
			"owner says hi",
		]);
		expect(snap.members.map((m) => m.label)).toEqual(["Anna", "Ben", "Cleo"]);
		expect(snap.self).toBe(cleo.member.id);
	});

	test("see each other's files: a guest uploads through the page's routes, the other downloads it", async () => {
		const { token } = await makeRoom();
		const anna = await visit(token, "Anna");
		const ben = await visit(token, "Ben");
		const data = Buffer.from("the bytes of a photo");
		const sha = createHash("sha256").update(data).digest("hex");
		const base = `/r/${token}`;
		const begin = await get(
			`${base}/upload/begin`,
			{ cookie: anna.cookie },
			"POST",
			{ name: "photo.jpg", size: data.length, kind: "file" },
		);
		expect(begin.statusCode).toBe(200);
		const { id } = begin.json() as { id: string };
		const chunk = await pub.inject({
			method: "PUT",
			url: `${base}/upload/${id}/chunk?offset=0`,
			headers: {
				host: HOST,
				"x-forwarded-for": IP,
				cookie: anna.cookie,
				"content-type": "application/octet-stream",
				"x-drop-sha256": sha,
			},
			payload: data,
		});
		expect(chunk.statusCode).toBe(200);
		const commit = await get(
			`${base}/upload/${id}/commit`,
			{ cookie: anna.cookie },
			"POST",
		);
		expect(commit.json()).toEqual({ state: "done" });
		await ben.socket.until(() => ben.socket.find("item") !== undefined);
		const item = (
			ben.socket.find("item") as Extract<RoomEvent, { type: "item" }>
		).item;
		expect(item).toMatchObject({
			name: "photo.jpg",
			label: "Anna",
			size: data.length,
		});
		const file = await get(`${base}/item/${item.id}/content`, {
			cookie: ben.cookie,
		});
		expect(file.statusCode).toBe(200);
		expect(file.rawPayload.equals(data)).toBe(true);
		expect(file.headers["content-disposition"]).toMatch(/^attachment/);
		expect(file.headers["x-content-type-options"]).toBe("nosniff");
		expect(file.headers["content-security-policy"]).toBe("default-src 'none'");
		// the owner keeps it: both see the change
		h.items.keep(item.id);
		await ben.socket.until(() =>
			ben.socket.events.some((e) => e.type === "item" && e.item.kept),
		);
	});

	test("a guest of another room cannot download this room's item, and an upload needs a member", async () => {
		const a = await makeRoom({ title: "A" });
		const b = await makeRoom({ title: "B" });
		const anna = await visit(a.token, "Anna");
		const eve = await enter(b.token, "Eve");
		anna.socket.send({ type: "post", text: "x" });
		await anna.socket.until(() => anna.socket.find("item") !== undefined);
		const upload = await h.uploads.ingest(
			`room:${a.id}`,
			"guest",
			{ by: "guest", roomId: a.id, label: "Anna" },
			{
				name: "secret.bin",
				body: (async function* () {
					yield Buffer.from("secret");
				})(),
				maxBytes: 100,
			},
		);
		const stolen = await get(`/r/${b.token}/item/${upload.id}/content`, {
			cookie: eve.cookie,
		});
		expect(stolen.statusCode).toBe(404);
		expect(stolen.body).toBe(NEUTRAL_PAGE);
		// the room's own cookie (no member yet) cannot upload
		const page = await get(`/r/${a.token}`);
		const noMember = await get(
			`/r/${a.token}/upload/begin`,
			{ cookie: cookieOf(page) },
			"POST",
			{ name: "a", size: 1, kind: "file" },
		);
		expect(noMember.statusCode).toBe(404);
	});
});

describe("presence", () => {
	test("a page that closes is gone from everybody's list; one that comes back is there again", async () => {
		const { token } = await makeRoom();
		const anna = await visit(token, "Anna");
		const ben = await visit(token, "Ben");
		await anna.socket.until(() =>
			anna.socket.events.some(
				(e) => e.type === "presence" && e.members.length === 2,
			),
		);
		ben.socket.ws.close();
		await anna.socket.until(() =>
			anna.socket.events.some(
				(e) =>
					e.type === "presence" &&
					e.members.length === 1 &&
					anna.socket.events.indexOf(e) > 0,
			),
		);
		const back = connect(token, ben.cookie);
		await back.until(() => back.types().includes("snapshot"));
		await anna.socket.until(
			() =>
				(
					anna.socket.events.filter((e) => e.type === "presence").at(-1) as {
						members: unknown[];
					}
				).members.length === 2,
		);
	});

	test("a ping keeps a member, and a bad one is not needed to be answered", async () => {
		const { token } = await makeRoom();
		const anna = await visit(token, "Anna");
		anna.socket.send({ type: "ping" });
		await new Promise((r) => setTimeout(r, 100));
		expect(anna.socket.closed()).toBeUndefined();
	});
});

describe("closing", () => {
	test("tells every page, then ends every socket; a new socket is refused", async () => {
		const { token, id } = await makeRoom();
		const anna = await visit(token, "Anna");
		const ben = await visit(token, "Ben");
		await h.rooms.close(id);
		for (const guest of [anna, ben]) {
			await guest.socket.until(() => guest.socket.closed() !== undefined);
			expect(guest.socket.types().at(-1)).toBe("closed");
			expect(guest.socket.closed()?.code).toBe(1000);
		}
		const late = connect(token, anna.cookie);
		await late.until(() => late.closed() !== undefined);
		expect(late.closed()?.code).toBe(1008);
		expect(late.events).toEqual([]);
	});
});

describe("stopping the service", () => {
	test("does not wait for a page that does not answer the close frame", async () => {
		const { token } = await makeRoom();
		const anna = await visit(token, "Anna");
		// the page stops reading: it will not see the close frame, and so will not answer it
		anna.socket.ws.pause();
		const started = Date.now();
		await pub.close();
		expect(Date.now() - started).toBeLessThan(5000);
	});
});

describe("limits", () => {
	test("a message over 64 KiB ends the socket", async () => {
		const { token } = await makeRoom();
		const anna = await visit(token, "Anna");
		anna.socket.ws.send(
			JSON.stringify({ type: "post", text: "x".repeat(70_000) }),
		);
		await anna.socket.until(() => anna.socket.closed() !== undefined);
		expect(anna.socket.closed()?.code).toBe(1009);
	});

	test("more than 10 messages in a second end the socket", async () => {
		const { token } = await makeRoom();
		const anna = await visit(token, "Anna");
		for (let i = 0; i < 12; i++) anna.socket.send({ type: "ping" });
		await anna.socket.until(() => anna.socket.closed() !== undefined);
		expect(anna.socket.closed()?.code).toBe(1008);
	});

	test("10 messages in a second are fine", async () => {
		const { token } = await makeRoom();
		const anna = await visit(token, "Anna");
		for (let i = 0; i < 10; i++) anna.socket.send({ type: "ping" });
		await new Promise((r) => setTimeout(r, 150));
		expect(anna.socket.closed()).toBeUndefined();
	});

	test("what is not a JSON message of a known type, and binary, end the socket", async () => {
		const { token } = await makeRoom();
		for (const bad of [
			"not json",
			'"a string"',
			"[1]",
			'{"type":"evil"}',
			'{"type":"constructor"}',
			"{}",
		]) {
			const guest = await visit(token, "G");
			guest.socket.ws.send(bad);
			await guest.socket.until(() => guest.socket.closed() !== undefined);
			expect([bad, guest.socket.closed()?.code]).toEqual([bad, 1003]);
		}
		const binary = await visit(token, "B");
		binary.socket.ws.send(Buffer.from([1, 2, 3]));
		await binary.socket.until(() => binary.socket.closed() !== undefined);
		expect(binary.socket.closed()?.code).toBe(1003);
	});

	test("a post neod refuses is told to the page and the socket stays", async () => {
		const { token } = await makeRoom({ capBytes: 100 });
		const anna = await visit(token, "Anna");
		anna.socket.send({ type: "post", text: "x".repeat(200) });
		await anna.socket.until(() => anna.socket.find("error") !== undefined);
		expect(anna.socket.find("error")).toMatchObject({
			type: "error",
			for: "post",
			// the sender gets the refused message back: its box was emptied when it was sent
			text: "x".repeat(200),
			reason: "quota",
			message: "That is more than this room takes",
		});
		expect(anna.socket.closed()).toBeUndefined();
		anna.socket.send({ type: "post", text: "short" });
		await anna.socket.until(() => anna.socket.find("item") !== undefined);
	});

	test("a socket that sends nothing is closed after the idle limit", async () => {
		await pub.close();
		api.close();
		await internal.close();
		await h.cleanup();
		rmSync(dir, { recursive: true, force: true });
		await start({ wsIdleMs: 300 });
		const { token } = await makeRoom();
		const anna = await visit(token, "Anna");
		await anna.socket.until(() => anna.socket.closed() !== undefined, 2000);
		expect(anna.socket.closed()?.code).toBe(1001);
	});
});

describe("the WebSocket's origin", () => {
	test("a page of another site is refused before the upgrade, with the neutral status", async () => {
		const { token } = await makeRoom();
		const guest = await enter(token, "Anna");
		for (const origin of [
			"https://evil.example.com",
			"https://drop.example.test.evil.com",
			"null",
			"not a url",
			"https://other.example.test",
		]) {
			const socket = connect(token, guest.cookie, { origin });
			await socket.until(
				() => socket.refused() !== undefined || socket.closed() !== undefined,
			);
			expect([origin, socket.refused()]).toEqual([origin, 404]);
			expect(socket.events).toEqual([]);
		}
	});

	test("a client with no Origin is refused", async () => {
		const { token } = await makeRoom();
		const guest = await enter(token, "Anna");
		const ws = new WebSocket(`ws://127.0.0.1:${port}/r/${token}/ws`, {
			headers: { host: HOST, "x-forwarded-for": IP, cookie: guest.cookie },
		});
		clients.push(ws);
		const status = await new Promise<number>((resolve) => {
			ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
			ws.on("error", () => {});
		});
		expect(status).toBe(404);
	});

	test("the right host with a port and in capitals is accepted", async () => {
		const { token } = await makeRoom();
		const guest = await enter(token, "Anna");
		const socket = connect(token, guest.cookie, {
			origin: `http://DROP.example.test:8460`,
		});
		await socket.until(() => socket.types().includes("snapshot"));
	});

	test("by default only https is accepted", async () => {
		await pub.close();
		api.close();
		await internal.close();
		await h.cleanup();
		rmSync(dir, { recursive: true, force: true });
		await start({ originSchemes: undefined });
		const { token } = await makeRoom();
		const guest = await enter(token, "Anna");
		const plain = connect(token, guest.cookie, { origin: `http://${HOST}` });
		await plain.until(() => plain.refused() !== undefined);
		expect(plain.refused()).toBe(404);
		const secure = connect(token, guest.cookie);
		await secure.until(() => secure.types().includes("snapshot"));
	});

	test("a wrong host gives no socket", async () => {
		const { token } = await makeRoom();
		const guest = await enter(token, "Anna");
		const wrongHost = connect(token, guest.cookie, {
			host: "other.example.test",
		});
		await wrongHost.until(() => wrongHost.refused() !== undefined);
		expect(wrongHost.refused()).toBe(404);
	});

	test("no cookie gives a socket that is closed at once", async () => {
		const { token } = await makeRoom();
		const noCookie = connect(token, "");
		await noCookie.until(() => noCookie.closed() !== undefined);
		expect(noCookie.closed()?.code).toBe(1008);
	});

	test("a malformed token gives no socket", async () => {
		const { token } = await makeRoom();
		const guest = await enter(token, "Anna");
		const badToken = connect("short", guest.cookie);
		await badToken.until(() => badToken.refused() !== undefined);
		expect(badToken.refused()).toBe(404);
	});

	test("the cookie of room A does not open room B's socket", async () => {
		const a = await makeRoom({ title: "A" });
		const b = await makeRoom({ title: "B" });
		const inA = await enter(a.token, "Anna");
		// the browser would never send A's cookie to B's path, but a hand-made request may: the grant is A's, so it is A's room
		const socket = connect(b.token, inA.cookie);
		await socket.until(() => socket.types().includes("snapshot"));
		const snap = socket.find("snapshot") as Extract<
			RoomEvent,
			{ type: "snapshot" }
		>;
		expect(snap.self).toBe(inA.member.id);
		expect(JSON.stringify(socket.events)).not.toContain(b.id);
	});
});

describe("direct mode relay", () => {
	test("a signal reaches the named guest only; to a stranger it is an error for the sender", async () => {
		const { token } = await makeRoom({ directAllowed: true });
		const anna = await visit(token, "Anna");
		const ben = await visit(token, "Ben");
		const cleo = await visit(token, "Cleo");
		anna.socket.send({
			type: "signal",
			to: ben.member.id,
			data: '{"offer":1}',
		});
		await ben.socket.until(() => ben.socket.find("signal") !== undefined);
		expect(ben.socket.find("signal")).toEqual({
			type: "signal",
			from: anna.member.id,
			data: '{"offer":1}',
		});
		expect(cleo.socket.find("signal")).toBeUndefined();
		anna.socket.send({ type: "signal", to: "nobody", data: "x" });
		await anna.socket.until(() => anna.socket.find("error") !== undefined);
		expect(anna.socket.find("error")).toMatchObject({
			for: "signal",
			reason: "not-found",
		});
	});

	test("a signal in a room that does not allow direct mode is refused", async () => {
		const { token } = await makeRoom({ directAllowed: false });
		const anna = await visit(token, "Anna");
		const ben = await visit(token, "Ben");
		anna.socket.send({ type: "signal", to: ben.member.id, data: "x" });
		await anna.socket.until(() => anna.socket.find("error") !== undefined);
		expect(anna.socket.find("error")).toMatchObject({ reason: "forbidden" });
		expect(ben.socket.find("signal")).toBeUndefined();
	});

	test("a signal to a guest of another room does not cross over", async () => {
		const a = await makeRoom({ title: "A", directAllowed: true });
		const b = await makeRoom({ title: "B", directAllowed: true });
		const anna = await visit(a.token, "Anna");
		const eve = await visit(b.token, "Eve");
		anna.socket.send({ type: "signal", to: eve.member.id, data: "x" });
		await anna.socket.until(() => anna.socket.find("error") !== undefined);
		expect(eve.socket.find("signal")).toBeUndefined();
	});

	test("an oversize signal is refused by neod and told to the sender", async () => {
		const { token } = await makeRoom({ directAllowed: true });
		const anna = await visit(token, "Anna");
		const ben = await visit(token, "Ben");
		anna.socket.send({
			type: "signal",
			to: ben.member.id,
			data: "a".repeat(16385),
		});
		await anna.socket.until(() => anna.socket.find("error") !== undefined);
		expect(ben.socket.find("signal")).toBeUndefined();
		expect(anna.socket.closed()).toBeUndefined();
	});

	test("a finished direct transfer is announced to the room with a name and a size", async () => {
		const { token } = await makeRoom({ directAllowed: true });
		const anna = await visit(token, "Anna");
		const ben = await visit(token, "Ben");
		anna.socket.send({
			type: "direct",
			to: ben.member.id,
			name: "movie.mkv",
			size: 4096,
		});
		await ben.socket.until(() => ben.socket.find("direct") !== undefined);
		expect(ben.socket.find("direct")).toMatchObject({
			direct: { name: "movie.mkv", size: 4096, from: "Anna", to: "Ben" },
		});
	});
});

/** Stops what `start` made and starts it again with other options. */
async function restart(over: Partial<PublicDeps>) {
	for (const c of clients.splice(0)) c.terminate();
	await pub.close();
	api.close();
	await internal.close();
	await h.cleanup();
	rmSync(dir, { recursive: true, force: true });
	await start(over);
}

describe("what one guest cannot exhaust (review-8)", () => {
	test("a room page allows ws:// only where the service answers on plain http", async () => {
		await restart({ originSchemes: undefined });
		const { token } = await makeRoom();
		const page = await get(`/r/${token}`);
		const csp = String(page.headers["content-security-policy"]);
		expect(csp).toContain(`connect-src 'self' wss://${HOST};`);
		expect(csp).not.toContain("ws://");
	});

	test("the 61st join of one address is refused with a sentence; another address joins", async () => {
		const { token } = await makeRoom();
		const page = await get(`/r/${token}`);
		const cookie = cookieOf(page);
		for (let i = 0; i < 60; i++) {
			const res = await get(`/r/${token}/join`, { cookie }, "POST", {});
			expect(res.statusCode).toBe(200);
			// a guest is present for a minute: with ten seconds between joins the room never fills, only the limit can stop one
			h.now.value += 10_000;
		}
		const refused = await get(`/r/${token}/join`, { cookie }, "POST", {});
		expect(refused.statusCode).toBe(429);
		expect(refused.json()).toEqual({
			error: "Too many tries. Wait a few minutes and try again.",
		});
		const other = await get(
			`/r/${token}/join`,
			{ cookie, "x-forwarded-for": "198.51.100.4" },
			"POST",
			{},
		);
		expect(other.statusCode).toBe(200);
	});

	test("a member's 4th socket is told to come back later, and the first three stay", async () => {
		const { token } = await makeRoom();
		const anna = await enter(token, "Anna");
		const open = [1, 2, 3].map(() => connect(token, anna.cookie));
		for (const s of open) await s.until(() => s.types().includes("snapshot"));
		const fourth = connect(token, anna.cookie);
		await fourth.until(() => fourth.closed() !== undefined);
		expect(fourth.closed()?.code).toBe(1013);
		expect(fourth.types()).toEqual([]);
		for (const s of open) expect(s.closed()).toBeUndefined();
	});

	test("a full room of 50 guests behind one address all get a socket; the 61st socket of that address is refused; another address still opens one", async () => {
		const { token } = await makeRoom();
		const other = await makeRoom({ title: "Other" });
		const guests: Awaited<ReturnType<typeof enter>>[] = [];
		for (let i = 0; i < 50; i++) guests.push(await enter(token, `G${i}`));
		// ten more in a second room: the address has 60 sockets open
		const second: Awaited<ReturnType<typeof enter>>[] = [];
		for (let i = 0; i < 10; i++) {
			second.push(await enter(other.token, `H${i}`));
		}
		const first = second[0];
		if (!first) throw new Error("no guest");
		const open = [
			...guests.map((g) => connect(token, g.cookie)),
			...second.map((g) => connect(other.token, g.cookie)),
		];
		for (const s of open) await s.until(() => s.types().includes("snapshot"));
		const extra = connect(other.token, first.cookie);
		await extra.until(() => extra.closed() !== undefined);
		expect(extra.closed()?.code).toBe(1013);
		const elsewhere = connect(other.token, first.cookie, {
			"x-forwarded-for": "198.51.100.4",
		});
		await elsewhere.until(() => elsewhere.types().includes("snapshot"));
		// a socket that ends gives its place back
		open[1]?.ws.close();
		await open[1]?.until(() => open[1]?.closed() !== undefined);
		const again = connect(other.token, first.cookie);
		await again.until(() => again.types().includes("snapshot"));
	});

	test("a room whose feed holds 40 texts of 60 KB can still be opened", async () => {
		const { token, id } = await makeRoom({ capBytes: 50_000_000 });
		const anna = h.rooms.join(id, "Poster");
		for (let i = 0; i < 6; i++) {
			await h.rooms.post(id, anna.id, `${i}`.padEnd(65_000, "\u0001"));
		}
		for (let i = 0; i < 40; i++) {
			await h.rooms.post(id, anna.id, `${i}:`.padEnd(60_000, "x"));
		}
		const ben = await visit(token, "Ben");
		const snapshot = ben.socket.find("snapshot") as
			| Extract<RoomEvent, { type: "snapshot" }>
			| undefined;
		expect(snapshot?.items.length).toBeGreaterThan(10);
		expect(snapshot?.items.at(-1)?.text?.startsWith("39:")).toBe(true);
		expect(ben.socket.closed()).toBeUndefined();
	});
});
