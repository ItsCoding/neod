import { createHash } from "node:crypto";
import { OWNER_MEMBER, type RoomEvent } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { verifyPassword } from "../auth/password.js";
import { dropItem, dropRoom, dropRoomMember } from "../db/schema.js";
import { DropError } from "./errors.js";
import { newToken } from "./links.js";
import { PRESENT_MS, roomUploadOwner } from "./rooms.js";
import { type DropHarness, makeDrop, pieces, sha256 } from "./test-support.js";

// The real check, wrapped so the tests can count how many passwords were really checked.
vi.mock("../auth/password.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../auth/password.js")>();
	return { ...original, verifyPassword: vi.fn(original.verifyPassword) };
});

let h: DropHarness;
beforeEach(() => {
	h = makeDrop();
	h.settings.publicHostname = "drop.example.test";
});
afterEach(() => h.cleanup());

const DAY = 24 * 60 * 60 * 1000;
const IP = "203.0.113.9";
const PASSWORD = "correct horse battery";
const ownerOrigin = { by: "owner", deviceId: "dev1" } as const;

const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

/** A room, and what its address holds. */
async function makeRoom(
	over: Parameters<typeof h.rooms.create>[0] = { title: "Trip" },
) {
	const made = await h.rooms.create({ directAllowed: false, ...over });
	return { ...made, id: made.room.id, token: tokenOf(made.url) };
}

/** Listens to a room as `self` and keeps what it is told. */
function listen(roomId: string, self: string) {
	const events: RoomEvent[] = [];
	const stop = h.rooms.subscribe(roomId, self, (e) => events.push(e));
	return { events, stop, types: () => events.map((e) => e.type) };
}

/** A file a guest sends into a room, as the socket API does it. */
async function guestFile(roomId: string, member: string, data: string) {
	const label = h.rooms.member(roomId, member)?.label ?? "Guest";
	return h.uploads.ingest(
		roomUploadOwner(roomId),
		"guest",
		{ by: "guest", roomId, label },
		{
			name: "photo.jpg",
			body: pieces(Buffer.from(data)),
			maxBytes: 1024 * 1024,
			expiresAt: h.now.value + 7 * DAY,
		},
	);
}

describe("create", () => {
	test("the token is in the address once and the row keeps only its hash", async () => {
		const { room, url, token } = await makeRoom();
		expect(url).toBe(`https://drop.example.test/r/${token}`);
		expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
		const [row] = h.db.select().from(dropRoom).all();
		expect(row?.tokenHash).toBe(
			createHash("sha256").update(token).digest("hex"),
		);
		expect(JSON.stringify(h.db.select().from(dropRoom).all())).not.toContain(
			token,
		);
		expect(JSON.stringify(room)).not.toContain(token);
		expect(JSON.stringify(h.rooms.list())).not.toContain(token);
		expect(room).toMatchObject({
			title: "Trip",
			hasPassword: false,
			capBytes: h.settings.defaultCapBytes,
			usedBytes: 0,
			directAllowed: false,
			state: "open",
			present: 0,
		});
		expect(room.expiresAt).toBe(h.now.value + 7 * DAY);
	});

	test("takes its own expiry, cap and direct flag, and refuses what is out of range", async () => {
		const made = await makeRoom({
			title: "Own",
			expiresDays: 30,
			capBytes: 1000,
			directAllowed: true,
			password: PASSWORD,
		});
		expect(made.room).toMatchObject({
			capBytes: 1000,
			directAllowed: true,
			hasPassword: true,
		});
		expect(made.room.expiresAt).toBe(h.now.value + 30 * DAY);
		for (const bad of [
			{ title: "x", expiresDays: 31 },
			{ title: "x", expiresDays: 0 },
			{ title: "x", password: "short" },
			{ title: "x", capBytes: 0 },
			{ title: "  " },
		]) {
			await expect(
				h.rooms.create({ directAllowed: false, ...bad }),
			).rejects.toMatchObject({ reason: "bad-input" });
		}
	});

	test("needs a published hostname", async () => {
		h.settings.publicHostname = null;
		await expect(
			h.rooms.create({ title: "x", directAllowed: false }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(h.db.select().from(dropRoom).all()).toEqual([]);
	});
});

describe("resolve: one neutral answer", () => {
	test("an unknown token, an expired room and a closed room are the same { ok: false }", async () => {
		const { id, token } = await makeRoom();
		expect(await h.rooms.resolve(token, undefined, IP)).toMatchObject({
			ok: true,
		});
		const unknown = await h.rooms.resolve(newToken().token, undefined, IP);
		const empty = await h.rooms.resolve("", undefined, IP);
		const huge = await h.rooms.resolve("x".repeat(500), undefined, IP);
		expect([unknown, empty, huge]).toEqual([
			{ ok: false },
			{ ok: false },
			{ ok: false },
		]);
		h.now.value += 7 * DAY;
		expect(await h.rooms.resolve(token, undefined, IP)).toEqual({ ok: false });
		h.now.value -= 7 * DAY;
		await h.rooms.close(id);
		expect(await h.rooms.resolve(token, undefined, IP)).toEqual({ ok: false });
	});

	test("a link's token is not a room's", async () => {
		const { url } = await h.links.create({ kind: "upload", title: "x" });
		expect(await h.rooms.resolve(tokenOf(url), undefined, IP)).toEqual({
			ok: false,
		});
	});

	test("a password: asked first, wrong ones say so, the fifth is the neutral answer, the right one opens", async () => {
		const { token } = await makeRoom({
			title: "x",
			password: PASSWORD,
			directAllowed: false,
		});
		expect(await h.rooms.resolve(token, undefined, IP)).toEqual({
			ok: "password",
		});
		for (let i = 0; i < 4; i++) {
			expect(await h.rooms.resolve(token, "wrong wrong wrong", IP)).toEqual({
				ok: "password",
				wrong: true,
			});
		}
		// the fifth wrong try is the last one checked, and the address is locked out of everything after it
		expect(await h.rooms.resolve(token, "wrong wrong wrong", IP)).toEqual({
			ok: false,
		});
		expect(await h.rooms.resolve(token, PASSWORD, IP)).toEqual({ ok: false });
		// another address is not affected
		expect(
			await h.rooms.resolve(token, PASSWORD, "198.51.100.4"),
		).toMatchObject({ ok: true });
	});

	test("tries that run at once are counted before the check: only five are checked", async () => {
		const { token } = await makeRoom({
			title: "x",
			password: PASSWORD,
			directAllowed: false,
		});
		vi.mocked(verifyPassword).mockClear();
		const results = await Promise.all(
			Array.from({ length: 30 }, () =>
				h.rooms.resolve(token, "wrong wrong wrong", IP),
			),
		);
		expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(5);
		expect(results.filter((r) => r.ok === false)).toHaveLength(26);
	});

	test("the five tries of an address are shared with the links (the wiring gives both the same limiter)", async () => {
		const room = await makeRoom({
			title: "x",
			password: PASSWORD,
			directAllowed: false,
		});
		const link = await h.links.create({
			kind: "upload",
			title: "y",
			password: PASSWORD,
		});
		for (let i = 0; i < 3; i++) {
			await h.links.resolve(tokenOf(link.url), "wrong wrong wrong", IP);
		}
		await h.rooms.resolve(room.token, "wrong wrong wrong", IP);
		// the fifth try over both: the last one that is checked
		expect(await h.rooms.resolve(room.token, "wrong wrong wrong", IP)).toEqual({
			ok: false,
		});
		expect(await h.rooms.resolve(room.token, PASSWORD, IP)).toEqual({
			ok: false,
		});
		expect(await h.links.resolve(tokenOf(link.url), PASSWORD, IP)).toEqual({
			ok: false,
		});
	});
});

describe("members", () => {
	test("join gives a name: the one given, cleaned, or Guest n", async () => {
		const { id } = await makeRoom();
		expect(h.rooms.join(id).label).toBe("Guest 1");
		expect(h.rooms.join(id, "  Anna\n\tLee  ").label).toBe("Anna Lee");
		expect(h.rooms.join(id, "   ").label).toBe("Guest 3");
		expect(h.rooms.join(id, "x".repeat(100)).label).toHaveLength(40);
		expect(h.rooms.presence(id).map((m) => m.label)).toEqual([
			"Guest 1",
			"Anna Lee",
			"Guest 3",
			"x".repeat(40),
		]);
	});

	test("a closed, expired or unknown room cannot be joined", async () => {
		const { id } = await makeRoom();
		expect(() => h.rooms.join("nope")).toThrow(DropError);
		await h.rooms.close(id);
		expect(() => h.rooms.join(id)).toThrow(/No such room/);
	});

	test("at most 50 are present at once", async () => {
		const { id } = await makeRoom();
		for (let i = 0; i < 50; i++) h.rooms.join(id);
		expect(() => h.rooms.join(id)).toThrow(/full/);
		h.now.value += PRESENT_MS;
		expect(h.rooms.join(id).label).toBe("Guest 51");
	});

	test("a member of another room is nobody here", async () => {
		const a = await makeRoom({ title: "A", directAllowed: false });
		const b = await makeRoom({ title: "B", directAllowed: false });
		const inA = h.rooms.join(a.id);
		expect(h.rooms.member(b.id, inA.id)).toBeUndefined();
		expect(h.rooms.heartbeat(b.id, inA.id)).toBe(false);
		await expect(h.rooms.post(b.id, inA.id, "hello")).rejects.toMatchObject({
			reason: "not-found",
		});
	});
});

describe("everybody sees everything", () => {
	test("texts and files of guests and the owner are in one feed, in the order they came, and reach every listener", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id, "Anna");
		const ben = h.rooms.join(id, "Ben");
		const forAnna = listen(id, anna.id);
		const forBen = listen(id, ben.id);
		const forOwner = listen(id, OWNER_MEMBER);
		for (const l of [forAnna, forBen, forOwner]) {
			expect(l.events[0]).toMatchObject({ type: "snapshot" });
		}
		await h.rooms.post(id, anna.id, "from anna");
		h.now.value += 1000;
		await guestFile(id, ben.id, "ben's bytes");
		h.now.value += 1000;
		await h.rooms.post(id, OWNER_MEMBER, "from the owner", "dev1");
		const names = (events: RoomEvent[]) =>
			events.flatMap((e) =>
				e.type === "item" ? [`${e.item.label}:${e.item.name}`] : [],
			);
		const expected = [
			"Anna:from anna",
			"Ben:photo.jpg",
			"Owner:from the owner",
		];
		expect(names(forAnna.events)).toEqual(expected);
		expect(names(forBen.events)).toEqual(expected);
		expect(names(forOwner.events)).toEqual(expected);
		expect(h.rooms.feed(id).map((i) => `${i.label}:${i.name}`)).toEqual(
			expected,
		);
		// a late comer gets the same in its snapshot
		const late = listen(id, h.rooms.join(id, "Late").id);
		const snap = late.events[0];
		expect(snap?.type === "snapshot" && snap.items.map((i) => i.name)).toEqual([
			"from anna",
			"photo.jpg",
			"from the owner",
		]);
	});

	test("the owner's items are kept and carry the room; a guest's expire in 7 days unless kept", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id);
		const guestText = await h.rooms.post(id, anna.id, "g");
		const ownerText = await h.rooms.post(id, OWNER_MEMBER, "o", "dev1");
		expect(guestText).toMatchObject({
			by: "guest",
			kept: false,
			expiresAt: h.now.value + 7 * DAY,
		});
		expect(ownerText).toMatchObject({
			by: "owner",
			label: "Owner",
			kept: true,
			expiresAt: null,
		});
		const rows = h.db.select().from(dropItem).all();
		expect(rows.every((r) => r.originRoomId === id)).toBe(true);
		expect(rows.find((r) => r.originBy === "owner")).toMatchObject({
			originDeviceId: "dev1",
		});
	});

	test("what the room shows of an item has no device id and no path", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id);
		await guestFile(id, anna.id, "x");
		await h.rooms.post(id, OWNER_MEMBER, "o", "device-secret");
		const json = JSON.stringify(h.rooms.feed(id));
		expect(json).not.toContain("device-secret");
		expect(json).not.toContain("items/");
	});

	test("an item deleted from the history leaves the room's feed", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id);
		const l = listen(id, h.rooms.join(id).id);
		const item = await h.rooms.post(id, anna.id, "gone soon");
		await h.items.remove(item.id);
		expect(l.events.at(-1)).toEqual({ type: "removed", id: item.id });
		expect(h.rooms.feed(id)).toEqual([]);
	});

	test("Keep changes the item for everybody", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id);
		const l = listen(id, h.rooms.join(id).id);
		const item = await h.rooms.post(id, anna.id, "keep me");
		h.items.keep(item.id);
		expect(l.events.at(-1)).toMatchObject({
			type: "item",
			item: { id: item.id, kept: true, expiresAt: null },
		});
	});
});

describe("one room cannot reach another", () => {
	test("an item of room B is not held by room A, and its events never reach A", async () => {
		const a = await makeRoom({ title: "A", directAllowed: false });
		const b = await makeRoom({ title: "B", directAllowed: false });
		const inA = h.rooms.join(a.id);
		const inB = h.rooms.join(b.id);
		const listenA = listen(a.id, inA.id);
		const item = await h.rooms.post(b.id, inB.id, "secret of B");
		expect(h.rooms.holds(b.id, item.id)).toBe(true);
		expect(h.rooms.holds(a.id, item.id)).toBe(false);
		expect(h.rooms.feed(a.id)).toEqual([]);
		expect(listenA.types()).toEqual(["snapshot"]);
		// an item of the plain history is in no room
		const plain = await h.items.addText("plain", ownerOrigin);
		expect(h.rooms.holds(a.id, plain.id)).toBe(false);
	});
});

describe("the size cap is the room's, across members", () => {
	test("texts and files of every member add up; a refused one takes nothing", async () => {
		const { id } = await makeRoom({
			title: "x",
			capBytes: 100,
			directAllowed: false,
		});
		const anna = h.rooms.join(id);
		const ben = h.rooms.join(id);
		await h.rooms.post(id, anna.id, "a".repeat(60));
		await expect(
			h.rooms.post(id, ben.id, "b".repeat(60)),
		).rejects.toMatchObject({ reason: "quota" });
		expect(h.rooms.get(id)?.usedBytes).toBe(60);
		await h.rooms.post(id, ben.id, "b".repeat(40));
		expect(h.rooms.get(id)?.usedBytes).toBe(100);
		await expect(h.rooms.post(id, anna.id, "c")).rejects.toMatchObject({
			reason: "quota",
		});
	});

	test("the owner's own items do not count against the guests' cap", async () => {
		const { id } = await makeRoom({
			title: "x",
			capBytes: 10,
			directAllowed: false,
		});
		await h.rooms.post(id, OWNER_MEMBER, "o".repeat(500), "dev1");
		expect(h.rooms.get(id)?.usedBytes).toBe(0);
	});

	test("open uploads hold their room, and the commit moves it to taken once", async () => {
		const { id } = await makeRoom({
			title: "x",
			capBytes: 100,
			directAllowed: false,
		});
		const admit = (bytes: number) => () => {
			if (!h.rooms.hasRoom(id, bytes)) throw new DropError("quota", "full");
		};
		const owner = roomUploadOwner(id);
		const one = await h.uploads.begin(
			owner,
			{ name: "a.bin", size: 70, kind: "file" },
			"guest",
			admit(70),
		);
		expect(h.rooms.get(id)?.usedBytes).toBe(70);
		await expect(
			h.uploads.begin(
				owner,
				{ name: "b.bin", size: 40, kind: "file" },
				"guest",
				admit(40),
			),
		).rejects.toMatchObject({ reason: "quota" });
		// parallel begins cannot share the last room
		const results = await Promise.allSettled([
			h.uploads.begin(
				owner,
				{ name: "c.bin", size: 30, kind: "file" },
				"guest",
				admit(30),
			),
			h.uploads.begin(
				owner,
				{ name: "d.bin", size: 30, kind: "file" },
				"guest",
				admit(30),
			),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		// commit the first: its 70 move from open to taken, counted once
		const data = Buffer.alloc(70, 1);
		await h.uploads.chunk(one.id, owner, 0, pieces(data), sha256(data));
		await h.uploads.commit(
			one.id,
			owner,
			{ by: "guest", roomId: id, label: "Guest 1" },
			h.now.value + 7 * DAY,
		);
		expect(h.db.select().from(dropRoom).get()?.usedBytes).toBe(70);
		expect(h.rooms.get(id)?.usedBytes).toBe(100);
	});

	test("closing a room drops its open uploads", async () => {
		const { id } = await makeRoom();
		const owner = roomUploadOwner(id);
		const up = await h.uploads.begin(
			owner,
			{ name: "a.bin", size: 10, kind: "file" },
			"guest",
		);
		await h.rooms.close(id);
		await expect(h.uploads.abort(up.id, owner)).rejects.toMatchObject({
			reason: "not-found",
		});
	});
});

describe("closing", () => {
	test("tells the pages, and then everything is the neutral answer", async () => {
		const { id, token } = await makeRoom();
		const anna = h.rooms.join(id);
		const l = listen(id, anna.id);
		const owner = listen(id, OWNER_MEMBER);
		const closed = await h.rooms.close(id);
		expect(closed).toMatchObject({ state: "closed", closedAt: h.now.value });
		expect(l.types().at(-1)).toBe("closed");
		expect(owner.types().at(-1)).toBe("closed");
		expect(await h.rooms.resolve(token, undefined, IP)).toEqual({ ok: false });
		expect(() => h.rooms.join(id)).toThrow(DropError);
		expect(() => h.rooms.subscribe(id, anna.id, () => {})).toThrow(
			/No such room/,
		);
		await expect(h.rooms.post(id, anna.id, "late")).rejects.toMatchObject({
			reason: "not-found",
		});
		expect(h.rooms.active(id)).toBeUndefined();
	});

	test("closing again changes nothing", async () => {
		const { id } = await makeRoom();
		const first = await h.rooms.close(id);
		h.now.value += 5000;
		const second = await h.rooms.close(id);
		expect(second.closedAt).toBe(first.closedAt);
		await expect(h.rooms.close("nope")).rejects.toMatchObject({
			reason: "not-found",
		});
	});

	test("an expired room is as gone as a closed one", async () => {
		const { id, token } = await makeRoom();
		const anna = h.rooms.join(id);
		h.now.value += 7 * DAY;
		expect(h.rooms.get(id)?.state).toBe("expired");
		expect(await h.rooms.resolve(token, undefined, IP)).toEqual({ ok: false });
		expect(() => h.rooms.join(id)).toThrow(DropError);
		await expect(h.rooms.post(id, anna.id, "x")).rejects.toThrow(DropError);
	});
});

describe("presence", () => {
	test("a member is here while it keeps in touch and gone after 60 seconds; the room is told", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id, "Anna");
		const ben = h.rooms.join(id, "Ben");
		const watcher = h.rooms.join(id, "Watcher");
		const l = listen(id, watcher.id);
		const presences = () =>
			l.events.flatMap((e) =>
				e.type === "presence" ? [e.members.map((m) => m.label)] : [],
			);
		h.now.value += 30_000;
		expect(h.rooms.heartbeat(id, anna.id)).toBe(true);
		h.rooms.heartbeat(id, watcher.id);
		h.now.value += 40_000;
		// Ben has been quiet for 70 s, Anna for 40 s
		h.rooms.sweepPresence();
		expect(h.rooms.presence(id).map((m) => m.label)).toEqual([
			"Anna",
			"Watcher",
		]);
		expect(presences().at(-1)).toEqual(["Anna", "Watcher"]);
		h.rooms.sweepPresence();
		const count = presences().length;
		h.rooms.sweepPresence();
		expect(presences()).toHaveLength(count);
		// Ben comes back
		expect(h.rooms.heartbeat(id, ben.id)).toBe(true);
		expect(presences().at(-1)).toContain("Ben");
		expect(h.rooms.get(id)?.present).toBe(3);
	});

	test("a page that goes away is gone from the list at once", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id, "Anna");
		const l = listen(id, h.rooms.join(id, "Ben").id);
		const own = h.rooms.subscribe(id, anna.id, () => {});
		own();
		expect(h.rooms.presence(id).map((m) => m.label)).toEqual(["Ben"]);
		const last = l.events.at(-1);
		expect(last).toMatchObject({ type: "presence" });
		// it can come back with the same id
		expect(h.rooms.heartbeat(id, anna.id)).toBe(true);
		expect(h.rooms.presence(id).map((m) => m.label)).toEqual(["Anna", "Ben"]);
	});

	test("the owner is present while a panel watches", async () => {
		const { id } = await makeRoom();
		expect(h.rooms.presence(id)).toEqual([]);
		const one = listen(id, OWNER_MEMBER);
		const two = listen(id, OWNER_MEMBER);
		expect(h.rooms.presence(id)).toEqual([
			{ id: OWNER_MEMBER, label: "Owner" },
		]);
		one.stop();
		expect(h.rooms.presence(id)).toHaveLength(1);
		two.stop();
		expect(h.rooms.presence(id)).toEqual([]);
	});
});

describe("signalling (direct mode)", () => {
	async function directRoom() {
		const made = await makeRoom({
			title: "x",
			directAllowed: true,
		});
		const anna = h.rooms.join(made.id, "Anna");
		const ben = h.rooms.join(made.id, "Ben");
		const cleo = h.rooms.join(made.id, "Cleo");
		return {
			...made,
			anna,
			ben,
			cleo,
			forAnna: listen(made.id, anna.id),
			forBen: listen(made.id, ben.id),
			forCleo: listen(made.id, cleo.id),
		};
	}
	const signalsOf = (l: { events: RoomEvent[] }) =>
		l.events.flatMap((e) => (e.type === "signal" ? [e] : []));

	test("goes to the named member only, with the sender's id", async () => {
		const r = await directRoom();
		h.rooms.signal(r.id, r.anna.id, r.ben.id, '{"offer":1}');
		expect(signalsOf(r.forBen)).toEqual([
			{ type: "signal", from: r.anna.id, data: '{"offer":1}' },
		]);
		expect(signalsOf(r.forAnna)).toEqual([]);
		expect(signalsOf(r.forCleo)).toEqual([]);
	});

	test("goes to the owner when named, and from the owner to a member", async () => {
		const r = await directRoom();
		const owner = listen(r.id, OWNER_MEMBER);
		h.rooms.signal(r.id, r.anna.id, OWNER_MEMBER, "to owner");
		h.rooms.signal(r.id, OWNER_MEMBER, r.cleo.id, "to cleo");
		expect(signalsOf(owner)).toEqual([
			{ type: "signal", from: r.anna.id, data: "to owner" },
		]);
		expect(signalsOf(r.forCleo)).toEqual([
			{ type: "signal", from: OWNER_MEMBER, data: "to cleo" },
		]);
		// nobody watches for the owner any more: there is nobody to receive it
		owner.stop();
		expect(() => h.rooms.signal(r.id, r.anna.id, OWNER_MEMBER, "x")).toThrow(
			/No such member/,
		);
	});

	test("never leaves the room: a member of another room is not a target", async () => {
		const r = await directRoom();
		const other = await makeRoom({ title: "B", directAllowed: true });
		const stranger = h.rooms.join(other.id);
		const forStranger = listen(other.id, stranger.id);
		expect(() => h.rooms.signal(r.id, r.anna.id, stranger.id, "x")).toThrow(
			/No such member/,
		);
		expect(signalsOf(forStranger)).toEqual([]);
		// and a signal inside room B does not reach room A's members
		const inB = h.rooms.join(other.id);
		h.rooms.signal(other.id, inB.id, stranger.id, "y");
		expect(signalsOf(r.forAnna)).toEqual([]);
		expect(signalsOf(forStranger)).toHaveLength(1);
	});

	test("a member who has gone, yourself, and an unknown id are no targets", async () => {
		const r = await directRoom();
		h.now.value += PRESENT_MS;
		h.rooms.heartbeat(r.id, r.anna.id);
		expect(() => h.rooms.signal(r.id, r.anna.id, r.ben.id, "x")).toThrow(
			/No such member/,
		);
		expect(() => h.rooms.signal(r.id, r.anna.id, r.anna.id, "x")).toThrow(
			/No such member/,
		);
		expect(() => h.rooms.signal(r.id, r.anna.id, "nobody", "x")).toThrow(
			/No such member/,
		);
	});

	test("at most 16 KiB", async () => {
		const r = await directRoom();
		h.rooms.signal(r.id, r.anna.id, r.ben.id, "a".repeat(16 * 1024));
		expect(() =>
			h.rooms.signal(r.id, r.anna.id, r.ben.id, "a".repeat(16 * 1024 + 1)),
		).toThrow(/16 KiB/);
		// the size is bytes, not characters
		expect(() =>
			h.rooms.signal(r.id, r.anna.id, r.ben.id, "é".repeat(9000)),
		).toThrow(/16 KiB/);
	});

	test("a room that does not allow direct transfers relays nothing", async () => {
		const { id } = await makeRoom({ title: "x", directAllowed: false });
		const anna = h.rooms.join(id);
		const ben = h.rooms.join(id);
		const forBen = listen(id, ben.id);
		expect(() => h.rooms.signal(id, anna.id, ben.id, "x")).toThrow(
			/does not allow/,
		);
		expect(() =>
			h.rooms.announceDirect(id, anna.id, { to: ben.id, name: "f", size: 1 }),
		).toThrow(/does not allow/);
		expect(signalsOf(forBen)).toEqual([]);
	});

	test("a closed room relays nothing", async () => {
		const r = await directRoom();
		await h.rooms.close(r.id);
		expect(() => h.rooms.signal(r.id, r.anna.id, r.ben.id, "x")).toThrow(
			DropError,
		);
	});

	test("a direct transfer's name shows a character that turns the reading direction as a mark", async () => {
		const r = await directRoom();
		const direct = h.rooms.announceDirect(r.id, r.anna.id, {
			to: r.ben.id,
			name: `holiday${String.fromCodePoint(0x202e)}gpj.exe`,
			size: 1,
		});
		expect(direct.name).toBe("holiday\ufffdgpj.exe");
	});

	test("a direct transfer is a feed entry with a name and a size and no file", async () => {
		const r = await directRoom();
		const before = h.db.select().from(dropItem).all().length;
		const direct = h.rooms.announceDirect(r.id, r.anna.id, {
			to: r.ben.id,
			name: "movie\n.mkv",
			size: 123_456,
		});
		expect(direct).toMatchObject({
			name: "movie .mkv",
			size: 123_456,
			from: "Anna",
			to: "Ben",
		});
		expect(Object.keys(direct).sort()).toEqual(
			["at", "from", "id", "name", "size", "to"].sort(),
		);
		// no item, no upload, no stored file
		expect(h.db.select().from(dropItem).all()).toHaveLength(before);
		expect(h.rooms.feed(r.id)).toEqual([]);
		for (const l of [r.forAnna, r.forBen, r.forCleo]) {
			expect(l.events.at(-1)).toEqual({ type: "direct", direct });
		}
		// a late comer sees it in the snapshot
		const late = listen(r.id, h.rooms.join(r.id, "Late").id);
		expect(late.events[0]).toMatchObject({
			type: "snapshot",
			directs: [direct],
		});
		// only a member of the room can announce, and only to a member
		expect(() =>
			h.rooms.announceDirect(r.id, "nobody", {
				to: r.ben.id,
				name: "f",
				size: 1,
			}),
		).toThrow(/No such member/);
		expect(() =>
			h.rooms.announceDirect(r.id, r.anna.id, {
				to: "nobody",
				name: "f",
				size: 1,
			}),
		).toThrow(/No such member/);
	});
});

describe("clean-up", () => {
	async function seeded() {
		const open = await makeRoom({ title: "open", directAllowed: false });
		const shut = await makeRoom({ title: "shut", directAllowed: false });
		const old = await makeRoom({
			title: "old",
			expiresDays: 1,
			directAllowed: false,
		});
		const members = {
			open: h.rooms.join(open.id),
			shut: h.rooms.join(shut.id),
			old: h.rooms.join(old.id),
		};
		const make = async (room: { id: string }, who: string, text: string) =>
			h.rooms.post(room.id, who, text);
		const items = {
			open: await make(open, members.open.id, "open guest"),
			shutGuest: await make(shut, members.shut.id, "shut guest"),
			shutKept: await make(shut, members.shut.id, "shut kept"),
			shutOwner: await make(shut, OWNER_MEMBER, "shut owner"),
			oldGuest: await make(old, members.old.id, "old guest"),
		};
		h.items.keep(items.shutKept.id);
		return { open, shut, old, items };
	}
	const alive = () =>
		h.db
			.select()
			.from(dropItem)
			.all()
			.filter((r) => r.deletedAt === null)
			.map((r) => r.text)
			.sort();

	test("guest items of closed or expired rooms go a week after unless kept; the owner's stay", async () => {
		const s = await seeded();
		await h.rooms.close(s.shut.id);
		h.now.value += 2 * DAY;
		// the old room has expired, the shut one is closed
		await h.dropCleanup.run(h.now.value);
		expect(alive()).toHaveLength(5);
		h.now.value += 7 * DAY;
		await h.dropCleanup.run(h.now.value);
		expect(alive()).toEqual(["shut kept", "shut owner"]);
	});

	test("nothing goes while the rooms are open", async () => {
		await seeded();
		await h.dropCleanup.run(h.now.value);
		expect(alive()).toHaveLength(5);
	});

	test("rows of members nobody has heard from for a day are forgotten", async () => {
		const { id } = await makeRoom();
		h.rooms.join(id);
		expect(h.db.select().from(dropRoomMember).all()).toHaveLength(1);
		h.now.value += 12 * 60 * 60 * 1000;
		await h.rooms.sweep(h.now.value);
		expect(h.db.select().from(dropRoomMember).all()).toHaveLength(1);
		h.now.value += 13 * 60 * 60 * 1000;
		await h.rooms.sweep(h.now.value);
		expect(h.db.select().from(dropRoomMember).all()).toHaveLength(0);
	});

	test("the room row stays for a while (the owner's list shows closed rooms)", async () => {
		const { id } = await makeRoom();
		await h.rooms.close(id);
		h.now.value += 29 * DAY;
		await h.dropCleanup.run(h.now.value);
		expect(
			h.db.select().from(dropRoom).where(eq(dropRoom.id, id)).get(),
		).toBeDefined();
	});
});

describe("streams and presence (review-8)", () => {
	test("a member who has two streams open stays here, and is not forgotten, when one ends", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id, "Anna");
		const first = h.rooms.subscribe(id, anna.id, () => {});
		const second = h.rooms.subscribe(id, anna.id, () => {});
		first();
		expect(h.rooms.presence(id).map((m) => m.label)).toEqual(["Anna"]);
		// a long time passes with only the second stream open; a join does not delete the row of a member who has one
		h.now.value += 15 * PRESENT_MS;
		h.rooms.join(id, "Ben");
		h.rooms.join(id, "Cleo");
		expect(h.rooms.member(id, anna.id)).toBeDefined();
		expect(h.rooms.heartbeat(id, anna.id)).toBe(true);
		// the last stream ends: now Anna has left
		second();
		expect(h.rooms.presence(id).map((m) => m.label)).not.toContain("Anna");
	});

	test("the second stream of a member ends first: the member stays and the room is not told that they left", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id, "Anna");
		const watcher = listen(id, h.rooms.join(id, "Ben").id);
		const first = h.rooms.subscribe(id, anna.id, () => {});
		const second = h.rooms.subscribe(id, anna.id, () => {});
		const before = watcher.events.length;
		second();
		expect(watcher.events.slice(before).map((e) => e.type)).not.toContain(
			"presence",
		);
		expect(h.rooms.presence(id).map((m) => m.label)).toEqual(["Anna", "Ben"]);
		first();
		expect(h.rooms.presence(id).map((m) => m.label)).toEqual(["Ben"]);
	});

	test("one who left keeps the grace of a few minutes: the row is not deleted by the next join", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id, "Anna");
		h.rooms.subscribe(id, anna.id, () => {})();
		expect(h.rooms.presence(id)).toEqual([]);
		const row = h.db
			.select()
			.from(dropRoomMember)
			.where(eq(dropRoomMember.id, anna.id))
			.get();
		expect(row?.lastSeenAt).toBe(h.now.value - PRESENT_MS);
		h.rooms.join(id, "Ben");
		expect(h.rooms.member(id, anna.id)).toBeDefined();
		// after ten minutes the row of one who stayed away goes
		h.now.value += 10 * PRESENT_MS;
		h.rooms.join(id, "Cleo");
		expect(h.rooms.member(id, anna.id)).toBeUndefined();
	});

	test("a member has at most 3 streams open, a room at most 100; a refused one changes nothing", async () => {
		const { id } = await makeRoom();
		const anna = h.rooms.join(id, "Anna");
		const stops = [1, 2, 3].map(() => h.rooms.subscribe(id, anna.id, () => {}));
		expect(h.rooms.streamRefused(id, anna.id)).toBe(true);
		expect(() => h.rooms.subscribe(id, anna.id, () => {})).toThrow(
			/Too many pages/,
		);
		stops[0]?.();
		expect(h.rooms.streamRefused(id, anna.id)).toBe(false);
		// the owner's panels are not counted
		for (let i = 0; i < 5; i++) {
			expect(h.rooms.streamRefused(id, OWNER_MEMBER)).toBe(false);
		}
		for (const stop of stops) stop();
		// 33 members with 3 streams each and one with 1: the room is at 100
		const all = Array.from({ length: 34 }, (_, i) => h.rooms.join(id, `G${i}`));
		const open: (() => void)[] = [];
		for (const [i, member] of all.entries()) {
			for (let n = 0; n < (i < 33 ? 3 : 1); n++) {
				open.push(h.rooms.subscribe(id, member.id, () => {}));
			}
		}
		expect(open).toHaveLength(100);
		expect(h.rooms.streamRefused(id, all[33]?.id ?? "")).toBe(true);
		open[0]?.();
		expect(h.rooms.streamRefused(id, all[33]?.id ?? "")).toBe(false);
		for (const stop of open) stop();
	});
});

describe("snapshot size (review-8)", () => {
	test("the snapshot keeps the newest items that fit in 1 MiB", async () => {
		const { id } = await makeRoom({ title: "Logs", capBytes: 50_000_000 });
		const anna = h.rooms.join(id, "Anna");
		for (let i = 0; i < 40; i++) {
			await h.rooms.post(id, anna.id, `${i}:`.padEnd(60_000, "x"));
		}
		const l = listen(id, anna.id);
		const snapshot = l.events[0];
		if (snapshot?.type !== "snapshot") throw new Error("no snapshot");
		expect(Buffer.byteLength(JSON.stringify(snapshot.items))).toBeLessThan(
			1024 * 1024,
		);
		expect(snapshot.items.length).toBeGreaterThan(10);
		expect(snapshot.items.at(-1)?.text?.startsWith("39:")).toBe(true);
		// what happens after it is still told one by one
		await h.rooms.post(id, anna.id, "later");
		expect(l.events.at(-1)).toMatchObject({ type: "item" });
		l.stop();
	});
});

describe("names and left-over state (review-8)", () => {
	test("a guest cannot be called Owner, in any case, and direction marks are removed", async () => {
		const { id } = await makeRoom();
		expect(h.rooms.join(id, "Owner").label).toBe("Owner (guest)");
		expect(h.rooms.join(id, "  oWnEr ").label).toBe("oWnEr (guest)");
		// right-to-left override, left-to-right isolate, pop isolate (made from their code points, so the source shows none)
		const [rlo, lri, pdi] = [0x202e, 0x2066, 0x2069].map((c) =>
			String.fromCodePoint(c),
		);
		expect(h.rooms.join(id, `Anna${rlo}evil${lri}x${pdi}`).label).toBe(
			"Annaevilx",
		);
		expect(h.rooms.join(id, "Owner Smith").label).toBe("Owner Smith");
		expect(h.rooms.join(id, rlo ?? "").label).toMatch(/^Guest /);
		// the name Owner is not made by marks either
		expect(h.rooms.join(id, `Own${rlo}er`).label).toBe("Owner (guest)");
	});

	test("zero-width and other format characters do not make the name Owner either", async () => {
		const { id } = await makeRoom();
		// zero-width space, word joiner, byte order mark, zero-width joiner (made from their code points)
		const [zwsp, wj, bom, zwj] = [0x200b, 0x2060, 0xfeff, 0x200d].map((c) =>
			String.fromCodePoint(c),
		);
		for (const mark of [zwsp, wj, bom, zwj]) {
			expect(h.rooms.join(id, `Owner${mark}`).label).toBe("Owner (guest)");
			expect(h.rooms.join(id, `Ow${mark}ner`).label).toBe("Owner (guest)");
		}
		expect(h.rooms.join(id, `Anna${zwsp}${wj}`).label).toBe("Anna");
		// a name of nothing but such characters is a default name
		expect(h.rooms.join(id, `${zwsp}${bom}`).label).toMatch(/^Guest /);
	});

	test("the words a room has for its owner and for oneself are no guest's name, however they are spaced", async () => {
		const { id } = await makeRoom();
		const [filler, blank, fullwidthO] = [0x3164, 0x2800, 0xff2f].map((c) =>
			String.fromCodePoint(c),
		);
		for (const name of [
			"You",
			"y o u",
			`Yo${filler}u`,
			"Du",
			"Besitzer",
			"besitzerin",
			"O wner",
			`${fullwidthO}wner`,
		]) {
			expect(h.rooms.join(id, name).label).toMatch(/ \(guest\)$/);
		}
		for (const name of [filler, `${blank}${blank}`, " \u0301 "]) {
			expect(h.rooms.join(id, name ?? "").label).toMatch(/^Guest \d+$/);
		}
		expect(h.rooms.join(id, "Youssef").label).toBe("Youssef");
		expect(h.rooms.join(id, "Dudu").label).toBe("Dudu");
	});

	test("the direct entries of a room that expired are forgotten", async () => {
		const { id } = await makeRoom({
			title: "Short",
			directAllowed: true,
			expiresDays: 1,
		});
		const anna = h.rooms.join(id, "Anna");
		const ben = h.rooms.join(id, "Ben");
		const l = listen(id, ben.id);
		h.rooms.announceDirect(id, anna.id, { to: ben.id, name: "a", size: 1 });
		l.stop();
		h.now.value += 2 * DAY;
		h.rooms.sweepPresence();
		// the map is private: a room that opens again cannot be made, so look at what a late owner's snapshot would carry
		const owner = h.rooms as unknown as { directs: Map<string, unknown> };
		expect(owner.directs.has(id)).toBe(false);
	});
});
