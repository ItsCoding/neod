import type { IncomingMessage } from "node:http";
import type { Readable } from "node:stream";
import {
	CHUNK_MAX_BYTES,
	type DropItemView,
	type UploadBeginInput,
} from "@neo/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { NetworkOfRequest } from "../access/network.js";
import { writeAudit } from "../auth/audit.js";
import type { Auth, Session } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import type { Db } from "../db/open.js";
import { contentDisposition } from "../files/routes.js";
import type { PanelPolicy } from "../panel-policy.js";
import type { DropDevices } from "./devices.js";
import { DropError } from "./errors.js";
import type { DropItems } from "./items.js";
import type { DropRooms } from "./rooms.js";
import type { DropStorage } from "./storage.js";
import { type DropUploads, OWNER_UPLOADS } from "./uploads.js";
import { liveItem } from "./view.js";

export const DROP_ROUTES = {
	BEGIN: "/api/drop/upload/begin",
	CHUNK: "/api/drop/upload/:id",
	COMMIT: "/api/drop/upload/:id/commit",
	STATUS: "/api/drop/upload/:id/status",
	ABORT: "/api/drop/upload/:id",
	CONTENT: "/api/drop/item/:id/content",
	ZIP: "/api/drop/item/:id/zip",
	RECEIVED_ZIP: "/api/drop/received/zip",
} as const;

export { OWNER_UPLOADS };

export interface DropRoutesDeps {
	networkOf: NetworkOfRequest;
	db: Db;
	clock: () => number;
	auth: Auth;
	csrf: Csrf;
	policy: PanelPolicy;
	/** The TCP peer of a request (tests replace it); never read from a header. */
	peerAddress?: (request: IncomingMessage) => string | undefined;
	uploads: DropUploads;
	storage: DropStorage;
	items: Pick<DropItems, "received">;
	devices: DropDevices;
	/** Rooms: a file the owner commits with `?room=<id>` is an item of that room (and of the owner's history). */
	rooms?: DropRooms;
}

type Decision =
	| { ok: true; session: Session; ip: string }
	| { ok: false; status: number; error: string };

function refererOrigin(referer: string | string[] | undefined): string | null {
	if (typeof referer !== "string") return null;
	try {
		return new URL(referer).origin;
	} catch {
		return null;
	}
}

/**
 * The gate of the owner routes: a signed-in browser session. An API token has no session here (a request with an
 * `Authorization` header is refused, whatever else it carries), a change needs the session's CSRF token (the app-wide hook has
 * checked its Origin), and a read must come from one of the panel's own pages.
 */
function gate(
	deps: DropRoutesDeps,
	request: FastifyRequest,
	mutating: boolean,
): Decision {
	if (request.headers.authorization !== undefined) {
		return { ok: false, status: 403, error: "Drop is used from the panel." };
	}
	const peer =
		deps.peerAddress?.(request.raw) ?? request.raw.socket.remoteAddress;
	const ip = deps.policy.clientIp(request, peer);
	const cookie = request.headers.cookie;
	const session = cookie
		? deps.auth.validate(cookie, deps.networkOf(request.raw))
		: null;
	if (!session || !deps.auth.isActive(session.id)) {
		return { ok: false, status: 401, error: "Sign in first" };
	}
	if (mutating) {
		const token = request.headers["x-neo-csrf"];
		if (
			!deps.csrf.valid(
				session.id,
				typeof token === "string" ? token : undefined,
			)
		) {
			return { ok: false, status: 403, error: "CSRF token missing or wrong" };
		}
	} else {
		const origins = deps.policy.allowedOrigins();
		const origin = request.headers.origin;
		const fromPage =
			origin !== undefined
				? typeof origin === "string" && origins.includes(origin)
				: (() => {
						const ref = refererOrigin(request.headers.referer);
						return ref !== null && origins.includes(ref);
					})();
		if (!fromPage || request.headers["sec-fetch-site"] === "cross-site") {
			return { ok: false, status: 403, error: "Forbidden" };
		}
	}
	return { ok: true, session, ip };
}

const OffsetQuery = z.object({ offset: z.coerce.number().int().min(0) });
const RoomQuery = z.object({
	room: z
		.string()
		.regex(/^[A-Za-z0-9_-]{1,64}$/)
		.optional(),
});
const IdParams = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ReceivedQuery = z.union([
	z.strictObject({ link: Id }),
	z.strictObject({ room: Id }),
]);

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
	throw error;
}

/**
 * The plain HTTP routes of the Drop app: the resumable upload (begin, chunk, commit, abort) and the downloads of an item and a
 * folder as a zip. Every one passes `gate` first, in `onRequest`, so an anonymous request is answered before a body is read.
 */
export function registerDropRoutes(
	app: FastifyInstance,
	deps: DropRoutesDeps,
): void {
	const decisions = new WeakMap<object, Decision & { ok: true }>();
	const audit = (
		decision: Decision & { ok: true },
		action: string,
		target: string,
	) =>
		writeAudit(deps.db, deps.clock(), {
			actor: decision.session.ownerId,
			action,
			target,
			ip: decision.ip,
		});

	void app.register(async (scope) => {
		// A chunk is a stream; JSON bodies keep Fastify's parser (a folder's file list can be large, but not huge).
		scope.addContentTypeParser(
			"application/octet-stream",
			(_request, payload, done) => done(null, payload),
		);
		scope.addHook("onRequest", async (request, reply) => {
			const decision = gate(deps, request, request.method !== "GET");
			if (!decision.ok) {
				reply.header("connection", "close");
				return reply.code(decision.status).send({ error: decision.error });
			}
			decisions.set(request, decision);
		});

		scope.post(
			DROP_ROUTES.BEGIN,
			{ bodyLimit: 8 * 1024 * 1024 },
			async (request, reply) => {
				try {
					// `begin` validates the body itself (zod), whatever Fastify parsed.
					return await deps.uploads.begin(
						OWNER_UPLOADS,
						request.body as UploadBeginInput,
						"owner",
					);
				} catch (error) {
					return failure(reply, error);
				}
			},
		);

		scope.put(
			DROP_ROUTES.CHUNK,
			{
				bodyLimit: CHUNK_MAX_BYTES + 1024,
				// Before the body is parsed: Fastify's own parsers would buffer a text or JSON body (up to the limit) first.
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
				const params = IdParams.safeParse(request.params);
				const query = OffsetQuery.safeParse(request.query);
				const sha = request.headers["x-neo-sha256"];
				const refuse = (status: number, error: string) => {
					request.raw.resume();
					reply.header("connection", "close");
					return reply.code(status).send({ error });
				};
				if (!params.success || !query.success || typeof sha !== "string") {
					return refuse(400, "Bad chunk");
				}
				const length = Number(request.headers["content-length"] ?? 0);
				if (length > CHUNK_MAX_BYTES) {
					return refuse(413, "That chunk is larger than 50 MiB");
				}
				const hasBody =
					request.headers["transfer-encoding"] !== undefined ||
					(request.headers["content-length"] ?? "0") !== "0";
				if (chunkTypeWrong(request)) {
					return refuse(415, "A chunk is sent as application/octet-stream");
				}
				const body = (request.body as Readable | undefined) ?? [];
				if (hasBody && typeof (body as Readable).pipe !== "function") {
					return refuse(415, "A chunk is sent as application/octet-stream");
				}
				try {
					return await deps.uploads.chunk(
						params.data.id,
						OWNER_UPLOADS,
						query.data.offset,
						body as AsyncIterable<Uint8Array>,
						sha,
					);
				} catch (error) {
					// The rest of the body is not wanted: drop it and close the connection.
					request.raw.resume();
					reply.header("connection", "close");
					return failure(reply, error);
				}
			},
		);

		scope.post(DROP_ROUTES.COMMIT, async (request, reply) => {
			const params = IdParams.safeParse(request.params);
			const decision = decisions.get(request);
			if (!params.success || !decision) return reply.code(400).send({});
			try {
				const device = deps.devices.touch(
					decision.session.id,
					String(request.headers["user-agent"] ?? ""),
				);
				// A file the owner drops into a room: it is the owner's item (kept) and the room shows it. A room that is closed, expired
				// or unknown is refused before anything is committed.
				const roomId = RoomQuery.safeParse(request.query).data?.room;
				if (roomId !== undefined && !deps.rooms?.active(roomId)) {
					return reply
						.code(404)
						.send({ error: "No such room", reason: "not-found" });
				}
				const done = (item: DropItemView) =>
					audit(decision, "drop.upload", `${item.kind} ${item.name}`);
				const result = await deps.uploads.commitInBackground(
					params.data.id,
					OWNER_UPLOADS,
					{
						by: "owner",
						deviceId: device.id,
						...(roomId !== undefined ? { roomId } : {}),
					},
					null,
					done,
				);
				// A NAS takes as long as it takes: the answer is "committing" (202) and the page asks `status` until it is done.
				if (result.state === "committing") {
					return reply.code(202).send({ state: "committing" });
				}
				return result.item;
			} catch (error) {
				return failure(reply, error);
			}
		});

		scope.get(DROP_ROUTES.STATUS, async (request, reply) => {
			const params = IdParams.safeParse(request.params);
			if (!params.success) return reply.code(400).send({});
			try {
				return reply
					.header("cache-control", "no-store")
					.send(deps.uploads.status(params.data.id, OWNER_UPLOADS));
			} catch (error) {
				return failure(reply, error);
			}
		});

		scope.delete(DROP_ROUTES.ABORT, async (request, reply) => {
			const params = IdParams.safeParse(request.params);
			if (!params.success) return reply.code(400).send({});
			try {
				await deps.uploads.abort(params.data.id, OWNER_UPLOADS);
				return { ok: true };
			} catch (error) {
				return failure(reply, error);
			}
		});

		const download =
			(zip: boolean) =>
			async (request: FastifyRequest, reply: FastifyReply) => {
				const params = IdParams.safeParse(request.params);
				const decision = decisions.get(request);
				if (!params.success || !decision) return reply.code(400).send({});
				const row = liveItem(deps.db, params.data.id);
				if (!row) return reply.code(404).send({ error: "No such item" });
				const secure = (r: FastifyReply) =>
					r
						.header("x-content-type-options", "nosniff")
						.header("content-security-policy", "default-src 'none'")
						.header("cache-control", "no-store");
				try {
					if (zip) {
						if (row.kind !== "folder" || row.relPath === null) {
							return reply
								.code(400)
								.send({ error: "Only a folder is downloaded as a zip" });
						}
						const made = await deps.storage.zipStream(row.relPath, row.name);
						audit(decision, "drop.download", `zip ${row.name}`);
						reply.raw.once("close", () => made.stream.destroy());
						return (
							secure(reply)
								// Symlinks and special files are left out of the archive; the count is told so it is not silent.
								.header("x-neo-zip-skipped", String(made.skipped))
								.header("content-type", "application/zip")
								.header("content-length", String(made.size))
								.header(
									"content-disposition",
									contentDisposition(`${row.name}.zip`),
								)
								.send(made.stream)
						);
					}
					if (row.kind === "folder") {
						return reply
							.code(400)
							.send({ error: "A folder is downloaded as a zip" });
					}
					if (row.kind === "text" || row.relPath === null) {
						const bytes = Buffer.from(row.text ?? "", "utf8");
						audit(decision, "drop.download", `text ${row.name}`);
						return secure(reply)
							.header("content-type", "application/octet-stream")
							.header("content-length", String(bytes.length))
							.header("content-disposition", contentDisposition(row.name))
							.send(bytes);
					}
					const file = await deps.storage.openRead(row.relPath);
					audit(decision, "drop.download", `${row.kind} ${row.name}`);
					reply.raw.once("close", () => file.stream.destroy());
					return secure(reply)
						.header("content-type", "application/octet-stream")
						.header("content-length", String(file.size))
						.header("content-disposition", contentDisposition(row.name))
						.send(file.stream);
				} catch (error) {
					return failure(reply, error);
				}
			};

		scope.get(
			DROP_ROUTES.CONTENT,
			{ config: { ownCsp: true } },
			download(false),
		);
		scope.get(DROP_ROUTES.ZIP, { config: { ownCsp: true } }, download(true));

		// Everything guests sent through one link or into one room. One at a time: it reads every file.
		let zipping = false;
		scope.get(
			DROP_ROUTES.RECEIVED_ZIP,
			{ config: { ownCsp: true } },
			async (request, reply) => {
				const query = ReceivedQuery.safeParse(request.query);
				const decision = decisions.get(request);
				if (!query.success || !decision) return reply.code(400).send({});
				const files = deps.items.received(query.data);
				if (files.length === 0)
					return reply.code(404).send({ error: "Nothing was received" });
				if (zipping)
					return reply.code(429).send({
						error: "Another download of everything is still running.",
					});
				zipping = true;
				reply.raw.once("close", () => {
					zipping = false;
				});
				try {
					const made = await deps.storage.zipItems(files);
					if (reply.raw.destroyed) made.stream.destroy();
					reply.raw.once("close", () => made.stream.destroy());
					audit(decision, "drop.download", `zip of ${files.length} received`);
					return reply
						.header("x-content-type-options", "nosniff")
						.header("content-security-policy", "default-src 'none'")
						.header("cache-control", "no-store")
						.header("x-neo-zip-skipped", String(made.skipped))
						.header("content-type", "application/zip")
						.header("content-length", String(made.size))
						.header("content-disposition", contentDisposition("Received.zip"))
						.send(made.stream);
				} catch (error) {
					return failure(reply, error);
				}
			},
		);
	});
}
