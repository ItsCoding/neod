import { createReadStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import { BoxCheck, BoxId, BoxReady, NeoError } from "@neo/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RateLimiter } from "../auth/ratelimit.js";
import { ingressOf } from "../ingress/mark.js";
import type { PanelPolicy } from "../panel-policy.js";
import type { BoxService } from "./service.js";

// The four plain HTTP routes of adding a box, used by the setup script on the new host (curl, no cookie, no browser):
//   GET  /api/boxes/setup/:id/script    the script the command checked against its SHA-256
//   GET  /api/boxes/setup/:id/release   the packed release of this server (public software)
//   POST /api/boxes/setup/:id/check     the question before anything is installed: may this computer become the box?
//   POST /api/boxes/setup/:id/ready     the proof that the host is set up
// They answer only while the adoption of `:id` is open, contain no secret, are rate limited per address, and are never served
// through the tunnel. Anything else about them is a 404, so nothing tells a stranger which ids ever existed.

export const BOX_SETUP_PREFIX = "/api/boxes/setup";

/** `POST .../check` and `.../ready` are sent by curl on the new host: it has no Origin to check. Their proof is their credential, and a browser (any Origin) is refused. */
export const isBoxSetupPostPath = (url: string): boolean =>
	/^\/api\/boxes\/setup\/box-[0-9a-f]{8}\/(?:ready|check)$/.test(
		url.split("?")[0] ?? "",
	);
/** Requests per address in a quarter of an hour, all four routes together. */
const RATE_MAX = 30;
const READY_MAX_BYTES = 4096;

export interface BoxSetupRouteDeps {
	service: Pick<BoxService, "adoption">;
	clock: () => number;
	policy: PanelPolicy;
	peerAddress?: (request: IncomingMessage) => string | undefined;
	/** Its own counter: bad and good requests alike count (tests give a smaller one). */
	limiter?: RateLimiter;
}

const STATUS: Record<string, number> = {
	INVALID: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	CONFLICT: 409,
	UNAVAILABLE: 503,
};

function refuse(reply: FastifyReply, error: unknown): FastifyReply {
	if (error instanceof NeoError)
		return reply
			.code(STATUS[error.code] ?? 500)
			.header("cache-control", "no-store")
			.send({ error: error.message });
	return reply.code(500).send({ error: "Internal error" });
}

export function registerBoxSetupRoutes(
	app: FastifyInstance,
	deps: BoxSetupRouteDeps,
): void {
	const adoption = () => deps.service.adoption;
	const limiter = deps.limiter ?? new RateLimiter(RATE_MAX);

	/** The tunnel never reaches these; a request over the limit waits; an id that is not one is a 404. */
	const gate = async (
		request: FastifyRequest<{ Params: { id: string } }>,
		reply: FastifyReply,
	) => {
		if (ingressOf(request.raw) === "tunnel")
			return reply.code(404).send({ error: "Not found" });
		// the message comes from curl, never from a page: a browser's Origin is refused
		if (request.method === "POST" && request.headers.origin !== undefined)
			return reply.code(403).send({ error: "Forbidden" });
		const peer =
			deps.peerAddress?.(request.raw) ?? request.raw.socket.remoteAddress;
		const ip = deps.policy.clientIp(request, peer);
		if (limiter.take(`setup:${ip}`, deps.clock()) === 0)
			return reply
				.code(429)
				.header("retry-after", "900")
				.send({ error: "Too many requests" });
		if (!BoxId.safeParse(request.params.id).success)
			return reply.code(404).send({ error: "Not found" });
		return undefined;
	};

	app.get<{ Params: { id: string } }>(
		`${BOX_SETUP_PREFIX}/:id/script`,
		{ onRequest: gate },
		async (request, reply) => {
			try {
				const text = adoption().script(request.params.id);
				return reply
					.header("cache-control", "no-store")
					.type("text/plain; charset=utf-8")
					.send(text);
			} catch (error) {
				return refuse(reply, error);
			}
		},
	);

	app.get<{ Params: { id: string } }>(
		`${BOX_SETUP_PREFIX}/:id/release`,
		{ onRequest: gate },
		async (request, reply) => {
			try {
				const release = await adoption().releaseFile(request.params.id);
				return reply
					.header("cache-control", "no-store")
					.header("content-length", String(release.size))
					.type("application/gzip")
					.send(createReadStream(release.path));
			} catch (error) {
				return refuse(reply, error);
			}
		},
	);

	app.post<{ Params: { id: string } }>(
		`${BOX_SETUP_PREFIX}/:id/check`,
		{ onRequest: gate, bodyLimit: READY_MAX_BYTES },
		async (request, reply) => {
			const parsed = BoxCheck.safeParse(request.body);
			if (!parsed.success)
				return reply
					.code(400)
					.send({ error: "That is not a message neod understands" });
			try {
				adoption().check(request.params.id, parsed.data);
				return reply.header("cache-control", "no-store").send({ ok: true });
			} catch (error) {
				return refuse(reply, error);
			}
		},
	);

	app.post<{ Params: { id: string } }>(
		`${BOX_SETUP_PREFIX}/:id/ready`,
		{ onRequest: gate, bodyLimit: READY_MAX_BYTES },
		async (request, reply) => {
			const parsed = BoxReady.safeParse(request.body);
			if (!parsed.success)
				return reply
					.code(400)
					.send({ error: "That is not a message neod understands" });
			try {
				const peer =
					deps.peerAddress?.(request.raw) ?? request.raw.socket.remoteAddress;
				await adoption().ready(
					request.params.id,
					parsed.data,
					deps.policy.clientIp(request, peer),
				);
				return reply.header("cache-control", "no-store").send({ ok: true });
			} catch (error) {
				return refuse(reply, error);
			}
		},
	);
}
