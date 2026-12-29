import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import {
	CHUNK_MAX_BYTES,
	DROP_GUEST_KEEP_DAYS,
	type DropLinkView,
	type DropOrigin,
	type DropRoomView,
	type DropSettings,
	NeoError,
	RoomDirectBody,
	type RoomEvent,
	type RoomMember,
	RoomSignalBody,
	shownName,
	TEXT_MAX_BYTES,
	UploadBeginInput,
} from "@neo/shared";
import fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import { z } from "zod";
import { writeAudit } from "../auth/audit.js";
import { RateLimiter } from "../auth/ratelimit.js";
import type { Db } from "../db/open.js";
import { listenOnSocket } from "../desktop/listener.js";
import { parseRange } from "../files/preview.js";
import { contentDisposition } from "../files/routes.js";
import { DropError } from "./errors.js";
import {
	type GuestPreview,
	guestPreview,
	PREVIEW_HEAD_BYTES,
	rangeWithin,
} from "./guest-preview.js";
import {
	GRANT_HEADER,
	GRANT_TTL_MS,
	IP_HEADER,
	JoinBody,
	type JoinReply,
	type LinkView,
	limitKeyOf,
	NEUTRAL_BODY,
	PROBE_HEADER,
	ResolveBody,
	type ResolveReply,
	SHA_HEADER,
} from "./internal-protocol.js";
import { type DropLinks, linkUploadOwner } from "./links.js";
import { sanitiseName } from "./names.js";
import { type DropRooms, roomUploadOwner } from "./rooms.js";
import { Slots } from "./slots.js";
import type { DropStorage } from "./storage.js";
import type { DropUploads } from "./uploads.js";
import { liveItem } from "./view.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Answers that stay open as long as a guest likes, for one address and for all guests together. The guests of a venue share one
 * address, so an address gets more than the 50 people a room holds. The public service has connections for all of them and for
 * uploads beside them, and others for the pages.
 */
const TRANSFERS_PER_ADDRESS = 60;
const TRANSFERS_ALL = 200;
/** Previews one guest of a link has open at once, and all guests together. */
const VIEWS_PER_GUEST = 6;
const VIEWS_ALL = 24;
/** Whole rooms: each reads every file of the room. Open at once for one address and in all, and begun in 15 minutes. */
const ZIPS_PER_ADDRESS = 10;
const ZIPS_ALL = 24;
const ZIP_STARTS = 120;
/** A folder's file list in the answer of `/resolve`. */
const LIST_LIMIT = 500;
/** What may wait unread on a room stream before it is cut (a client that does not read). */
const EVENT_BACKLOG_BYTES = 4 * 1024 * 1024;

/**
 * What a grant says: it is for one link or one room (`i` is its id), until `e`. A room's grant may name a member (`m`): the one
 * `/room/join` made, which is who posts, uploads and signals with it.
 */
export interface Grant {
	k: "link" | "room";
	i: string;
	/** The member of a room the grant belongs to. */
	m?: string;
	/** Which password opened it (a keyed mark, `passwordMark`); left out when there was none. */
	p?: string;
	e: number;
}

/**
 * A mark for the password of a link or room, so that a grant ends when the password changes. Keyed: the guest who carries the
 * grant learns nothing of the password from it.
 */
function passwordMark(key: Buffer, stored: string | null): string | undefined {
	if (stored === null) return undefined;
	return createHmac("sha256", key)
		.update(`password:${stored}`)
		.digest("base64url")
		.slice(0, 22);
}

const b64 = (value: Buffer | string) =>
	Buffer.from(value).toString("base64url");

/** `<payload>.<mac>`: the payload is the JSON of the grant, the mac an HMAC-SHA256 of it. */
export function signGrant(key: Buffer, grant: Grant): string {
	const payload = b64(JSON.stringify(grant));
	return `${payload}.${b64(createHmac("sha256", key).update(payload).digest())}`;
}

/** The grant a value carries, or nothing when the mac is wrong, the value is malformed or it has expired. */
export function readGrant(
	key: Buffer,
	value: string | undefined,
	now: number,
): Grant | undefined {
	if (typeof value !== "string" || value.length > 600) return undefined;
	const parts = value.split(".");
	if (parts.length !== 2) return undefined;
	const [payload, mac] = parts as [string, string];
	const expected = createHmac("sha256", key).update(payload).digest();
	const given = Buffer.from(mac, "base64url");
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
		return undefined;
	}
	try {
		const grant = JSON.parse(
			Buffer.from(payload, "base64url").toString("utf8"),
		) as Partial<Grant>;
		if (
			(grant.k !== "link" && grant.k !== "room") ||
			typeof grant.i !== "string" ||
			typeof grant.e !== "number" ||
			grant.e <= now ||
			(grant.m !== undefined &&
				(grant.k !== "room" || typeof grant.m !== "string")) ||
			(grant.p !== undefined && typeof grant.p !== "string")
		) {
			return undefined;
		}
		return {
			k: grant.k,
			i: grant.i,
			...(grant.m !== undefined ? { m: grant.m } : {}),
			...(grant.p !== undefined ? { p: grant.p } : {}),
			e: grant.e,
		};
	} catch {
		return undefined;
	}
}

export interface InternalApiDeps {
	db: Db;
	links: DropLinks;
	/** The rooms (D3). Without them every room route is the neutral 404. */
	rooms?: DropRooms;
	uploads: DropUploads;
	storage: DropStorage;
	settings: () => DropSettings;
	/** The disk with Drop's files is away: every guest gets the neutral answer, which says nothing of a disk. */
	away?: () => boolean;
	clock: () => number;
	/** The key grants are signed with. Default: random bytes made now, kept in memory only (a restart ends every grant). */
	key?: Buffer;
	/** How often an open room stream says it is alive and checks that its room is still open (default 15 s). */
	keepaliveMs?: number;
	/** The joins per address and room: 60 in 15 minutes, above the 50 a room holds, so a venue's guests behind one address fit (tests give a smaller one). */
	joinLimiter?: RateLimiter;
}

const IdParams = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const OffsetQuery = z.object({ offset: z.coerce.number().int().min(0) });

const neutral = (reply: FastifyReply) => reply.code(404).send(NEUTRAL_BODY);

/** A chunk is raw bytes: any body (a length, or chunked encoding) must say so. */
function chunkTypeWrong(request: FastifyRequest): boolean {
	const hasBody =
		request.headers["transfer-encoding"] !== undefined ||
		(request.headers["content-length"] ?? "0") !== "0";
	return (
		hasBody &&
		!String(request.headers["content-type"] ?? "").startsWith(
			"application/octet-stream",
		)
	);
}

function failure(reply: FastifyReply, error: unknown) {
	if (error instanceof DropError) {
		return reply
			.code(error.status)
			.send({ error: error.message, reason: error.reason, ...error.extra });
	}
	// the sentence names the share or the disk: it is the owner's
	if (error instanceof NeoError && error.code === "UNAVAILABLE")
		return neutral(reply);
	throw error;
}

/**
 * The second listener of neo: a unix socket the public service (neo-drop-public) talks to. It carries no panel session. A guest's
 * access is a grant `/resolve` signed (a link, for 12 hours); every route but `/config` and `/resolve` needs it, and checks that
 * the link is still active. Everything that is not available - an unknown or bad grant, a link of another kind, an item of
 * another link, an unknown route - is the same 404 with the same body, so nothing says which it was.
 */
export function createInternalApi(deps: InternalApiDeps): FastifyInstance {
	const key = deps.key ?? randomBytes(32);
	const joinLimiter = deps.joinLimiter ?? new RateLimiter(60, 15 * 60 * 1000);
	const app = fastify({
		logger: false,
		// A request that does not finish (slow body) is dropped by the server.
		requestTimeout: 15 * 60 * 1000,
		bodyLimit: 4096,
	});
	app.setNotFoundHandler((_request, reply) => neutral(reply));
	/** The room streams that are open: closing the app ends them (a stream is a request that never finishes by itself). */
	const streams = new Set<() => void>();
	app.addHook("onClose", async () => {
		for (const end of [...streams]) end();
	});
	app.setErrorHandler((error: { statusCode?: number }, _request, reply) => {
		if (error instanceof NeoError && error.code === "UNAVAILABLE")
			return neutral(reply);
		const status =
			typeof error.statusCode === "number" && error.statusCode >= 400
				? error.statusCode
				: 500;
		// Nothing of the input is echoed back.
		reply
			.code(status === 404 ? 404 : Math.min(status, 500))
			.send(status === 404 ? NEUTRAL_BODY : { error: "Bad request" });
	});

	app.addHook("onRequest", async (request, reply) => {
		if (request.url !== "/config" && deps.away?.()) return neutral(reply);
	});

	app.get("/config", async () => ({
		hostname: deps.settings().publicHostname ?? null,
	}));

	app.post("/resolve", async (request, reply) => {
		const body = ResolveBody.safeParse(request.body);
		const ip = request.headers[IP_HEADER];
		if (!body.success || typeof ip !== "string" || isIP(ip) === 0) {
			return reply.code(400).send({ error: "Bad request" });
		}
		if (body.data.kind === "room") {
			if (!deps.rooms) return neutral(reply);
			const found = await deps.rooms.resolve(
				body.data.token,
				body.data.password,
				ip,
			);
			if (found.ok === false) return neutral(reply);
			if (found.ok === "password") {
				const answer: ResolveReply = {
					state: "password",
					wrong: found.wrong === true,
				};
				return reply.header("cache-control", "no-store").send(answer);
			}
			const answer: ResolveReply = {
				state: "ok",
				grant: signGrant(key, {
					k: "room",
					i: found.room.id,
					p: passwordMark(key, found.password),
					e: deps.clock() + GRANT_TTL_MS,
				}),
				view: roomViewOf(found.room),
			};
			return reply.header("cache-control", "no-store").send(answer);
		}
		const result = await deps.links.resolve(
			body.data.token,
			body.data.password,
			ip,
		);
		if (result.ok === false) return neutral(reply);
		if (result.ok === "password") {
			const answer: ResolveReply = {
				state: "password",
				wrong: result.wrong === true,
			};
			return reply.header("cache-control", "no-store").send(answer);
		}
		const view = await viewOf(result.link);
		if (!view) return neutral(reply);
		const answer: ResolveReply = {
			state: "ok",
			grant: signGrant(key, {
				k: "link",
				i: result.link.id,
				p: passwordMark(key, result.password),
				e: deps.clock() + GRANT_TTL_MS,
			}),
			view,
		};
		return reply.header("cache-control", "no-store").send(answer);
	});

	/** What the page can show of a link's file, with its size; a file that cannot be read has no preview. */
	async function previewOf(
		relPath: string,
	): Promise<(GuestPreview & { size: number }) | undefined> {
		try {
			const { head, size } = await deps.storage.headOf(
				relPath,
				PREVIEW_HEAD_BYTES,
			);
			const preview = guestPreview(head, size);
			return preview && { ...preview, size };
		} catch (error) {
			if (error instanceof DropError) return undefined;
			throw error;
		}
	}

	/** What a guest sees of a link. A download link whose item is gone has no view. */
	async function viewOf(link: DropLinkView): Promise<LinkView | undefined> {
		if (link.kind === "upload") {
			const cap = link.capBytes ?? deps.settings().defaultCapBytes;
			return {
				kind: "upload",
				title: link.title,
				expiresAt: link.expiresAt,
				remainingBytes: Math.max(0, cap - link.usedBytes),
			};
		}
		if (link.uploading) {
			return {
				kind: "pending",
				title: link.title,
				expiresAt: link.expiresAt,
			};
		}
		const row = link.itemId ? liveItem(deps.db, link.itemId) : undefined;
		if (!row || row.kind === "text" || row.relPath === null) return undefined;
		const listed =
			row.kind === "folder"
				? await deps.storage.listFiles(row.relPath, LIST_LIMIT)
				: undefined;
		const preview =
			row.kind === "folder" ? undefined : await previewOf(row.relPath);
		return {
			kind: "download",
			title: link.title,
			expiresAt: link.expiresAt,
			item: {
				id: row.id,
				name: shownName(row.name),
				kind: row.kind as "file" | "folder" | "image",
				size: row.size,
				files: (listed?.files ?? []).map((file) => ({
					...file,
					path: shownName(file.path),
				})),
				moreFiles: listed ? Math.max(0, listed.total - listed.files.length) : 0,
				...(preview ? { preview: preview.kind } : {}),
			},
		};
	}

	/** What a room page needs before the guest has a name: the title, what is left of the cap, whether direct mode is on. */
	function roomViewOf(room: DropRoomView): LinkView {
		return {
			kind: "room",
			title: room.title,
			expiresAt: room.expiresAt,
			remainingBytes: Math.max(0, room.capBytes - room.usedBytes),
			directAllowed: room.directAllowed,
		};
	}

	/** Who a request is for: a link that is active, or a room that is active (and the member the grant names). */
	type Principal =
		| { kind: "link"; link: DropLinkView }
		| {
				kind: "room";
				room: DropRoomView;
				member?: RoomMember;
				/** When the grant ends: a member grant ends with the grant it replaces, not later. */
				until: number;
				/** The password mark of the grant, carried into the member grant. */
				mark?: string;
		  };
	/** Who may upload and how: its owner string (the rows that hold its room), the cap check, and what its items say of their origin. */
	interface Uploader {
		owner: string;
		/** Which guest it is, for "one upload at a time": the way in they were given, or their place in the room. */
		holder: string;
		admit: (size: number) => void;
		origin: DropOrigin;
	}

	// Everything below needs a grant for a link or a room that is still active.
	void app.register(async (scope) => {
		scope.addContentTypeParser(
			"application/octet-stream",
			(_request, payload, done) => done(null, payload),
		);
		const principals = new WeakMap<object, Principal>();
		scope.addHook("onRequest", async (request, reply) => {
			const header = request.headers[GRANT_HEADER];
			const now = deps.clock();
			const grant = readGrant(
				key,
				typeof header === "string" ? header : undefined,
				now,
			);
			let principal: Principal | undefined;
			if (grant?.k === "link") {
				const link = deps.links.get(grant.i);
				if (
					link?.state === "active" &&
					link.expiresAt > now &&
					link.revokedAt === null &&
					grant.p === passwordMark(key, deps.links.passwordOf(grant.i))
				) {
					principal = { kind: "link", link };
				}
			} else if (grant?.k === "room" && deps.rooms) {
				const room = deps.rooms.active(grant.i);
				const member =
					grant.m === undefined
						? undefined
						: deps.rooms.member(grant.i, grant.m);
				// A grant that names a member the room no longer knows is no grant.
				if (
					room &&
					(grant.m === undefined || member) &&
					grant.p === passwordMark(key, deps.rooms.passwordOf(grant.i))
				) {
					principal = {
						kind: "room",
						room,
						until: grant.e,
						mark: grant.p,
						...(member ? { member } : {}),
					};
				}
			}
			if (!principal) {
				reply.header("connection", "close");
				return neutral(reply);
			}
			principals.set(request, principal);
		});
		const principalOf = (request: FastifyRequest) =>
			principals.get(request) as Principal;
		/** What the grant's link shows now: for a guest who waits for its file, without the password again. */
		scope.get("/link", async (request, reply) => {
			const principal = principalOf(request);
			if (principal.kind !== "link") return neutral(reply);
			const view = await viewOf(principal.link);
			if (!view) return neutral(reply);
			deps.links.looked(principal.link.id);
			return view;
		});
		/** The uploader a request is: an upload-only link, or a member of a room. Anything else is the neutral answer. */
		const uploaderOf = (
			request: FastifyRequest,
			reply: FastifyReply,
		): Uploader | undefined => {
			const who = principalOf(request);
			if (who.kind === "link") {
				const link = who.link;
				if (link.kind !== "upload") {
					neutral(reply);
					return undefined;
				}
				const title = link.title.trim();
				return {
					owner: linkUploadOwner(link.id),
					holder: String(request.headers[GRANT_HEADER]),
					admit: (size) => {
						if (!deps.links.hasRoom(link.id, size)) {
							throw new DropError("quota", "That is more than this link takes");
						}
					},
					origin: {
						by: "guest",
						linkId: link.id,
						...(title === "" ? {} : { label: title.slice(0, 80) }),
					},
				};
			}
			if (!who.member || !deps.rooms) {
				neutral(reply);
				return undefined;
			}
			const { room, member } = who;
			const rooms = deps.rooms;
			return {
				owner: roomUploadOwner(room.id),
				holder: `member:${member.id}`,
				admit: (size) => {
					if (!rooms.hasRoom(room.id, size)) {
						throw new DropError("quota", "That is more than this room takes");
					}
				},
				origin: { by: "guest", roomId: room.id, label: member.label },
			};
		};

		scope.post(
			"/upload/begin",
			{ bodyLimit: 1024 * 1024 },
			async (request, reply) => {
				const up = uploaderOf(request, reply);
				if (!up) return reply;
				const body = UploadBeginInput.safeParse(request.body);
				if (!body.success)
					return reply.code(400).send({ error: "Bad request" });
				try {
					await deps.uploads.releaseIdle(up.owner, up.holder);
					// The room is the row of the upload: the cap is checked in the step that inserts it, and the row (not a map
					// in memory) is what holds the room until the upload is committed, aborted or swept.
					return await deps.uploads.begin(
						up.owner,
						body.data,
						"guest",
						() => up.admit(body.data.size),
						up.holder,
					);
				} catch (error) {
					return failure(reply, error);
				}
			},
		);

		scope.put(
			"/upload/:id/chunk",
			{
				bodyLimit: CHUNK_MAX_BYTES + 1024,
				// Before the body is parsed: Fastify's own parsers would buffer a text or JSON body first.
				onRequest: async (request, reply) => {
					if (chunkTypeWrong(request)) {
						reply.header("connection", "close");
						return reply
							.code(415)
							.send({ error: "A chunk is sent as application/octet-stream" });
					}
				},
			},
			async (request, reply) => {
				const up = uploaderOf(request, reply);
				if (!up) return reply;
				const params = IdParams.safeParse(request.params);
				const query = OffsetQuery.safeParse(request.query);
				const sha = request.headers[SHA_HEADER];
				const refuse = (status: number, error: string) => {
					request.raw.resume();
					reply.header("connection", "close");
					return reply.code(status).send({ error });
				};
				if (!params.success || !query.success || typeof sha !== "string") {
					return refuse(400, "Bad request");
				}
				if (Number(request.headers["content-length"] ?? 0) > CHUNK_MAX_BYTES) {
					return refuse(413, "That chunk is larger than 50 MiB");
				}
				const hasBody =
					request.headers["transfer-encoding"] !== undefined ||
					(request.headers["content-length"] ?? "0") !== "0";
				const body = (request.body as Readable | undefined) ?? [];
				if (hasBody && typeof (body as Readable).pipe !== "function") {
					return refuse(415, "A chunk is sent as application/octet-stream");
				}
				try {
					return await deps.uploads.chunk(
						params.data.id,
						up.owner,
						query.data.offset,
						body as AsyncIterable<Uint8Array>,
						sha,
					);
				} catch (error) {
					request.raw.resume();
					reply.header("connection", "close");
					return failure(reply, error);
				}
			},
		);

		scope.post("/upload/:id/commit", async (request, reply) => {
			const up = uploaderOf(request, reply);
			if (!up) return reply;
			const params = IdParams.safeParse(request.params);
			if (!params.success)
				return reply.code(400).send({ error: "Bad request" });
			const id = params.data.id;
			try {
				const result = await deps.uploads.commitInBackground(
					id,
					up.owner,
					up.origin,
					deps.clock() + DROP_GUEST_KEEP_DAYS * DAY_MS,
				);
				if (result.state === "committing") {
					return reply.code(202).send({ state: "committing" });
				}
				return { state: "done" };
			} catch (error) {
				return failure(reply, error);
			}
		});

		scope.get("/upload/:id/status", async (request, reply) => {
			const up = uploaderOf(request, reply);
			if (!up) return reply;
			const params = IdParams.safeParse(request.params);
			if (!params.success)
				return reply.code(400).send({ error: "Bad request" });
			try {
				const status = deps.uploads.status(params.data.id, up.owner);
				// A guest is told how far it is, never about the item.
				return reply
					.header("cache-control", "no-store")
					.send(
						status.state === "done"
							? { state: "done" }
							: status.state === "failed"
								? { state: "failed", error: status.error }
								: status,
					);
			} catch (error) {
				return failure(reply, error);
			}
		});

		scope.post("/upload/:id/abort", async (request, reply) => {
			const up = uploaderOf(request, reply);
			if (!up) return reply;
			const params = IdParams.safeParse(request.params);
			if (!params.success)
				return reply.code(400).send({ error: "Bad request" });
			const id = params.data.id;
			try {
				await deps.uploads.abort(id, up.owner);
				return { ok: true };
			} catch (error) {
				return failure(reply, error);
			}
		});

		const transfers = new Slots(TRANSFERS_PER_ADDRESS, TRANSFERS_ALL);
		const addressOf = (request: FastifyRequest) => {
			const ip = request.headers[IP_HEADER];
			return limitKeyOf(typeof ip === "string" ? ip : "");
		};
		const tooMany = (reply: FastifyReply) =>
			reply.code(429).send({ error: "Too many downloads at once" });

		const download =
			(zip: boolean) =>
			async (request: FastifyRequest, reply: FastifyReply) => {
				const who = principalOf(request);
				const params = IdParams.safeParse(request.params);
				// A link hands out its own item; a room hands out the items that belong to it, and no other.
				const allowed =
					params.success &&
					(who.kind === "link"
						? who.link.kind === "download" && who.link.itemId === params.data.id
						: deps.rooms?.holds(who.room.id, params.data.id) === true);
				if (!params.success || !allowed) return neutral(reply);
				const row = liveItem(deps.db, params.data.id);
				if (!row || row.kind === "text" || row.relPath === null) {
					return neutral(reply);
				}
				if ((row.kind === "folder") !== zip) return neutral(reply);
				if (!transfers.hold(addressOf(request), reply.raw))
					return tooMany(reply);
				const secure = (r: FastifyReply) =>
					r
						.header("x-content-type-options", "nosniff")
						.header("content-security-policy", "default-src 'none'")
						.header("cache-control", "no-store")
						.header("referrer-policy", "no-referrer");
				// A link's download counts once all of it has left neo: not when the guest breaks off, not for a probe.
				const countWhenSent = () => {
					if (who.kind !== "link" || request.headers[PROBE_HEADER]) return;
					reply.raw.once("finish", () => deps.links.downloaded(who.link.id));
				};
				try {
					if (zip) {
						const made = await deps.storage.zipStream(row.relPath, row.name);
						reply.raw.once("close", () => made.stream.destroy());
						countWhenSent();
						return secure(reply)
							.header("content-type", "application/zip")
							.header("content-length", String(made.size))
							.header(
								"content-disposition",
								contentDisposition(`${row.name}.zip`),
							)
							.send(made.stream);
					}
					const file = await deps.storage.openRead(row.relPath);
					reply.raw.once("close", () => file.stream.destroy());
					countWhenSent();
					return secure(reply)
						.header("content-type", "application/octet-stream")
						.header("content-length", String(file.size))
						.header("content-disposition", contentDisposition(row.name))
						.send(file.stream);
				} catch (error) {
					// A file that is gone is as unavailable as an item that is gone.
					if (error instanceof DropError && error.reason === "not-found") {
						return neutral(reply);
					}
					return failure(reply, error);
				}
			};
		/**
		 * The picture or video of a link's page. Never of a room: what a guest sent there is not shown by neod's page. A player
		 * keeps requests open as long as it likes, so a guest has a few at a time, and all guests together leave room for others.
		 */
		const views = new Slots(VIEWS_PER_GUEST, VIEWS_ALL);
		scope.get("/item/:id/view", async (request, reply) => {
			const who = principalOf(request);
			const params = IdParams.safeParse(request.params);
			if (
				!params.success ||
				who.kind !== "link" ||
				who.link.kind !== "download" ||
				who.link.itemId !== params.data.id
			)
				return neutral(reply);
			const row = liveItem(deps.db, params.data.id);
			if (
				!row ||
				row.kind === "text" ||
				row.kind === "folder" ||
				row.relPath === null
			)
				return neutral(reply);
			if (!views.hold(`${who.link.id}|${addressOf(request)}`, reply.raw))
				return tooMany(reply);
			try {
				const preview = await previewOf(row.relPath);
				if (!preview) return neutral(reply);
				const range = rangeWithin(
					parseRange(request.headers.range),
					preview.size,
				);
				if (range === null)
					return reply
						.code(416)
						.header("content-range", `bytes */${preview.size}`)
						.send({ error: "That range is not in the file" });
				const file = await deps.storage.openRead(row.relPath, range);
				if (reply.raw.destroyed) file.stream.destroy();
				reply.raw.once("close", () => file.stream.destroy());
				if (range)
					reply
						.code(206)
						.header(
							"content-range",
							`bytes ${range.start}-${range.end}/${preview.size}`,
						);
				return reply
					.header("accept-ranges", "bytes")
					.header("x-content-type-options", "nosniff")
					.header("content-security-policy", "default-src 'none'; sandbox")
					.header("cross-origin-resource-policy", "same-origin")
					.header("cache-control", "no-store")
					.header("referrer-policy", "no-referrer")
					.header("content-type", preview.contentType)
					.header(
						"content-length",
						String(range ? range.end - range.start + 1 : preview.size),
					)
					.header("content-disposition", contentDisposition(row.name, "inline"))
					.send(file.stream);
			} catch (error) {
				if (error instanceof DropError && error.reason === "not-found")
					return neutral(reply);
				return failure(reply, error);
			}
		});
		scope.get("/item/:id/content", download(false));
		scope.get("/item/:id/zip", download(true));

		// ---- Rooms (D3) -----------------------------------------------------------------------------------------------
		// A grant for a room (no member yet) may read the room's view and join. Everything that acts in the room needs the
		// grant of a member, which only `/room/join` makes.

		/** The room of a request; with `member` set, only a grant that names a member counts. Anything else is the neutral answer. */
		const roomOf = (
			request: FastifyRequest,
			reply: FastifyReply,
			needMember: boolean,
		) => {
			const who = principalOf(request);
			if (who.kind !== "room" || !deps.rooms || (needMember && !who.member)) {
				neutral(reply);
				return undefined;
			}
			return {
				rooms: deps.rooms,
				room: who.room,
				member: who.member,
				until: who.until,
				mark: who.mark,
			};
		};

		scope.get("/room/view", async (request, reply) => {
			const found = roomOf(request, reply, false);
			if (!found) return reply;
			return reply
				.header("cache-control", "no-store")
				.send({ view: roomViewOf(found.room) });
		});

		// A whole room reads every file of it: one at a time for each guest, and not over and over from one address.
		const zipping = new Slots(1, ZIPS_ALL);
		const zipsFrom = new Slots(ZIPS_PER_ADDRESS, ZIPS_ALL);
		const zipStarts = new RateLimiter(ZIP_STARTS);
		scope.get("/room/zip", async (request, reply) => {
			const found = roomOf(request, reply, true);
			if (!found?.member) return reply;
			const files = found.rooms.files(found.room.id);
			if (files.length === 0) return neutral(reply);
			const address = addressOf(request);
			const now = deps.clock();
			if (
				zipStarts.blocked(address, now) ||
				!zipping.hold(found.member.id, reply.raw) ||
				!zipsFrom.hold(address, reply.raw) ||
				!transfers.hold(address, reply.raw)
			)
				return tooMany(reply);
			zipStarts.fail(address, now);
			try {
				const made = await deps.storage.zipItems(files);
				// the guest may have left while the files were looked up
				if (reply.raw.destroyed) made.stream.destroy();
				reply.raw.once("close", () => made.stream.destroy());
				return reply
					.header("x-content-type-options", "nosniff")
					.header("content-security-policy", "default-src 'none'")
					.header("cache-control", "no-store")
					.header("referrer-policy", "no-referrer")
					.header("content-type", "application/zip")
					.header("content-length", String(made.size))
					.header(
						"content-disposition",
						contentDisposition(`${sanitiseName(found.room.title)}.zip`),
					)
					.send(made.stream);
			} catch (error) {
				return failure(reply, error);
			}
		});

		scope.post("/room/join", { bodyLimit: 2048 }, async (request, reply) => {
			const found = roomOf(request, reply, false);
			if (!found) return reply;
			const body = JoinBody.safeParse(request.body ?? {});
			if (!body.success) return reply.code(400).send({ error: "Bad request" });
			const ip = request.headers[IP_HEADER];
			// Every join counts, whatever came of it: a page that opens and closes in a loop cannot keep a room full or fill the
			// audit log. An IPv6 guest has a whole /64: the limit counts the /64.
			const tries = joinLimiter.take(
				`${limitKeyOf(typeof ip === "string" ? ip : "")}|${found.room.id}`,
				deps.clock(),
			);
			if (tries === 0) {
				return reply.code(429).send({
					error: "Too many tries. Wait a few minutes and try again.",
				});
			}
			try {
				const member = found.rooms.join(found.room.id, body.data.label);
				writeAudit(deps.db, deps.clock(), {
					actor: "guest",
					action: "drop.room.join",
					target: `room ${found.room.title}`,
					ip: typeof ip === "string" ? ip : undefined,
					detail: { roomId: found.room.id, memberId: member.id },
				});
				const answer: JoinReply = {
					member,
					// The member's grant ends when the one it replaces would have: joining again does not extend a password's 12 hours.
					grant: signGrant(key, {
						k: "room",
						i: found.room.id,
						m: member.id,
						p: found.mark,
						e: found.until,
					}),
				};
				return reply.header("cache-control", "no-store").send(answer);
			} catch (error) {
				return failure(reply, error);
			}
		});

		scope.post(
			"/room/post",
			// A text of 64 KiB may be six times that once escaped as JSON
			{ bodyLimit: TEXT_MAX_BYTES * 8 },
			async (request, reply) => {
				const found = roomOf(request, reply, true);
				if (!found?.member) return reply;
				const body = z
					.strictObject({ text: z.string().min(1) })
					.safeParse(request.body);
				if (!body.success)
					return reply.code(400).send({ error: "Bad request" });
				try {
					await deps.uploads.releaseIdle(roomUploadOwner(found.room.id));
					const item = await found.rooms.post(
						found.room.id,
						found.member.id,
						body.data.text,
					);
					return reply.send({ id: item.id });
				} catch (error) {
					return failure(reply, error);
				}
			},
		);

		scope.post("/room/presence", async (request, reply) => {
			const found = roomOf(request, reply, true);
			if (!found?.member) return reply;
			// A member the room has forgotten is no member: the same neutral answer as any other bad grant.
			if (!found.rooms.heartbeat(found.room.id, found.member.id)) {
				return neutral(reply);
			}
			return { ok: true };
		});

		scope.post(
			"/room/signal",
			{ bodyLimit: 64 * 1024 },
			async (request, reply) => {
				const found = roomOf(request, reply, true);
				if (!found?.member) return reply;
				const body = RoomSignalBody.safeParse(request.body);
				if (!body.success)
					return reply.code(400).send({ error: "Bad request" });
				try {
					found.rooms.signal(
						found.room.id,
						found.member.id,
						body.data.to,
						body.data.data,
					);
					return { ok: true };
				} catch (error) {
					return failure(reply, error);
				}
			},
		);

		scope.post("/room/direct", { bodyLimit: 4096 }, async (request, reply) => {
			const found = roomOf(request, reply, true);
			if (!found?.member) return reply;
			const body = RoomDirectBody.safeParse(request.body);
			if (!body.success) return reply.code(400).send({ error: "Bad request" });
			try {
				found.rooms.announceDirect(found.room.id, found.member.id, body.data);
				return { ok: true };
			} catch (error) {
				return failure(reply, error);
			}
		});

		/**
		 * The live feed of a room as server-sent events: `snapshot` first (the items, who is here, the direct entries), then
		 * `item`, `removed`, `presence`, `direct`, `signal` (only the ones for this member) and `closed`, after which the stream
		 * ends. The member is present while the stream is open. A stream that has nobody reading it (a slow client) is cut.
		 */
		scope.get("/room/events", (request, reply) => {
			const found = roomOf(request, reply, true);
			if (!found?.member) return reply;
			const { rooms, room, member } = found;
			// Too many pages open for this member or this room: refused before anything is sent (the page tries again later).
			if (rooms.streamRefused(room.id, member.id)) {
				return reply
					.code(429)
					.header("cache-control", "no-store")
					.send({ error: "Too many pages are open." });
			}
			reply.hijack();
			const res = reply.raw;
			res.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-store",
				"x-accel-buffering": "no",
			});
			let stop = () => {};
			let timer: ReturnType<typeof setInterval> | undefined;
			let over = false;
			const end = () => {
				if (over) return;
				over = true;
				if (timer) clearInterval(timer);
				try {
					stop();
				} catch {
					// the room service is gone (the app is closing): nothing is left to tell
				}
				streams.delete(end);
				if (!res.writableEnded) res.end();
			};
			const send = (event: RoomEvent) => {
				if (over || res.destroyed) return;
				res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
				// Nobody reads: do not pile the room's events up in memory.
				if (res.writableLength > EVENT_BACKLOG_BYTES) {
					res.destroy();
					end();
				} else if (event.type === "closed") {
					end();
				}
			};
			try {
				stop = rooms.subscribe(room.id, member.id, send, end);
			} catch {
				send({ type: "closed" });
				end();
				return reply;
			}
			timer = setInterval(() => {
				// The connection is gone and no `close` came: let go of the stream and its count.
				if (res.destroyed) {
					end();
					return;
				}
				// The room closed or ran out, or the member was forgotten: say so and end.
				if (!rooms.heartbeat(room.id, member.id)) {
					send({ type: "closed" });
					end();
					return;
				}
				res.write(": alive\n\n");
			}, deps.keepaliveMs ?? 15_000);
			timer.unref();
			streams.add(end);
			request.raw.on("close", end);
			return reply;
		});
	});

	return app;
}

/**
 * Listens on the unix socket `path` with mode 0660. Its group is the folder's: the installer makes `/run/neo-drop` setgid
 * `neo-drop`, so the socket is the group's and the public service (which has that group) can reach it, nobody else.
 */
export const listenDropSocket = (app: FastifyInstance, path: string) =>
	listenOnSocket(app, path, 0o660);
