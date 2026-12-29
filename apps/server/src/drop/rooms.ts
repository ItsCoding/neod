import { randomBytes } from "node:crypto";
import {
	DROP_ENDED_KEEP_DAYS,
	DROP_GUEST_KEEP_DAYS,
	type DropItemView,
	type DropRoomCreated,
	DropRoomCreateInput,
	DropRoomUpdateInput,
	type DropRoomView,
	type DropSettings,
	LinkExpiryDays,
	LinkPassword,
	NeoError,
	OWNER_MEMBER,
	type RoomDirect,
	type RoomEvent,
	type RoomItem,
	RoomLabel,
	type RoomMember,
	SIGNAL_MAX_BYTES,
	shownName,
} from "@neo/shared";
import {
	and,
	asc,
	desc,
	eq,
	isNull,
	lt,
	ne,
	notInArray,
	sql,
} from "drizzle-orm";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { RateLimiter } from "../auth/ratelimit.js";
import type { Db } from "../db/open.js";
import {
	dropItem,
	dropRoom,
	dropRoomMember,
	dropUpload,
} from "../db/schema.js";
import { DropAddresses } from "./addresses.js";
import { DropError } from "./errors.js";
import type { DropEvents } from "./events.js";
import { limitKeyOf } from "./internal-protocol.js";
import { type DropItems, heldAfter } from "./items.js";
import { changeError, hashToken, newToken } from "./links.js";
import type { DropUploads } from "./uploads.js";
import { liveItem, toItemView } from "./view.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A member who has not been heard from for this long is gone (the page sends a heartbeat every 20 s). */
export const PRESENT_MS = 60_000;
/** The most members who can be in one room at once. */
export const MAX_PRESENT = 50;
/** The most items one feed shows (the newest). */
const FEED_LIMIT = 500;
/**
 * The most bytes of items a snapshot carries (as JSON): the newest items that fit. A feed of 64 KiB texts would otherwise make a
 * snapshot no page could take. The public service passes on events up to 2 MiB; the largest single event is a text of 64 KiB.
 */
export const SNAPSHOT_BYTES = 1024 * 1024;
/** The most room streams one member may have open at once (a page, and one that is dying after a change of network). */
export const MAX_STREAMS_PER_MEMBER = 3;
/** The most room streams one room may have open at once. */
export const MAX_STREAMS_PER_ROOM = 2 * MAX_PRESENT;
/** The most "sent directly" entries a room remembers. */
const DIRECT_LIMIT = 100;
/** A member's row is forgotten after a day without a sign of life. */
const MEMBER_FORGET_MS = DAY_MS;

/** The owner of the uploads guests make in a room (the rows that hold the room's cap). */
export const roomUploadOwner = (roomId: string): string => `room:${roomId}`;

type RoomRow = typeof dropRoom.$inferSelect;
type MemberRow = typeof dropRoomMember.$inferSelect;

/** Every failure of a lookup looks the same: unknown, expired, closed, a blocked address. */
export type RoomResolveResult =
	| { ok: false }
	| { ok: "password"; wrong?: true }
	/** `password`: the stored form of the one that was checked, or null. It is what a grant is tied to; it goes nowhere. */
	| { ok: true; room: DropRoomView; password: string | null };

const neutral = { ok: false } as const;
const newId = (): string => randomBytes(9).toString("base64url");

export interface DropRoomsDeps {
	db: Db;
	items: DropItems;
	uploads: DropUploads;
	events: DropEvents;
	settings: () => DropSettings;
	clock: () => number;
	/** The password tries per address, over all links and rooms: 5 in 15 minutes (the same limiter as the links'). */
	limiter?: RateLimiter;
	/** The password tries per address and room: 5 in 15 minutes. */
	roomLimiter?: RateLimiter;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	/** Where the addresses of open rooms are kept sealed; without it none can be shown again. */
	addresses?: DropAddresses;
	/** Whether something still needs a guest item (an open link, a waiting send): it stays when its room is removed. */
	keeps?: (itemId: string) => boolean;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters have no place in a name
const CONTROL = /[\u0000-\u001f\u007f]/g;

// Format characters (Unicode category Cf: bidi marks, embeddings, overrides and isolates, zero-width space, joiners, word
// joiner, byte order mark) are invisible or turn the text around them; they have no place in a name.
const FORMAT = /\p{Cf}/gu;

// What takes no room on a screen or is drawn as nothing: spaces, format characters, fillers, the empty braille pattern, and
// marks that have no letter to sit on.
const UNSEEN = /[\s\p{Cf}\p{Default_Ignorable_Code_Point}\p{M}\u2800]/gu;

// How a room names its owner and oneself, on the owner's page and on a guest's.
const TAKEN = new Set(["owner", "you", "besitzer", "besitzerin", "du"]);

/**
 * What a guest's page is called by: no control or direction characters, one space between words, at most 40 characters. A name
 * with nothing to see is no name. A guest who asks for a word of `TAKEN`, however it is written, is marked as a guest.
 */
function cleanLabel(label: string | undefined): string | undefined {
	if (label === undefined) return undefined;
	const plain = label
		.replace(CONTROL, " ")
		.replace(FORMAT, "")
		.replace(/\s+/g, " ");
	const parsed = RoomLabel.safeParse(
		Array.from(plain.trim()).slice(0, 40).join(""),
	);
	if (!parsed.success) return undefined;
	const seen = parsed.data.normalize("NFKC").replace(UNSEEN, "").toLowerCase();
	if (seen === "") return undefined;
	return TAKEN.has(seen) ? `${parsed.data} (guest)` : parsed.data;
}

/** What everybody in a room sees of an item. */
export function roomItemOf(view: DropItemView): RoomItem {
	const owner = view.origin.by === "owner";
	return {
		id: view.id,
		kind: view.kind,
		name: view.name,
		size: view.size,
		...(view.text !== undefined ? { text: view.text } : {}),
		by: view.origin.by,
		label: owner ? "Owner" : (view.origin.label ?? "Guest"),
		createdAt: view.createdAt,
		expiresAt: view.expiresAt,
		kept: view.kept,
		...(view.fileCount !== undefined ? { fileCount: view.fileCount } : {}),
	};
}

/**
 * The live rooms of Drop: a room is a public address (a hashed token, an optional password, an expiry, a size cap) where the
 * owner and any guests who open it see everything that is sent in it, in real time. Members join with a name, are present while
 * their page keeps in touch, and may signal each other for a direct (WebRTC) transfer when the room allows it.
 */
export class DropRooms {
	private readonly limiter: RateLimiter;
	private readonly roomLimiter: RateLimiter;
	/** How many panels of the owner watch each room (the owner is present while one does). */
	private readonly watchers = new Map<string, number>();
	/** "Sent directly" entries, newest last; in memory (nothing of them is stored). */
	private readonly directs = new Map<string, RoomDirect[]>();
	/** The member list each room last announced, to tell what changed when time passes. */
	private readonly announced = new Map<string, string>();
	/** How many streams each member has open (a member is present while one is), and how many each room has. */
	private readonly memberStreams = new Map<string, number>();
	private readonly roomStreams = new Map<string, number>();
	private readonly offs: (() => void)[] = [];
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly addresses: DropAddresses;
	/** Ended rooms whose removal failed and was said: said once, not every hour. */
	private readonly stuck = new Set<string>();

	constructor(private readonly deps: DropRoomsDeps) {
		this.limiter = deps.limiter ?? new RateLimiter(5, 15 * 60 * 1000);
		this.roomLimiter = deps.roomLimiter ?? new RateLimiter(5, 15 * 60 * 1000);
		this.addresses = deps.addresses ?? new DropAddresses(undefined);
		// An item of the history that belongs to a room is an item of that room's feed.
		const toRoom = (view: DropItemView) => {
			const roomId = view.origin.roomId;
			if (roomId) deps.events.emit("room.item", roomId, roomItemOf(view));
		};
		this.offs.push(
			deps.events.on("item.added", toRoom),
			deps.events.on("item.changed", toRoom),
			deps.events.on("item.removed", (id) => {
				// The row of a deleted item stays (marked), so its room is still known.
				const row = deps.db
					.select({ roomId: dropItem.originRoomId })
					.from(dropItem)
					.where(eq(dropItem.id, id))
					.get();
				if (row?.roomId) deps.events.emit("room.removed", row.roomId, id);
			}),
		);
	}

	/** Starts the check that tells a room when a member has gone quiet (every 15 s). */
	start(everyMs = 15_000): void {
		if (this.timer) return;
		this.timer = setInterval(() => this.sweepPresence(), everyMs);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		for (const off of this.offs.splice(0)) off();
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// The owner's side

	urlOf(token: string): string {
		const host = this.deps.settings().publicHostname;
		if (!host) throw hostnameMissing();
		return `https://${host}/r/${token}`;
	}

	/** Makes a room. The token is in the address of the answer and nowhere else: the row keeps its hash. */
	async create(input: DropRoomCreateInput): Promise<DropRoomCreated> {
		const parsed = DropRoomCreateInput.safeParse(input);
		if (!parsed.success) {
			throw new DropError("bad-input", "That room is not valid");
		}
		const options = parsed.data;
		if (
			options.expiresDays !== undefined &&
			!LinkExpiryDays.safeParse(options.expiresDays).success
		) {
			throw new DropError("bad-input", "A room lasts 1 to 30 days");
		}
		if (
			options.password !== undefined &&
			!LinkPassword.safeParse(options.password).success
		) {
			throw new DropError("bad-input", "A password has 12 to 512 characters");
		}
		const settings = this.deps.settings();
		if (!settings.publicHostname) throw hostnameMissing();
		const passwordHash =
			options.password === undefined
				? null
				: await hashPassword(options.password);
		// Checked, and below put into the room, with no `await` in between: nothing can change under it.
		const itemIds = options.itemIds ?? [];
		this.assertJoinable(itemIds);
		const now = this.deps.clock();
		const { token, hash } = newToken();
		const row: RoomRow = {
			id: newId(),
			tokenHash: hash,
			title: options.title,
			passwordHash,
			expiresAt:
				now + (options.expiresDays ?? settings.defaultExpiryDays) * DAY_MS,
			capBytes: options.capBytes ?? settings.defaultCapBytes,
			usedBytes: 0,
			directAllowed: options.directAllowed,
			closedAt: null,
			createdAt: now,
		};
		this.deps.db.transaction(() => {
			this.deps.db.insert(dropRoom).values(row).run();
			this.addresses.keep("room", row.id, token);
			for (const itemId of itemIds) {
				this.deps.db
					.update(dropItem)
					.set({ originRoomId: row.id })
					.where(eq(dropItem.id, itemId))
					.run();
			}
		});
		this.changed();
		for (const itemId of itemIds) this.deps.items.announce(itemId);
		return { room: this.view(row), url: this.urlOf(token) };
	}

	/**
	 * The items a new room may start with: the owner's own, still there, and in no room that is open. A guest's file is
	 * refused, kept or not, because the room would show who sent it to the new guests.
	 */
	private assertJoinable(itemIds: readonly string[]): void {
		if (new Set(itemIds).size !== itemIds.length) {
			throw new DropError("bad-input", "An item is in the list twice");
		}
		for (const id of itemIds) {
			const item = liveItem(this.deps.db, id);
			if (!item || item.hidden) {
				throw new DropError("not-found", "No such item");
			}
			if (item.originBy !== "owner") {
				throw new DropError(
					"bad-input",
					"A file a guest sent cannot go into a room",
				);
			}
			const other = item.originRoomId
				? this.rowOf(item.originRoomId)
				: undefined;
			if (other && this.isActive(other)) {
				throw new DropError("bad-input", "That is in another room");
			}
		}
	}

	list(): DropRoomView[] {
		return this.deps.db
			.select()
			.from(dropRoom)
			.orderBy(desc(dropRoom.createdAt), desc(dropRoom.id))
			.all()
			.map((row) => this.view(row));
	}

	get(id: string): DropRoomView | undefined {
		const row = this.rowOf(id);
		return row ? this.view(row) : undefined;
	}

	/** The room if it can still be used (not closed, not expired), else nothing. */
	active(id: string): DropRoomView | undefined {
		const row = this.rowOf(id);
		return row && this.isActive(row) ? this.view(row) : undefined;
	}

	/**
	 * Closes a room at once: its pages are told, its open uploads are dropped, and later calls are as unavailable as an unknown
	 * room. What guests sent stays (until the next clean-up, unless the owner keeps it). Closing again changes nothing.
	 */
	async close(id: string): Promise<DropRoomView> {
		const row = this.rowOf(id);
		if (!row) throw new DropError("not-found", "No such room");
		if (row.closedAt === null) {
			const now = this.deps.clock();
			this.deps.db
				.update(dropRoom)
				.set({ closedAt: now })
				.where(eq(dropRoom.id, id))
				.run();
			row.closedAt = now;
			this.addresses.forget("room", id);
			this.changed();
			this.directs.delete(id);
			this.announced.delete(id);
			this.deps.events.emit("room.closed", id);
			this.holdEnded(now, id);
			await this.deps.uploads.abortAll(roomUploadOwner(id));
		}
		return this.view(row);
	}

	/**
	 * Changes an open room. Its address stays. A changed password ends the streams of the guests who are in (their grants are
	 * tied to the old one); the owner's view stays.
	 */
	async update(input: DropRoomUpdateInput): Promise<DropRoomView> {
		const parsed = DropRoomUpdateInput.safeParse(input);
		if (!parsed.success) throw new DropError("bad-input", changeError(input));
		const { id, title, expiresDays, password, capBytes, directAllowed } =
			parsed.data;
		const passwordHash =
			typeof password === "string" ? await hashPassword(password) : password;
		// Read after the (slow) hashing: a room closed meanwhile stays closed.
		const row = this.rowOf(id);
		if (!row || !this.isActive(row)) {
			throw new DropError("not-found", "No such room");
		}
		const next: RoomRow = {
			...row,
			...(title !== undefined ? { title } : {}),
			...(expiresDays !== undefined
				? { expiresAt: this.deps.clock() + expiresDays * DAY_MS }
				: {}),
			...(passwordHash !== undefined ? { passwordHash } : {}),
			...(capBytes !== undefined ? { capBytes } : {}),
			...(directAllowed !== undefined ? { directAllowed } : {}),
		};
		this.deps.db.update(dropRoom).set(next).where(eq(dropRoom.id, id)).run();
		if (row.directAllowed !== next.directAllowed) {
			this.deps.events.emit(
				next.directAllowed ? "room.directOn" : "room.directOff",
				id,
			);
		}
		if (next.passwordHash !== row.passwordHash) {
			this.deps.events.emit("room.rekeyed", id);
			await this.deps.uploads.abortAll(roomUploadOwner(id));
		}
		this.changed();
		return this.view(next);
	}

	/** What a grant is tied to: the stored form of the password, which changes with every new one. */
	passwordOf(id: string): string | null {
		return this.rowOf(id)?.passwordHash ?? null;
	}

	/** The address of a room that is still open, for the owner who asks for it again. */
	address(id: string): { url: string } {
		const row = this.rowOf(id);
		if (!row || !this.isActive(row)) {
			throw new DropError("not-found", "No such room");
		}
		const token = this.addresses.token("room", id, row.tokenHash);
		if (!token) {
			throw new DropError(
				"not-found",
				"neod cannot show the address of this room",
			);
		}
		return { url: this.urlOf(token) };
	}

	/** Removes the kept addresses of rooms that are no longer open. */
	sweepAddresses(): number {
		return this.addresses.sweep("room", (id) => {
			const row = this.rowOf(id);
			return row !== undefined && this.isActive(row);
		});
	}

	private changed(): void {
		this.deps.events.emit("links");
	}

	/**
	 * Takes an ended room out of the list, with its members. What guests sent and nobody kept goes first: without the room
	 * nothing would tell the clean-up that it was a room's.
	 */
	async forget(id: string): Promise<void> {
		const row = this.rowOf(id);
		if (!row) throw new DropError("not-found", "No such room");
		if (this.isActive(row)) {
			throw new DropError("bad-input", "That room is still open");
		}
		await this.remove(id);
		this.changed();
	}

	/** Forgets the rooms that ended 30 days ago or longer. Returns how many went. */
	async forgetEnded(now: number): Promise<number> {
		const before = now - DROP_ENDED_KEEP_DAYS * DAY_MS;
		const old = this.deps.db
			.select({ id: dropRoom.id })
			.from(dropRoom)
			.where(
				sql`min(coalesce(${dropRoom.closedAt}, ${dropRoom.expiresAt}), ${dropRoom.expiresAt}) <= ${before}`,
			)
			.all();
		let gone = 0;
		for (const { id } of old) {
			// one room whose files cannot be removed must not keep the others
			try {
				await this.remove(id);
				this.stuck.delete(id);
				gone++;
			} catch {
				if (!this.stuck.has(id)) {
					this.deps.log?.("drop: an ended room could not be removed", {
						roomId: id,
					});
					this.stuck.add(id);
				}
			}
		}
		if (gone > 0) this.changed();
		return gone;
	}

	private async remove(id: string): Promise<void> {
		const guests = this.deps.db
			.select({ id: dropItem.id })
			.from(dropItem)
			.where(
				and(
					eq(dropItem.originRoomId, id),
					eq(dropItem.originBy, "guest"),
					eq(dropItem.kept, false),
					isNull(dropItem.deletedAt),
				),
			)
			.all();
		for (const item of guests) {
			if (!this.deps.keeps?.(item.id)) await this.deps.items.remove(item.id);
		}
		this.addresses.forget("room", id);
		this.directs.delete(id);
		this.announced.delete(id);
		this.deps.db
			.delete(dropRoomMember)
			.where(eq(dropRoomMember.roomId, id))
			.run();
		this.deps.db.delete(dropRoom).where(eq(dropRoom.id, id)).run();
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// The guest's side

	/**
	 * The lookup of the public service. An unknown, expired or closed room and an address that failed the password five times
	 * in 15 minutes all give the same `{ ok: false }`. A room with a password answers `{ ok: "password" }` until the right one
	 * comes. The tries are counted before the (slow) check, in one synchronous step, like a link's.
	 */
	async resolve(
		token: string,
		password: string | undefined,
		ip: string,
	): Promise<RoomResolveResult> {
		const row =
			typeof token === "string" && token.length > 0 && token.length <= 200
				? this.deps.db
						.select()
						.from(dropRoom)
						.where(eq(dropRoom.tokenHash, hashToken(token)))
						.get()
				: undefined;
		const now = this.deps.clock();
		if (!row || !this.isActive(row)) return neutral;
		if (row.passwordHash !== null) {
			const who = limitKeyOf(ip);
			if (
				this.limiter.blocked(who, now) ||
				this.roomLimiter.blocked(`${who}|${row.id}`, now)
			) {
				return neutral;
			}
			if (password === undefined || password === "") return { ok: "password" };
			const total = this.limiter.take(who, now);
			if (total === 0) return neutral;
			const onRoom = this.roomLimiter.take(`${who}|${row.id}`, now);
			if (onRoom === 0) {
				this.limiter.refund(who);
				return neutral;
			}
			if (!(await verifyPassword(row.passwordHash, password))) {
				this.deps.log?.("drop: a wrong room password", { roomId: row.id });
				const last =
					total >= this.limiter.max || onRoom >= this.roomLimiter.max;
				return last ? neutral : { ok: "password", wrong: true };
			}
			this.limiter.refund(who);
			this.roomLimiter.refund(`${who}|${row.id}`);
		}
		return { ok: true, room: this.view(row), password: row.passwordHash };
	}

	/** A guest comes in: a member with a name (a default "Guest n" when none is given). */
	join(roomId: string, label?: string): RoomMember {
		const room = this.rowOf(roomId);
		if (!room || !this.isActive(room)) {
			throw new DropError("not-found", "No such room");
		}
		const now = this.deps.clock();
		// Rows of people who left long ago are not kept for ever; one with a stream open is not gone.
		const streaming = [...this.memberStreams.keys()];
		this.deps.db
			.delete(dropRoomMember)
			.where(
				and(
					eq(dropRoomMember.roomId, roomId),
					lt(dropRoomMember.lastSeenAt, now - 10 * PRESENT_MS),
					streaming.length > 0
						? notInArray(dropRoomMember.id, streaming)
						: undefined,
				),
			)
			.run();
		if (this.liveMembers(roomId, now).length >= MAX_PRESENT) {
			throw new DropError("quota", "This room is full");
		}
		const count =
			this.deps.db
				.select({ n: sql<number>`count(*)` })
				.from(dropRoomMember)
				.where(eq(dropRoomMember.roomId, roomId))
				.get()?.n ?? 0;
		const row: MemberRow = {
			id: newId(),
			roomId,
			label: cleanLabel(label) ?? `Guest ${count + 1}`,
			joinedAt: now,
			lastSeenAt: now,
		};
		this.deps.db.insert(dropRoomMember).values(row).run();
		this.announce(roomId);
		return { id: row.id, label: row.label };
	}

	/** The member of a room, or nothing (the id of another room's member is nothing here). */
	member(roomId: string, memberId: string): RoomMember | undefined {
		const row = this.memberRow(roomId, memberId);
		return row ? { id: row.id, label: row.label } : undefined;
	}

	/** A sign of life from a member. A member who had gone quiet is back. */
	heartbeat(roomId: string, memberId: string): boolean {
		const row = this.memberRow(roomId, memberId);
		const room = this.rowOf(roomId);
		if (!row || !room || !this.isActive(room)) return false;
		const now = this.deps.clock();
		const wasGone = now - row.lastSeenAt >= PRESENT_MS;
		this.deps.db
			.update(dropRoomMember)
			.set({ lastSeenAt: now })
			.where(eq(dropRoomMember.id, memberId))
			.run();
		if (wasGone) this.announce(roomId);
		return true;
	}

	/**
	 * A member's last page went away: the member is gone from the list at once. The row stays for the grace the join's clean-up
	 * allows (a page that comes back finds it), so its last sign of life is moved back by a minute, not to the beginning of time.
	 * A member with another stream open has not left.
	 */
	private leave(roomId: string, memberId: string): void {
		if ((this.memberStreams.get(memberId) ?? 0) > 0) return;
		const row = this.memberRow(roomId, memberId);
		if (!row) return;
		this.deps.db
			.update(dropRoomMember)
			.set({
				lastSeenAt: Math.min(row.lastSeenAt, this.deps.clock() - PRESENT_MS),
			})
			.where(eq(dropRoomMember.id, memberId))
			.run();
		this.announce(roomId);
	}

	/** Whether a member's new stream would be one too many (for the member, or for the room). The owner's panels are not counted. */
	streamRefused(roomId: string, self: string): boolean {
		if (self === OWNER_MEMBER) return false;
		return (
			(this.memberStreams.get(self) ?? 0) >= MAX_STREAMS_PER_MEMBER ||
			(this.roomStreams.get(roomId) ?? 0) >= MAX_STREAMS_PER_ROOM
		);
	}

	/** Who is here: the guests whose last sign of life is under a minute old, and the owner while a panel watches. */
	presence(roomId: string): RoomMember[] {
		const members = this.liveMembers(roomId, this.deps.clock()).map((m) => ({
			id: m.id,
			label: m.label,
		}));
		return (this.watchers.get(roomId) ?? 0) > 0
			? [{ id: OWNER_MEMBER, label: "Owner" }, ...members]
			: members;
	}

	/**
	 * A text sent into the room by a guest (`who` is the member's id) or by the owner (`"owner"`, with the id of the owner's
	 * device). The owner's text is an item of the owner's history, kept, with a reference to the room; a guest's text expires
	 * after 7 days unless kept, and counts against the room's cap.
	 */
	async post(
		roomId: string,
		who: string,
		text: string,
		deviceId = "",
	): Promise<RoomItem> {
		const room = this.rowOf(roomId);
		if (!room || !this.isActive(room)) {
			throw new DropError("not-found", "No such room");
		}
		if (who === OWNER_MEMBER) {
			const view = await this.deps.items.addText(text, {
				by: "owner",
				deviceId,
				roomId,
			});
			return roomItemOf(view);
		}
		const member = this.memberRow(roomId, who);
		if (!member) throw new DropError("not-found", "No such member");
		const bytes = Buffer.byteLength(text, "utf8");
		// The cap is checked and the bytes are taken in one synchronous step (texts that arrive at once cannot share the last room).
		this.reserve(room, bytes);
		try {
			const view = await this.deps.items.addText(
				text,
				{ by: "guest", roomId, label: member.label },
				this.deps.clock() + DROP_GUEST_KEEP_DAYS * DAY_MS,
			);
			return roomItemOf(view);
		} catch (error) {
			this.unreserve(roomId, bytes);
			throw error;
		}
	}

	/** The room's items, oldest first, newest last: the guests' and the owner's. */
	feed(roomId: string): RoomItem[] {
		const rows = this.deps.db
			.select()
			.from(dropItem)
			.where(
				and(
					eq(dropItem.originRoomId, roomId),
					isNull(dropItem.deletedAt),
					eq(dropItem.hidden, false),
				),
			)
			// items made in the same millisecond keep the order they were made in (the row number), not a random id's
			.orderBy(desc(dropItem.createdAt), sql`rowid desc`)
			.limit(FEED_LIMIT)
			.all();
		return rows.reverse().map((row) => roomItemOf(toItemView(row)));
	}

	/** The files and folders of the room's feed, for "Download all". */
	files(roomId: string): { relPath: string; name: string; folder: boolean }[] {
		return this.deps.db
			.select()
			.from(dropItem)
			.where(
				and(
					eq(dropItem.originRoomId, roomId),
					isNull(dropItem.deletedAt),
					eq(dropItem.hidden, false),
				),
			)
			.orderBy(desc(dropItem.createdAt), sql`rowid desc`)
			.limit(FEED_LIMIT)
			.all()
			.reverse()
			.flatMap((row) =>
				row.kind === "text" || row.relPath === null
					? []
					: [
							{
								relPath: row.relPath,
								name: row.name,
								folder: row.kind === "folder",
							},
						],
			);
	}

	/** The feed a snapshot carries: the newest items that fit in `SNAPSHOT_BYTES`, oldest first. */
	private snapshotItems(roomId: string): RoomItem[] {
		const items = this.feed(roomId);
		let bytes = 0;
		let from = items.length;
		while (from > 0) {
			const item = items[from - 1] as RoomItem;
			bytes += Buffer.byteLength(JSON.stringify(item), "utf8");
			if (bytes > SNAPSHOT_BYTES) break;
			from--;
		}
		return items.slice(from);
	}

	/** Whether an item belongs to the room and may be shown to its members. */
	holds(roomId: string, itemId: string): boolean {
		const row = this.deps.db
			.select({ roomId: dropItem.originRoomId, deletedAt: dropItem.deletedAt })
			.from(dropItem)
			.where(eq(dropItem.id, itemId))
			.get();
		return row !== undefined && row.deletedAt === null && row.roomId === roomId;
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// The size cap

	/** What the room has taken of its cap: the bytes guests committed or sent as text, plus the open uploads' declared sizes. */
	private takenBytes(row: RoomRow): number {
		const open = this.deps.db
			.select({
				n: sql<number>`coalesce(sum(${dropUpload.declaredSize}), 0)`,
			})
			.from(dropUpload)
			.where(
				and(
					eq(dropUpload.owner, roomUploadOwner(row.id)),
					isNull(dropUpload.committedAt),
				),
			)
			.get();
		return row.usedBytes + (open?.n ?? 0);
	}

	/**
	 * Whether the room has room for `bytes` more. The socket API asks it inside `DropUploads.begin`, in the step that inserts
	 * the upload's row (no `await` between), so parallel begins cannot all see the same room.
	 */
	hasRoom(roomId: string, bytes: number): boolean {
		const row = this.rowOf(roomId);
		return row !== undefined && this.takenBytes(row) + bytes <= row.capBytes;
	}

	private reserve(row: RoomRow, bytes: number): void {
		if (!this.hasRoom(row.id, bytes)) {
			throw new DropError("quota", "That is more than this room takes");
		}
		this.deps.db
			.update(dropRoom)
			.set({ usedBytes: sql`${dropRoom.usedBytes} + ${bytes}` })
			.where(eq(dropRoom.id, row.id))
			.run();
	}

	private unreserve(roomId: string, bytes: number): void {
		this.deps.db
			.update(dropRoom)
			.set({ usedBytes: sql`max(0, ${dropRoom.usedBytes} - ${bytes})` })
			.where(eq(dropRoom.id, roomId))
			.run();
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// Live: the feed, presence and the signalling of direct mode

	/**
	 * Starts telling `listener` what happens in a room: first a snapshot (the feed, who is here, the direct entries), then every
	 * change. `self` is a member's id, or `OWNER_MEMBER` for a panel of the owner. A member who subscribes is present, and is
	 * gone when the subscription ends. Returns the way to stop. Throws when the room cannot be used. `dropped` is called for a
	 * guest whose way in no longer holds (the password changed): the stream must end, though the room is not closed.
	 */
	subscribe(
		roomId: string,
		self: string,
		listener: (event: RoomEvent) => void,
		dropped?: () => void,
	): () => void {
		const room = this.rowOf(roomId);
		if (!room || !this.isActive(room)) {
			throw new DropError("not-found", "No such room");
		}
		const isOwner = self === OWNER_MEMBER;
		if (isOwner) {
			this.watchers.set(roomId, (this.watchers.get(roomId) ?? 0) + 1);
			this.announce(roomId);
		} else {
			if (this.streamRefused(roomId, self)) {
				throw new DropError("quota", "Too many pages are open");
			}
			if (!this.heartbeat(roomId, self)) {
				throw new DropError("not-found", "No such member");
			}
			this.memberStreams.set(self, (this.memberStreams.get(self) ?? 0) + 1);
			this.roomStreams.set(roomId, (this.roomStreams.get(roomId) ?? 0) + 1);
		}
		const send = (event: RoomEvent) => {
			try {
				listener(event);
			} catch {
				// A broken listener must not break the room.
			}
		};
		send({
			type: "snapshot",
			items: this.snapshotItems(roomId),
			directs: [...(this.directs.get(roomId) ?? [])],
			members: this.presence(roomId),
			self,
		});
		const { events } = this.deps;
		const offs = [
			events.on("room.item", (id, item) => {
				if (id === roomId) send({ type: "item", item });
			}),
			events.on("room.removed", (id, itemId) => {
				if (id === roomId) send({ type: "removed", id: itemId });
			}),
			events.on("room.presence", (id, members) => {
				if (id === roomId) send({ type: "presence", members });
			}),
			events.on("room.direct", (id, direct) => {
				if (id === roomId) send({ type: "direct", direct });
			}),
			events.on("room.signal", (id, message) => {
				if (id === roomId && message.to === self) {
					send({ type: "signal", from: message.from, data: message.data });
				}
			}),
			events.on("room.closed", (id) => {
				if (id === roomId) send({ type: "closed" });
			}),
			events.on("room.directOff", (id) => {
				if (id === roomId) send({ type: "directOff" });
			}),
			events.on("room.directOn", (id) => {
				if (id === roomId) send({ type: "directOn" });
			}),
			events.on("room.rekeyed", (id) => {
				if (id === roomId && !isOwner) dropped?.();
			}),
		];
		let stopped = false;
		return () => {
			if (stopped) return;
			stopped = true;
			for (const off of offs) off();
			if (isOwner) {
				const left = (this.watchers.get(roomId) ?? 1) - 1;
				if (left > 0) this.watchers.set(roomId, left);
				else this.watchers.delete(roomId);
			} else {
				const mine = (this.memberStreams.get(self) ?? 1) - 1;
				if (mine > 0) this.memberStreams.set(self, mine);
				else this.memberStreams.delete(self);
				const inRoom = (this.roomStreams.get(roomId) ?? 1) - 1;
				if (inRoom > 0) this.roomStreams.set(roomId, inRoom);
				else this.roomStreams.delete(roomId);
				// Only the member's last stream makes the member leave.
				this.leave(roomId, self);
				return;
			}
			if (this.rowOf(roomId)) this.announce(roomId);
		};
	}

	/**
	 * Passes a signalling message (an offer, an answer or an ICE candidate, as text) from a member to another member of the SAME
	 * room, or to the owner. Only when the room allows direct transfers, only to someone who is here, and at most 16 KiB.
	 */
	signal(roomId: string, from: string, to: string, data: string): void {
		const room = this.rowOf(roomId);
		if (!room || !this.isActive(room)) {
			throw new DropError("not-found", "No such room");
		}
		if (!room.directAllowed) {
			throw new DropError(
				"forbidden",
				"This room does not allow direct transfers",
			);
		}
		if (Buffer.byteLength(data, "utf8") > SIGNAL_MAX_BYTES) {
			throw new DropError(
				"too-large",
				"A signalling message is at most 16 KiB",
			);
		}
		if (from === to || !this.isHere(roomId, to)) {
			throw new DropError("not-found", "No such member");
		}
		this.deps.events.emit("room.signal", roomId, { from, to, data });
	}

	/** "Sent directly": the sender says a file went to another member without the NUC. A name and a size, no file. */
	announceDirect(
		roomId: string,
		from: string,
		input: { to: string; name: string; size: number },
	): RoomDirect {
		const room = this.rowOf(roomId);
		if (!room || !this.isActive(room)) {
			throw new DropError("not-found", "No such room");
		}
		if (!room.directAllowed) {
			throw new DropError(
				"forbidden",
				"This room does not allow direct transfers",
			);
		}
		const labelOf = (id: string) =>
			id === OWNER_MEMBER ? "Owner" : this.memberRow(roomId, id)?.label;
		const fromLabel = labelOf(from);
		const toLabel = labelOf(input.to);
		if (!fromLabel || !toLabel) {
			throw new DropError("not-found", "No such member");
		}
		const direct: RoomDirect = {
			id: newId(),
			// Only what a feed line shows: control characters have no place in it.
			name: shownName(input.name.replace(CONTROL, " ").slice(0, 255)),
			size: input.size,
			from: fromLabel,
			to: toLabel,
			at: this.deps.clock(),
		};
		const list = this.directs.get(roomId) ?? [];
		list.push(direct);
		if (list.length > DIRECT_LIMIT) list.shift();
		this.directs.set(roomId, list);
		this.deps.events.emit("room.direct", roomId, direct);
		return direct;
	}

	private isHere(roomId: string, id: string): boolean {
		if (id === OWNER_MEMBER) return (this.watchers.get(roomId) ?? 0) > 0;
		return this.liveMembers(roomId, this.deps.clock()).some((m) => m.id === id);
	}

	/** Tells the room's pages who is here if that changed since the last time they were told. */
	private announce(roomId: string): void {
		const members = this.presence(roomId);
		const signature = JSON.stringify(members.map((m) => m.id));
		if (this.announced.get(roomId) === signature) return;
		this.announced.set(roomId, signature);
		this.deps.events.emit("room.presence", roomId, members);
	}

	/** Re-reads who is here in every room that has pages open, and tells them when somebody went quiet. */
	sweepPresence(): void {
		for (const roomId of [...this.announced.keys()]) {
			const row = this.rowOf(roomId);
			if (!row || !this.isActive(row)) {
				this.announced.delete(roomId);
				continue;
			}
			this.announce(roomId);
		}
		// A room that expires is not closed by anybody: its "sent directly" entries are forgotten here.
		for (const roomId of [...this.directs.keys()]) {
			const row = this.rowOf(roomId);
			if (!row || !this.isActive(row)) this.directs.delete(roomId);
		}
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// Clean-up

	/**
	 * What guests sent into a room stays for 7 days after the room ended (closed or run out), then goes like any guest item.
	 * Gives the items that were still there when their room ended that date; of one room, or of all.
	 */
	holdEnded(now: number, roomId?: string): void {
		const end = sql<number>`min(coalesce(${dropRoom.closedAt}, ${dropRoom.expiresAt}), ${dropRoom.expiresAt})`;
		const short = this.deps.db
			.select({ id: dropItem.id, end })
			.from(dropItem)
			.innerJoin(dropRoom, eq(dropRoom.id, dropItem.originRoomId))
			.where(
				and(
					heldAfter(end),
					roomId === undefined ? undefined : eq(dropRoom.id, roomId),
					sql`(${dropRoom.closedAt} is not null or ${dropRoom.expiresAt} <= ${now})`,
				),
			)
			.all();
		this.deps.items.hold(short);
	}

	/** Forgets the rows of members nobody has heard from for a day. Returns how many went. */
	async sweep(now: number): Promise<number> {
		return this.deps.db
			.delete(dropRoomMember)
			.where(lt(dropRoomMember.lastSeenAt, now - MEMBER_FORGET_MS))
			.run().changes;
	}

	/** The open room this item is in, if it is in one. */
	holding(itemId: string): { id: string; title: string }[] {
		const roomId = liveItem(this.deps.db, itemId)?.originRoomId;
		const row = roomId ? this.rowOf(roomId) : undefined;
		return row && this.isActive(row) ? [{ id: row.id, title: row.title }] : [];
	}

	// ---------------------------------------------------------------------------------------------------------------------

	private isActive(row: RoomRow): boolean {
		return row.closedAt === null && row.expiresAt > this.deps.clock();
	}

	private rowOf(id: string): RoomRow | undefined {
		return this.deps.db
			.select()
			.from(dropRoom)
			.where(eq(dropRoom.id, id))
			.get();
	}

	private memberRow(roomId: string, memberId: string): MemberRow | undefined {
		return this.deps.db
			.select()
			.from(dropRoomMember)
			.where(
				and(eq(dropRoomMember.id, memberId), eq(dropRoomMember.roomId, roomId)),
			)
			.get();
	}

	private liveMembers(roomId: string, now: number): MemberRow[] {
		return this.deps.db
			.select()
			.from(dropRoomMember)
			.where(eq(dropRoomMember.roomId, roomId))
			.orderBy(asc(dropRoomMember.joinedAt), sql`rowid`)
			.all()
			.filter((m) => now - m.lastSeenAt < PRESENT_MS);
	}

	private view(row: RoomRow): DropRoomView {
		const now = this.deps.clock();
		return {
			id: row.id,
			title: row.title,
			createdAt: row.createdAt,
			expiresAt: row.expiresAt,
			hasPassword: row.passwordHash !== null,
			capBytes: row.capBytes,
			usedBytes: this.takenBytes(row),
			files:
				this.deps.db
					.select({ n: sql<number>`count(*)` })
					.from(dropItem)
					.where(
						and(
							eq(dropItem.originRoomId, row.id),
							eq(dropItem.originBy, "guest"),
							isNull(dropItem.deletedAt),
						),
					)
					.get()?.n ?? 0,
			ownFiles:
				this.deps.db
					.select({ n: sql<number>`count(*)` })
					.from(dropItem)
					.where(
						and(
							eq(dropItem.originRoomId, row.id),
							eq(dropItem.originBy, "owner"),
							ne(dropItem.kind, "text"),
							isNull(dropItem.deletedAt),
						),
					)
					.get()?.n ?? 0,
			directAllowed: row.directAllowed,
			closedAt: row.closedAt,
			state:
				row.closedAt !== null
					? "closed"
					: row.expiresAt <= now
						? "expired"
						: "open",
			present: this.liveMembers(row.id, now).length,
			canCopy: this.isActive(row) && this.addresses.has("room", row.id),
		};
	}
}

const hostnameMissing = () =>
	new NeoError(
		"CONFLICT",
		"Publish a Drop hostname first (Drop settings, Public hostname)",
	);
