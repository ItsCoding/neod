import { type RoomEvent, RoomMember } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createInternalApi } from "./internal-api.js";
import { GRANT_HEADER, IP_HEADER, ResolveReply } from "./internal-protocol.js";
import { type DropHarness, makeDrop, pieces } from "./test-support.js";

// Changing an open link or room. The address stays; a changed password ends what the old one had opened.

let h: DropHarness;
let app: FastifyInstance;
beforeEach(() => {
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
		key: Buffer.alloc(32, 7),
	});
});
afterEach(async () => {
	await app.close();
	await h.cleanup();
});

const DAY = 24 * 60 * 60 * 1000;
const FIRST = "correct horse battery";
const SECOND = "another long password";
const IP = "203.0.113.9";
const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

async function downloadLink(password?: string) {
	const item = await h.uploads.ingest(
		"owner",
		"owner",
		{ by: "owner", deviceId: "dev1" },
		{ name: "a.txt", body: pieces(Buffer.from("aaa")), maxBytes: 1024 },
	);
	const made = await h.links.create({
		kind: "download",
		itemId: item.id,
		...(password ? { password } : {}),
	});
	return { item, ...made };
}

async function resolve(url: string, password?: string, kind?: "room") {
	const res = await app.inject({
		method: "POST",
		url: "/resolve",
		headers: { [IP_HEADER]: IP, "content-type": "application/json" },
		payload: {
			token: tokenOf(url),
			...(kind ? { kind } : {}),
			...(password ? { password } : {}),
		},
	});
	if (res.statusCode !== 200) return { state: "gone" as const };
	return ResolveReply.parse(res.json());
}

async function grantFor(url: string, password?: string, kind?: "room") {
	const reply = await resolve(url, password, kind);
	if (reply.state !== "ok") throw new Error(`no grant: ${reply.state}`);
	return reply.grant;
}

const withGrant = (grant: string) => ({
	[GRANT_HEADER]: grant,
	[IP_HEADER]: IP,
	"content-type": "application/json",
});

describe("a link", () => {
	const content = (itemId: string, grant: string) =>
		app.inject({
			method: "GET",
			url: `/item/${itemId}/content`,
			headers: { [GRANT_HEADER]: grant, [IP_HEADER]: IP },
		});

	test("keeps its address and takes a new name, end date and limit", async () => {
		const made = await h.links.create({ kind: "upload", title: "Trip" });
		h.now.value += DAY;
		const changed = await h.links.update({
			id: made.link.id,
			title: "Trip 2027",
			expiresDays: 30,
			capBytes: 5000,
		});
		expect(changed).toMatchObject({
			title: "Trip 2027",
			expiresAt: h.now.value + 30 * DAY,
			capBytes: 5000,
			hasPassword: false,
		});
		expect(h.links.address(made.link.id)).toEqual({ url: made.url });
	});

	test("leaves what was not named as it was", async () => {
		const made = await downloadLink(FIRST);
		const changed = await h.links.update({ id: made.link.id });
		expect(changed).toEqual(made.link);
	});

	test("refuses values outside the limits, a size limit on a download, and an ended link", async () => {
		const made = await downloadLink();
		const id = made.link.id;
		await expect(h.links.update({ id, expiresDays: 31 })).rejects.toThrow(
			/1 to 30/,
		);
		await expect(h.links.update({ id, password: "short" })).rejects.toThrow(
			/12 to 512/,
		);
		await expect(h.links.update({ id, capBytes: 10 })).rejects.toThrow(
			/upload-only/,
		);
		await h.links.revoke(id);
		await expect(h.links.update({ id, title: "x" })).rejects.toThrow(
			/No such link/,
		);
	});

	test("with a new password, what the old one opened is closed and the new one opens", async () => {
		const made = await downloadLink(FIRST);
		const grant = await grantFor(made.url, FIRST);
		expect((await content(made.item.id, grant)).statusCode).toBe(200);
		await h.links.update({ id: made.link.id, password: SECOND });
		expect((await content(made.item.id, grant)).statusCode).toBe(404);
		expect((await resolve(made.url, FIRST)).state).toBe("password");
		const next = await grantFor(made.url, SECOND);
		expect((await content(made.item.id, next)).statusCode).toBe(200);
	});

	test("a new password frees the room that unfinished uploads had taken", async () => {
		const made = await h.links.create({
			kind: "upload",
			title: "Trip",
			capBytes: 1000,
		});
		const grant = await grantFor(made.url);
		await app.inject({
			method: "POST",
			url: "/upload/begin",
			headers: withGrant(grant),
			payload: { name: "a.bin", size: 1000, kind: "file" },
		});
		expect(h.links.hasRoom(made.link.id, 1)).toBe(false);
		await h.links.update({ id: made.link.id, password: FIRST });
		expect(h.links.hasRoom(made.link.id, 1000)).toBe(true);
	});

	test("that gets its first password closes what was open without one", async () => {
		const made = await downloadLink();
		const grant = await grantFor(made.url);
		await h.links.update({ id: made.link.id, password: FIRST });
		expect((await content(made.item.id, grant)).statusCode).toBe(404);
	});

	test("that loses its password opens without one", async () => {
		const made = await downloadLink(FIRST);
		const changed = await h.links.update({ id: made.link.id, password: null });
		expect(changed.hasPassword).toBe(false);
		expect((await resolve(made.url)).state).toBe("ok");
	});

	test("changed without touching the password keeps its guests", async () => {
		const made = await downloadLink(FIRST);
		const grant = await grantFor(made.url, FIRST);
		await h.links.update({ id: made.link.id, expiresDays: 3 });
		expect((await content(made.item.id, grant)).statusCode).toBe(200);
	});
});

describe("a room", () => {
	const room = (password?: string) =>
		h.rooms.create({
			title: "Party",
			directAllowed: false,
			...(password ? { password } : {}),
		});

	async function join(url: string, password?: string) {
		const first = await grantFor(url, password, "room");
		const res = await app.inject({
			method: "POST",
			url: "/room/join",
			headers: withGrant(first),
			payload: {},
		});
		const body = res.json() as { grant: string; member: unknown };
		return { grant: body.grant, member: RoomMember.parse(body.member) };
	}

	const post = (grant: string) =>
		app.inject({
			method: "POST",
			url: "/room/post",
			headers: withGrant(grant),
			payload: { text: "hi" },
		});

	test("keeps its address and takes a new name, end date, limit and direct mode", async () => {
		const made = await room();
		h.now.value += DAY;
		const changed = await h.rooms.update({
			id: made.room.id,
			title: "Party 2",
			expiresDays: 1,
			capBytes: 4000,
			directAllowed: true,
		});
		expect(changed).toMatchObject({
			title: "Party 2",
			expiresAt: h.now.value + DAY,
			capBytes: 4000,
			directAllowed: true,
		});
		expect(h.rooms.address(made.room.id)).toEqual({ url: made.url });
	});

	test("that was closed or does not exist is refused", async () => {
		const made = await room();
		await h.rooms.close(made.room.id);
		await expect(h.rooms.update({ id: made.room.id })).rejects.toThrow(
			/No such room/,
		);
		await expect(h.rooms.update({ id: "nope" })).rejects.toThrow(
			/No such room/,
		);
	});

	test("with a new password, its members are out: their grants, and their pages' streams", async () => {
		const made = await room(FIRST);
		const { grant, member } = await join(made.url, FIRST);
		expect((await post(grant)).statusCode).toBe(200);
		const seen: RoomEvent["type"][] = [];
		let ended = 0;
		h.rooms.subscribe(
			made.room.id,
			member.id,
			(event) => seen.push(event.type),
			() => ended++,
		);
		const owner: RoomEvent["type"][] = [];
		h.rooms.subscribe(made.room.id, "owner", (event) => owner.push(event.type));

		await h.rooms.update({ id: made.room.id, password: SECOND });

		expect(ended).toBe(1);
		expect(seen).not.toContain("closed");
		expect(owner).not.toContain("closed");
		expect((await post(grant)).statusCode).toBe(404);
		const again = await join(made.url, SECOND);
		expect((await post(again.grant)).statusCode).toBe(200);
	});

	test("a new password frees the room that unfinished uploads had taken", async () => {
		const made = await h.rooms.create({
			title: "Small",
			directAllowed: false,
			password: FIRST,
			capBytes: 1000,
		});
		const { grant } = await join(made.url, FIRST);
		const begun = await app.inject({
			method: "POST",
			url: "/upload/begin",
			headers: withGrant(grant),
			payload: { name: "a.bin", size: 1000, kind: "file" },
		});
		expect(begun.statusCode).toBe(200);
		expect(h.rooms.hasRoom(made.room.id, 1)).toBe(false);
		await h.rooms.update({ id: made.room.id, title: "Still small" });
		expect(h.rooms.hasRoom(made.room.id, 1)).toBe(false);
		await h.rooms.update({ id: made.room.id, password: SECOND });
		expect(h.rooms.hasRoom(made.room.id, 1000)).toBe(true);
	});

	test("a join that crosses a change of password is tied to the old one", async () => {
		const made = await room(FIRST);
		const first = await grantFor(made.url, FIRST, "room");
		const join = h.rooms.join.bind(h.rooms);
		vi.spyOn(h.rooms, "join").mockImplementation((id, label) => {
			const member = join(id, label);
			// the owner's change lands while this join is under way
			h.db.$client
				.prepare("update drop_room set password_hash = 'changed' where id = ?")
				.run(id);
			return member;
		});
		const res = await app.inject({
			method: "POST",
			url: "/room/join",
			headers: withGrant(first),
			payload: {},
		});
		const { grant } = res.json() as { grant: string };
		expect((await post(grant)).statusCode).toBe(404);
	});

	test("tells the open pages when direct mode is turned off, and only then", async () => {
		const made = await h.rooms.create({
			title: "Party",
			directAllowed: true,
		});
		const seen: RoomEvent["type"][] = [];
		h.rooms.subscribe(made.room.id, "owner", (event) => seen.push(event.type));
		await h.rooms.update({ id: made.room.id, title: "Still direct" });
		await h.rooms.update({ id: made.room.id, directAllowed: true });
		expect(seen).not.toContain("directOff");
		await h.rooms.update({ id: made.room.id, directAllowed: false });
		await h.rooms.update({ id: made.room.id, directAllowed: false });
		expect(seen.filter((type) => type === "directOff")).toHaveLength(1);
		expect(seen).not.toContain("directOn");
		await h.rooms.update({ id: made.room.id, directAllowed: true });
		await h.rooms.update({ id: made.room.id, directAllowed: true });
		expect(seen.filter((type) => type === "directOn")).toHaveLength(1);
	});

	test("changed without touching the password keeps its members", async () => {
		const made = await room(FIRST);
		const { grant, member } = await join(made.url, FIRST);
		let ended = 0;
		h.rooms.subscribe(
			made.room.id,
			member.id,
			() => {},
			() => ended++,
		);
		await h.rooms.update({ id: made.room.id, title: "New" });
		expect(ended).toBe(0);
		expect((await post(grant)).statusCode).toBe(200);
	});
});
