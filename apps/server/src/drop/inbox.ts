import type { IncomingMessage } from "node:http";
import type { Readable } from "node:stream";
import { type DropOrigin, TEXT_MAX_BYTES } from "@neo/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiTokenRow, TokenService } from "../api-tokens/service.js";
import { writeAudit } from "../auth/audit.js";
import type { RateLimiter } from "../auth/ratelimit.js";
import type { Db } from "../db/open.js";
import { ingressOf } from "../ingress/mark.js";
import type { PanelPolicy } from "../panel-policy.js";
import { isLoopback, unmapAddress } from "../terminal/transport.js";
import { DropError } from "./errors.js";
import type { DropItems } from "./items.js";
import { boundaryOf, readParts } from "./multipart.js";
import type { DropUploads } from "./uploads.js";

// `POST /api/drop/inbox`: the one thing the upload-only token of the iPhone Shortcut can do. A plain multipart form (fields `file`,
// `text`, `url`) with `Authorization: Bearer neo_...`, no resumable protocol: it is used on the LAN or over Tailscale, where the
// 100 MB limit of the Cloudflare tunnel does not apply. Like `/mcp` it is served on the panel's own app only, never on the tunnel
// ingress app, and only when Caddy says the request came in on the internal listener.

export const DROP_INBOX_PATH = "/api/drop/inbox";
/** The most one request may bring, files and texts together. */
export const INBOX_MAX_BYTES = 2_000_000_000;
const INBOX_MAX_FILES = 50;
const METHODS = [
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
] as const;

/** What a request may carry beyond its files: boundaries, headers, texts and ignored fields. */
const INBOX_OVERHEAD_BYTES = 1024 * 1024;

/** The request body as a stream that ends with "too large" once more than `limit` bytes of it have gone by, whatever they are. */
function limited(body: Readable, limit: number): Readable {
	return {
		async *[Symbol.asyncIterator]() {
			let total = 0;
			for await (const piece of body) {
				total += piece.length;
				if (total > limit) {
					throw new DropError("too-large", "That request is too large");
				}
				yield piece;
			}
		},
	} as unknown as Readable;
}

export interface DropInboxDeps {
	db: Db;
	clock: () => number;
	tokens: TokenService;
	/** Counts the failed bearers per address (its own instance: bad bearers here and at /mcp do not lock each other out). */
	limiter: RateLimiter;
	policy: PanelPolicy;
	peerAddress?: (request: IncomingMessage) => string | undefined;
	uploads: DropUploads;
	items: DropItems;
	/** Whether a browser's `Origin` is one of the panel's own (a request without an Origin is not a browser's). */
	originAllowed(origin: string | undefined): boolean;
	/** Replaces the 2 GB cap of a request (tests). */
	maxBytes?: number;
}

const bearerOf = (
	header: string | string[] | undefined,
): string | undefined => {
	if (typeof header !== "string") return undefined;
	return /^Bearer ([^\s]+)$/i.exec(header.trim())?.[1];
};

type Authed = FastifyRequest & { dropToken?: ApiTokenRow; dropIp?: string };

export function registerDropInbox(
	app: FastifyInstance,
	deps: DropInboxDeps,
): void {
	const maxBytes = deps.maxBytes ?? INBOX_MAX_BYTES;
	const notFound = (reply: FastifyReply) =>
		reply.code(404).send({ error: "Not found" });

	void app.register(async (scope) => {
		// The body is a stream: Fastify's own parsers would buffer it (up to the 2 GB limit) in memory.
		scope.addContentTypeParser(
			"multipart/form-data",
			(_request, payload, done) => done(null, payload),
		);
		scope.route({
			method: [...METHODS],
			url: DROP_INBOX_PATH,
			// 1 to 6, in this order, before the body is read.
			onRequest: async (request: Authed, reply) => {
				const listener = request.headers["x-neo-listener"];
				if (listener !== "internal" || ingressOf(request.raw) === "tunnel")
					return notFound(reply);
				// The header is Caddy's: from a peer that is not loopback it counts for nothing.
				const peer =
					deps.peerAddress?.(request.raw) ?? request.raw.socket.remoteAddress;
				if (!peer || !isLoopback(unmapAddress(peer))) return notFound(reply);
				if (
					request.headers.origin !== undefined &&
					!deps.originAllowed(request.headers.origin)
				)
					return reply.code(403).send({ error: "Forbidden" });
				if (request.method !== "POST")
					return reply
						.code(405)
						.header("allow", "POST")
						.send({ error: "Method not allowed" });
				const ip = deps.policy.clientIp(request, peer);
				const now = deps.clock();
				if (deps.limiter.blocked(ip, now))
					return reply.code(429).send({ error: "Too many attempts" });
				const bearer = bearerOf(request.headers.authorization);
				const token = bearer ? deps.tokens.authenticate(bearer) : null;
				if (!token) {
					deps.limiter.fail(ip, now);
					return reply
						.code(401)
						.header("www-authenticate", "Bearer")
						.send({ error: "Unauthorized" });
				}
				// A token of Claude Code is a good bearer for /mcp only.
				if (token.kind !== "drop-upload") {
					deps.limiter.fail(ip, now);
					return reply.code(403).send({ error: "Forbidden" });
				}
				deps.limiter.reset(ip);
				if (!boundaryOf(request.headers["content-type"])) {
					return reply
						.code(415)
						.send({ error: "Send a multipart/form-data form" });
				}
				request.dropToken = token;
				request.dropIp = ip;
			},
			handler: async (request: Authed, reply) => {
				const token = request.dropToken;
				const ip = request.dropIp ?? "";
				const boundary = boundaryOf(request.headers["content-type"]);
				if (!token || !boundary) return notFound(reply);
				const origin: DropOrigin = {
					by: "owner",
					deviceId: `token:${token.id}`,
					label: token.name,
				};
				const owner = `inbox:${token.id}`;
				const created: { id: string; name: string }[] = [];
				let files = 0;
				let texts = 0;
				let bytes = 0;
				const record = (
					outcome: "ran" | "failed" | "refused",
					why?: string,
				) => {
					deps.tokens.logCall({
						tokenId: token.id,
						tool: "drop.inbox",
						summary: `drop.inbox ${files} files, ${texts} texts`,
						outcome,
						reason: why ?? null,
						source: ip,
					});
					deps.tokens.touch(token.id, ip);
					writeAudit(deps.db, deps.clock(), {
						actor: `token:${token.name}`,
						action: outcome === "ran" ? "drop.inbox" : "drop.inbox.failed",
						target: `${created.length} items`,
						ip,
						detail: { tokenId: token.id },
					});
				};
				try {
					// Fastify applies no body limit to a stream: every byte is counted here, an ignored field's too.
					for await (const part of readParts(
						limited(request.body as Readable, maxBytes + INBOX_OVERHEAD_BYTES),
						boundary,
					)) {
						if (part.filename !== undefined) {
							if (files >= INBOX_MAX_FILES) {
								throw new DropError(
									"bad-input",
									"Too many files in one request",
								);
							}
							files++;
							const item = await deps.uploads.ingest(owner, "owner", origin, {
								name: part.filename,
								body: part.body,
								maxBytes: maxBytes - bytes,
							});
							bytes += item.size;
							created.push({ id: item.id, name: item.name });
						} else if (part.name === "text" || part.name === "url") {
							const chunks: Buffer[] = [];
							let size = 0;
							for await (const piece of part.body) {
								size += piece.length;
								if (size > TEXT_MAX_BYTES) {
									throw new DropError("too-large", "A text is at most 64 KiB");
								}
								chunks.push(piece);
							}
							const text = Buffer.concat(chunks).toString("utf8").trim();
							if (text === "") continue;
							texts++;
							bytes += size;
							const item = await deps.items.addText(text, origin);
							created.push({ id: item.id, name: item.name });
						} else {
							// A field this endpoint does not know: read past it.
							for await (const piece of part.body) void piece;
						}
					}
					if (created.length === 0) {
						throw new DropError("bad-input", "There was nothing to keep");
					}
				} catch (error) {
					request.raw.resume();
					reply.header("connection", "close");
					if (error instanceof DropError) {
						record("failed", error.message);
						return reply.code(error.status).send({
							error: error.message,
							reason: error.reason,
							items: created,
						});
					}
					record("failed", "The upload was interrupted");
					throw error;
				}
				record("ran");
				return reply
					.header("cache-control", "no-store")
					.send({ items: created });
			},
		});
	});
}
