import { RoomMember } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dropUpload } from "../db/schema.js";
import { createInternalApi } from "./internal-api.js";
import {
	GRANT_HEADER,
	IP_HEADER,
	ResolveReply,
	SHA_HEADER,
} from "./internal-protocol.js";
import { type DropHarness, makeDrop, sha256 } from "./test-support.js";

// What a guest's unfinished upload holds of a link's or room's size, and for how long.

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

const MINUTE = 60 * 1000;
const IP = "203.0.113.9";
const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

async function grantFor(url: string, kind?: "room") {
	const res = await app.inject({
		method: "POST",
		url: "/resolve",
		headers: { [IP_HEADER]: IP, "content-type": "application/json" },
		payload: { token: tokenOf(url), ...(kind ? { kind } : {}) },
	});
	const reply = ResolveReply.parse(res.json());
	if (reply.state !== "ok") throw new Error("no grant");
	return reply.grant;
}

const withGrant = (grant: string, extra: Record<string, string> = {}) => ({
	[GRANT_HEADER]: grant,
	[IP_HEADER]: IP,
	"content-type": "application/json",
	...extra,
});

const begin = (grant: string, size: number) =>
	app.inject({
		method: "POST",
		url: "/upload/begin",
		headers: withGrant(grant),
		payload: { name: "a.bin", size, kind: "file" },
	});

const chunk = (grant: string, id: string, data: Buffer, offset: number) =>
	app.inject({
		method: "PUT",
		url: `/upload/${id}/chunk?offset=${offset}`,
		headers: withGrant(grant, {
			"content-type": "application/octet-stream",
			[SHA_HEADER]: sha256(data),
		}),
		payload: data,
	});

const uploadLink = () =>
	h.links.create({ kind: "upload", title: "Trip", capBytes: 1000 });
/** Each resolve a millisecond later: a new guest with their own way in. */
async function guest(url: string) {
	h.now.value += 1;
	return grantFor(url);
}

describe("a guest's unfinished upload", () => {
	test("that has not moved for 15 minutes gives its room back to the next one", async () => {
		const made = await uploadLink();
		const first = await guest(made.url);
		const held = (await begin(first, 1000)).json() as { id: string };
		h.now.value += 14 * MINUTE;
		expect((await begin(await guest(made.url), 1000)).statusCode).toBe(413);
		h.now.value += MINUTE;
		expect((await begin(await guest(made.url), 1000)).statusCode).toBe(200);
		expect((await chunk(first, held.id, Buffer.from("x"), 0)).statusCode).toBe(
			404,
		);
	});

	const MIB = 1024 * 1024;
	const wide = () =>
		h.links.create({ kind: "upload", title: "Trip", capBytes: 10 * MIB });
	/** A guest who holds the whole size and sends `piece` every 10 minutes, `pieces` times. */
	async function trickle(piece: number, pieces: number) {
		const made = await wide();
		const first = await guest(made.url);
		const held = (await begin(first, 10 * MIB)).json() as { id: string };
		const data = Buffer.alloc(piece, 1);
		for (let i = 0; i < pieces; i++) {
			h.now.value += 10 * MINUTE;
			await chunk(first, held.id, data, i * piece);
		}
		return made;
	}
	const another = async (url: string) =>
		(await begin(await guest(url), 10 * MIB)).statusCode;

	test("that keeps moving keeps its room", async () => {
		const made = await trickle(MIB, 4);
		expect(await another(made.url)).toBe(413);
	});

	test("that only sends empty pieces gives its room back", async () => {
		const made = await trickle(0, 2);
		expect(await another(made.url)).toBe(200);
	});

	test("that only sends a byte now and then gives its room back", async () => {
		const made = await trickle(1, 2);
		expect(await another(made.url)).toBe(200);
	});

	test("that is nearly there keeps its room with the small rest", async () => {
		const made = await uploadLink();
		const first = await guest(made.url);
		const held = (await begin(first, 1000)).json() as { id: string };
		h.now.value += 14 * MINUTE;
		await chunk(first, held.id, Buffer.alloc(1000, 1), 0);
		h.now.value += 14 * MINUTE;
		expect((await begin(await guest(made.url), 1000)).statusCode).toBe(413);
	});

	test("is removed by the hourly clean-up too, and the owner's own never that soon", async () => {
		const made = await uploadLink();
		await begin(await guest(made.url), 10);
		await h.uploads.begin(
			"owner",
			{ name: "mine.bin", size: 10, kind: "file" },
			"owner",
		);
		h.now.value += 16 * MINUTE;
		await h.dropCleanup.run(h.now.value);
		expect(
			h.db
				.select()
				.from(dropUpload)
				.all()
				.map((r) => r.owner),
		).toEqual(["owner"]);
	});
});

describe("one guest", () => {
	test("holds one upload at a time: another is refused while the first moves", async () => {
		const made = await uploadLink();
		const mine = await guest(made.url);
		const held = (await begin(mine, 10)).json() as { id: string };
		const second = await begin(mine, 10);
		expect(second.statusCode).toBe(409);
		expect(second.json()).toMatchObject({ error: "One file at a time" });
		// another guest of the same link is not held back
		expect((await begin(await guest(made.url), 10)).statusCode).toBe(200);
		expect((await chunk(mine, held.id, Buffer.from("x"), 0)).statusCode).toBe(
			200,
		);
	});

	test("who gave up on one can begin the next after a minute, and after finishing at once", async () => {
		const made = await uploadLink();
		const mine = await guest(made.url);
		await begin(mine, 1000);
		h.now.value += MINUTE;
		const next = await begin(mine, 1000);
		expect(next.statusCode).toBe(200);
		const { id } = next.json() as { id: string };
		await chunk(mine, id, Buffer.alloc(1000), 0);
		await app.inject({
			method: "POST",
			url: `/upload/${id}/commit`,
			headers: withGrant(mine),
			payload: {},
		});
		expect((await begin(mine, 0)).statusCode).toBe(200);
	});

	test("is a member in a room: two members upload at the same time", async () => {
		const made = await h.rooms.create({
			title: "Party",
			directAllowed: false,
		});
		const join = async () => {
			const res = await app.inject({
				method: "POST",
				url: "/room/join",
				headers: withGrant(await grantFor(made.url, "room")),
				payload: {},
			});
			const body = res.json() as { grant: string; member: unknown };
			RoomMember.parse(body.member);
			return body.grant;
		};
		const robin = await join();
		const sam = await join();
		expect((await begin(robin, 10)).statusCode).toBe(200);
		expect((await begin(sam, 10)).statusCode).toBe(200);
		expect((await begin(robin, 10)).statusCode).toBe(409);
	});
});
