import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import fastifyWebsocket from "@fastify/websocket";
import fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import type { WebSocket } from "ws";
import { RateLimiter } from "../../auth/ratelimit.js";
import {
	JoinReply,
	type LinkView,
	LinkViewSchema,
	limitKeyOf,
	PROBE_HEADER,
	SHA_HEADER,
	WS_MESSAGE_MAX_BYTES,
} from "../internal-protocol.js";
import type { DropApi } from "./api-client.js";
import { ASSETS } from "./assets.js";
import {
	busyPage,
	linkPage,
	neutralPage,
	passwordPage,
	roomPage,
} from "./pages.js";
import { attachRoomSocket } from "./room-socket.js";
import { languageOf } from "./texts.js";

// neo-drop-public: the only part of Drop that faces the internet (through Caddy and the tunnel). It opens no database and no Drop
// file; it holds no secret. Everything it knows comes from neo over one unix socket, and every failure looks the same.

/** The cookie that holds a guest's grant, for the path of one link. */
export const GRANT_COOKIE = "drop_grant";
const GRANT_MAX_AGE_S = 12 * 60 * 60;
/** The chunk limit of Cloudflare's 100 MB request body, minus nothing: the same 50 MiB as the owner's uploads. */
const CHUNK_BYTES = 50 * 1024 * 1024;
const TOKEN = /^[A-Za-z0-9_-]{8,64}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const GRANT = /^[A-Za-z0-9_-]{1,400}\.[A-Za-z0-9_-]{1,100}$/;
const OFFSET = /^[0-9]{1,15}$/;
const SHA = /^[0-9a-f]{64}$/i;
const RANGE = /^bytes=[0-9]{0,15}-[0-9]{0,15}$/;
const LOOPBACK = new Set(["127.0.0.1", "::1"]);

/** What neo may answer on an upload route and the guest gets to see as it is; anything else is the neutral page. */
const PASSED_STATUS = new Set([200, 202, 400, 409, 413, 415, 422]);

export interface PublicDeps {
	api: DropApi;
	/** The hostname the service answers for (null: none yet, everything is refused). Read on every request. */
	hostname: () => string | null;
	clock?: () => number;
	/** The size of the chunks the upload page cuts a file into (default 8 MiB, the server allows up to 50 MiB); tests make it small. */
	chunkBytes?: number;
	/** The failed lookups per address: 20 in 15 minutes. */
	limiter?: RateLimiter;
	/** The lookups per address that found something: 600 in 15 minutes, far above what a crowd behind one address opens. */
	served?: RateLimiter;
	/** The schemes a room page's Origin may have (default https only; a plain-http development setup and the tests add http). */
	originSchemes?: ("http" | "https")[];
	/** A room socket that sends nothing for this long is closed (default 120 s; tests shorten it). */
	wsIdleMs?: number;
	/** The room sockets one address (an IPv6 guest: one /64) may have open at once (default 60, above the 50 a room holds, so a venue's guests behind one address fit). */
	maxSocketsPerAddress?: number;
	/**
	 * Which connections are Caddy's, the one peer that may tell the guest's address in `X-Forwarded-For`. "unix" (neo-drop-public.service:
	 * the socket is the unit's socket, owned by the user of Caddy, mode 0600): a connection that has no IP peer at all. "loopback" (the
	 * default, tests and development on a TCP port): a peer on 127.0.0.1 or ::1. Any other peer is nobody the header can be believed from.
	 */
	trustForwardedFrom?: "unix" | "loopback";
	/** The TCP peer of a request (tests replace it); never read from a header. */
	peerOf?: (request: IncomingMessage) => string | undefined;
	/** The limits that end a request that does not finish (tests shorten them). */
	timeouts?: {
		connectionMs?: number;
		requestMs?: number;
		headersMs?: number;
		checkMs?: number;
	};
}

/** The headers every response carries. */
const SECURITY_HEADERS = {
	"content-security-policy":
		"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"cache-control": "no-store",
} as const;

function peerOf(deps: PublicDeps, request: FastifyRequest): string {
	const raw = deps.peerOf?.(request.raw) ?? request.raw.socket.remoteAddress;
	return (raw ?? "").replace(/^::ffff:/, "");
}

/**
 * The address of the guest: the one value Caddy writes into `X-Forwarded-For` from `Cf-Connecting-Ip`, and only when the peer is
 * Caddy (a unix socket connection in the unit, a loopback peer in tests). From any other peer the header means nothing and the
 * peer's own address is used.
 */
function clientIp(deps: PublicDeps, request: FastifyRequest): string {
	const peer = peerOf(deps, request);
	const fromCaddy =
		deps.trustForwardedFrom === "unix" ? peer === "" : LOOPBACK.has(peer);
	if (fromCaddy) {
		const value = request.headers["x-forwarded-for"];
		if (typeof value === "string" && isIP(value.trim()) !== 0) {
			return value.trim();
		}
	}
	return isIP(peer) !== 0 ? peer : "0.0.0.0";
}

function grantFrom(request: FastifyRequest): string | undefined {
	const header = request.headers.cookie;
	if (typeof header !== "string" || header.length > 4096) return undefined;
	for (const part of header.split(";")) {
		const at = part.indexOf("=");
		if (at < 0 || part.slice(0, at).trim() !== GRANT_COOKIE) continue;
		const value = part.slice(at + 1).trim();
		return GRANT.test(value) ? value : undefined;
	}
	return undefined;
}

const cookieFor = (prefix: "l" | "r", token: string, grant: string) =>
	`${GRANT_COOKIE}=${grant}; Path=/${prefix}/${token}; Max-Age=${GRANT_MAX_AGE_S}; HttpOnly; Secure; SameSite=Strict`;

async function readAll(res: IncomingMessage, limit: number): Promise<Buffer> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const piece of res) {
		size += (piece as Buffer).length;
		if (size > limit) {
			res.destroy();
			throw new Error("too long");
		}
		parts.push(piece as Buffer);
	}
	return Buffer.concat(parts);
}

export function createPublicServer(deps: PublicDeps): FastifyInstance {
	const clock = deps.clock ?? Date.now;
	const limiter = deps.limiter ?? new RateLimiter(20, 15 * 60 * 1000);
	const served = deps.served ?? new RateLimiter(600, 15 * 60 * 1000);
	const t = deps.timeouts ?? {};
	const app = fastify({
		logger: false,
		bodyLimit: 4096,
		connectionTimeout: t.connectionMs ?? 60_000,
		requestTimeout: t.requestMs ?? 5 * 60 * 1000,
		keepAliveTimeout: 5_000,
		// The service holds nothing: on stop every connection goes (a browser's spare connection that never sent a request is not idle
		// to Node, and would hold the stop for the connection timeout).
		forceCloseConnections: true,
		// A path or a request line the router cannot take (too long, malformed) is the same page as any other failure.
		frameworkErrors: (_error, _request, reply) => neutral(reply),
	});
	// Set before it listens: the server looks for requests that never finish every `checkMs` (Node's default is 30 s).
	app.server.headersTimeout = t.headersMs ?? 15_000;
	(
		app.server as unknown as { connectionsCheckingInterval: number }
	).connectionsCheckingInterval = t.checkMs ?? 5_000;

	/** The language of the page a request gets. */
	const langOf = (reply: FastifyReply) =>
		languageOf(reply.request.headers["accept-language"]);

	/** The one answer for everything that is not available, the same bytes in a language whatever the reason. */
	const neutral = (reply: FastifyReply, status = 404) => {
		// The headers are set here too: the framework answers a URL it cannot take before the onRequest hook runs.
		for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
			reply.header(name, value);
		}
		reply.header("connection", "close");
		// A refused WebSocket upgrade: the socket is not an HTTP connection that can be reused (the WebSocket plugin ends it itself,
		// but only when its own hook ran, and this answer may come from a hook that runs before it).
		if (
			String(reply.request.headers.upgrade ?? "").toLowerCase() === "websocket"
		) {
			reply.raw.once("finish", () => reply.request.raw.socket.destroy());
		}
		return reply
			.code(status)
			.type("text/html; charset=utf-8")
			.send(neutralPage(langOf(reply)));
	};

	app.addHook("onRequest", async (request, reply) => {
		for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
			reply.header(name, value);
		}
		const expected = deps.hostname();
		const host = String(request.headers.host ?? "")
			.toLowerCase()
			.replace(/:\d+$/, "");
		if (!expected || host !== expected.toLowerCase()) return neutral(reply);
	});

	app.setNotFoundHandler((_request, reply) => neutral(reply));
	app.setErrorHandler((error: { statusCode?: number }, _request, reply) => {
		// Only the refusals of a size or a type say what they are; everything else (a long path, a bad request) is the 404.
		const status = [408, 413, 415].includes(error.statusCode ?? 0)
			? (error.statusCode as number)
			: 404;
		return neutral(reply, status);
	});

	// A form of the password page; the body is small.
	app.addContentTypeParser(
		"application/x-www-form-urlencoded",
		{ parseAs: "string", bodyLimit: 4096 },
		(_request, body, done) => {
			done(null, Object.fromEntries(new URLSearchParams(body as string)));
		},
	);
	// A chunk is a stream, handed on as it comes.
	app.addContentTypeParser(
		"application/octet-stream",
		(_request, payload, done) => done(null, payload),
	);

	app.get("/assets/:name", async (request, reply) => {
		const name = (request.params as { name: string }).name;
		const asset = ASSETS[`/assets/${name}`];
		if (!asset) return neutral(reply);
		return reply.type(asset.type).header("etag", asset.etag).send(asset.body);
	});

	/** A lookup: counted against the address when it finds nothing. Returns the outcome, or the page to send instead. */
	async function lookup(
		request: FastifyRequest,
		reply: FastifyReply,
		password?: string,
		kind: "link" | "room" = "link",
	) {
		const token = (request.params as { token: string }).token;
		const ip = clientIp(deps, request);
		// An IPv6 guest has a whole /64: the limit counts the /64.
		const who = limitKeyOf(ip);
		const now = clock();
		if (limiter.blocked(who, now) || served.blocked(who, now)) {
			return { page: neutral(reply, 429) };
		}
		if (!TOKEN.test(token)) {
			limiter.fail(who, now);
			return { page: neutral(reply) };
		}
		const outcome = await deps.api.resolve(
			{
				token,
				...(password === undefined ? {} : { password }),
				...(kind === "room" ? { kind } : {}),
			},
			ip,
		);
		if (outcome.kind === "none") {
			limiter.fail(who, now);
			return { page: neutral(reply) };
		}
		served.fail(who, now);
		return { token, outcome };
	}

	const html = (reply: FastifyReply, page: string) =>
		reply.type("text/html; charset=utf-8").send(page);

	app.get("/l/:token", async (request, reply) => {
		const found = await lookup(request, reply);
		if (found.page) return found.page;
		const { token, outcome } = found;
		const base = `/l/${token}`;
		if (outcome.kind === "password")
			return html(reply, passwordPage(langOf(reply), base, false));
		// A room's token is not a link's: a view of the other kind is the neutral page.
		if (outcome.kind !== "ok" || outcome.view.kind === "room") {
			return neutral(reply);
		}
		reply.header("set-cookie", cookieFor("l", token, outcome.grant));
		return html(
			reply,
			linkPage(langOf(reply), base, outcome.view, deps.chunkBytes),
		);
	});

	// "Try again" of a file that is still being uploaded. A guest who gave the password holds the link's grant, and is not
	// asked again; anyone else gets the password page.
	app.get("/l/:token/again", async (request, reply) => {
		const found = await lookup(request, reply);
		if (found.page) return found.page;
		const { token, outcome } = found;
		const base = `/l/${token}`;
		if (outcome.kind === "password") {
			const grant = grantFrom(request);
			const view = grant
				? await deps.api.linkView(grant, clientIp(deps, request))
				: undefined;
			return view && view.kind !== "room"
				? html(reply, linkPage(langOf(reply), base, view, deps.chunkBytes))
				: html(reply, passwordPage(langOf(reply), base, false));
		}
		if (outcome.kind !== "ok" || outcome.view.kind === "room") {
			return neutral(reply);
		}
		reply.header("set-cookie", cookieFor("l", token, outcome.grant));
		return html(
			reply,
			linkPage(langOf(reply), base, outcome.view, deps.chunkBytes),
		);
	});

	app.post("/l/:token/password", async (request, reply) => {
		const body = request.body as { password?: unknown } | undefined;
		const password = typeof body?.password === "string" ? body.password : "";
		if (password === "" || password.length > 512) return neutral(reply);
		const found = await lookup(request, reply, password);
		if (found.page) return found.page;
		const { token, outcome } = found;
		const base = `/l/${token}`;
		if (outcome.kind === "password") {
			return html(reply, passwordPage(langOf(reply), base, outcome.wrong));
		}
		// A room's token is not a link's: a view of the other kind is the neutral page.
		if (outcome.kind !== "ok" || outcome.view.kind === "room") {
			return neutral(reply);
		}
		// The page itself, not a redirect: asking again for the link would ask for the password again.
		reply.header("set-cookie", cookieFor("l", token, outcome.grant));
		return html(
			reply,
			linkPage(langOf(reply), base, outcome.view, deps.chunkBytes),
		);
	});

	// ---- Rooms ------------------------------------------------------------------------------------------------------------

	/** The room page: its CSP also lets the page open the WebSocket of this host (Safari does not count 'self' for wss:). */
	function roomHtml(
		request: FastifyRequest,
		reply: FastifyReply,
		base: string,
		view: Extract<LinkView, { kind: "room" }>,
	) {
		const host = String(request.headers.host ?? "").toLowerCase();
		if (/^[a-z0-9.-]{1,253}(:\d{1,5})?$/.test(host)) {
			// ws:// only where the service answers on plain http (tests, a development setup): in production the page is https.
			const plain = (deps.originSchemes ?? ["https"]).includes("http");
			reply.header(
				"content-security-policy",
				SECURITY_HEADERS["content-security-policy"].replace(
					"connect-src 'self'",
					`connect-src 'self' wss://${host}${plain ? ` ws://${host}` : ""}`,
				),
			);
		}
		return html(reply, roomPage(langOf(reply), base, view, deps.chunkBytes));
	}

	/** The room a grant (a guest who is in already: a reload) is for, or nothing. No password is asked again while the grant lasts. */
	async function roomViewOf(grant: string, ip: string) {
		try {
			const up = await deps.api.forward({
				method: "GET",
				path: "/room/view",
				grant,
				ip,
				timeoutMs: 15_000,
			});
			if (up.statusCode !== 200) {
				up.resume();
				return undefined;
			}
			const parsed = LinkViewSchema.safeParse(
				(
					JSON.parse((await readAll(up, 64 * 1024)).toString("utf8")) as {
						view?: unknown;
					}
				).view,
			);
			return parsed.success && parsed.data.kind === "room"
				? parsed.data
				: undefined;
		} catch {
			return undefined;
		}
	}

	app.get("/r/:token", async (request, reply) => {
		const token = (request.params as { token: string }).token;
		const grant = grantFrom(request);
		if (grant && TOKEN.test(token)) {
			const view = await roomViewOf(grant, clientIp(deps, request));
			if (view) return roomHtml(request, reply, `/r/${token}`, view);
		}
		const found = await lookup(request, reply, undefined, "room");
		if (found.page) return found.page;
		const base = `/r/${found.token}`;
		const { outcome } = found;
		if (outcome.kind === "password") {
			return html(reply, passwordPage(langOf(reply), base, false));
		}
		if (outcome.kind !== "ok" || outcome.view.kind !== "room") {
			return neutral(reply);
		}
		reply.header("set-cookie", cookieFor("r", found.token, outcome.grant));
		return roomHtml(request, reply, base, outcome.view);
	});

	app.post("/r/:token/password", async (request, reply) => {
		const body = request.body as { password?: unknown } | undefined;
		const password = typeof body?.password === "string" ? body.password : "";
		if (password === "" || password.length > 512) return neutral(reply);
		const found = await lookup(request, reply, password, "room");
		if (found.page) return found.page;
		const base = `/r/${found.token}`;
		const { outcome } = found;
		if (outcome.kind === "password") {
			return html(reply, passwordPage(langOf(reply), base, outcome.wrong));
		}
		if (outcome.kind !== "ok" || outcome.view.kind !== "room") {
			return neutral(reply);
		}
		reply.header("set-cookie", cookieFor("r", found.token, outcome.grant));
		return roomHtml(request, reply, base, outcome.view);
	});

	/** A guest gives a name and becomes a member: neo's answer carries the member's grant, which replaces the guest's cookie. */
	app.post("/r/:token/join", { bodyLimit: 2048 }, async (request, reply) => {
		const start = proxied(request);
		if (!start) return neutral(reply);
		const body = request.body as { label?: unknown } | undefined;
		const label =
			typeof body?.label === "string" ? body.label.slice(0, 200) : undefined;
		try {
			const up = await deps.api.forward({
				method: "POST",
				path: "/room/join",
				grant: start.grant,
				ip: start.ip,
				timeoutMs: 15_000,
				headers: { "content-type": "application/json" },
				body: Buffer.from(JSON.stringify(label === undefined ? {} : { label })),
			});
			const status = up.statusCode ?? 0;
			const text = await readAll(up, 64 * 1024);
			// A full room says so; everything else that is not a join is the neutral page.
			if (status === 413) {
				return reply
					.code(413)
					.type("application/json; charset=utf-8")
					.send({ error: "This room is full" });
			}
			// Too many joins from this address: the page says to wait.
			if (status === 429) {
				return reply
					.code(429)
					.type("application/json; charset=utf-8")
					.send({ error: "Too many tries. Wait a few minutes and try again." });
			}
			const joined =
				status === 200
					? JoinReply.safeParse(JSON.parse(text.toString("utf8")))
					: undefined;
			if (!joined?.success) return neutral(reply);
			reply.header(
				"set-cookie",
				cookieFor("r", start.params.token, joined.data.grant),
			);
			return reply
				.type("application/json; charset=utf-8")
				.send({ member: joined.data.member });
		} catch {
			return neutral(reply);
		}
	});

	/**
	 * Whether a WebSocket upgrade comes from this host's own page: its Origin names the public hostname (and the scheme is one the
	 * service answers on: https; tests and a plain-http development setup add http). A page of any other site, and a client that
	 * sends no Origin, are refused.
	 */
	function originAllowed(request: FastifyRequest): boolean {
		const expected = deps.hostname()?.toLowerCase();
		const origin = request.headers.origin;
		if (!expected || typeof origin !== "string") return false;
		try {
			const url = new URL(origin);
			return (
				url.hostname === expected &&
				(deps.originSchemes ?? ["https"]).includes(
					url.protocol.slice(0, -1) as "http" | "https",
				)
			);
		} catch {
			return false;
		}
	}

	void app.register(fastifyWebsocket, {
		options: { maxPayload: WS_MESSAGE_MAX_BYTES },
	});
	// Stopping the service must not wait for the pages: a peer that does not answer the close frame would hold it for as long as
	// it likes (systemd would end it with a kill). Each room socket is told we are going and dropped after a second.
	const sockets = new Set<WebSocket>();
	/** How many room sockets each address has open: every one is a stream in neo, so one address cannot hold them all. */
	const socketsOf = new Map<string, number>();
	app.addHook("preClose", async () => {
		for (const socket of sockets) {
			try {
				socket.close(1001, "going away");
			} catch {
				// already closing
			}
			setTimeout(() => socket.terminate(), 1000).unref();
		}
	});
	void app.register(async (scope) => {
		scope.get(
			"/r/:token/ws",
			{
				websocket: true,
				// Before the upgrade: a refusal is the neutral page, not a socket.
				onRequest: async (request, reply) => {
					const token = (request.params as { token: string }).token;
					if (!originAllowed(request) || !TOKEN.test(token)) {
						return neutral(reply);
					}
				},
			},
			(socket, request) => {
				const start = proxied(request);
				if (!start) {
					socket.close(1008, "not available");
					return;
				}
				const address = limitKeyOf(start.ip);
				const open = socketsOf.get(address) ?? 0;
				if (open >= (deps.maxSocketsPerAddress ?? 60)) {
					// 1013: try again later
					socket.close(1013, "busy");
					return;
				}
				socketsOf.set(address, open + 1);
				sockets.add(socket);
				socket.once("close", () => {
					sockets.delete(socket);
					const left = (socketsOf.get(address) ?? 1) - 1;
					if (left > 0) socketsOf.set(address, left);
					else socketsOf.delete(address);
				});
				void attachRoomSocket({
					api: deps.api,
					socket,
					grant: start.grant,
					ip: start.ip,
					clock,
					idleMs: deps.wsIdleMs,
				});
			},
		);
	});

	/** What a proxied route starts from: valid parts and the grant of the cookie, or nothing. */
	function proxied(request: FastifyRequest) {
		const params = request.params as {
			token: string;
			id?: string;
			uid?: string;
		};
		const grant = grantFrom(request);
		if (
			!grant ||
			!TOKEN.test(params.token) ||
			(params.id !== undefined && !ID.test(params.id)) ||
			(params.uid !== undefined && !ID.test(params.uid))
		) {
			return undefined;
		}
		return { grant, ip: clientIp(deps, request), params };
	}

	/** Passes a file through. `view`: the picture or video a page shows, of which a player asks for one range at a time. */
	const download =
		(pathOf: (id: string | undefined) => string | undefined, view = false) =>
		async (request: FastifyRequest, reply: FastifyReply) => {
			const start = proxied(request);
			const path = pathOf(start?.params.id);
			if (!start || !path) return neutral(reply);
			const { range } = request.headers;
			try {
				const up = await deps.api.forward({
					method: "GET",
					path,
					grant: start.grant,
					ip: start.ip,
					transfer: true,
					headers: {
						...(request.method === "HEAD" ? { [PROBE_HEADER]: "1" } : {}),
						...(view && range !== undefined && RANGE.test(range)
							? { range }
							: {}),
					},
				});
				const status = up.statusCode ?? 0;
				if (status !== 200 && !(view && status === 206)) {
					up.resume();
					// nobody reads the answer for a picture: no page
					if (view) return neutral(reply, status === 416 ? 416 : 404);
					// the guest, or all of them together, are taking as much as neod gives out at once, and are told so
					if (status === 429)
						return html(
							reply.code(429),
							busyPage(
								langOf(reply),
								`/${request.url.startsWith("/r/") ? "r" : "l"}/${start.params.token}`,
							),
						);
					return neutral(reply);
				}
				reply.code(status);
				for (const name of [
					"content-range",
					"accept-ranges",
					"cross-origin-resource-policy",
					"content-type",
					"content-length",
					"content-disposition",
					"x-content-type-options",
					"content-security-policy",
					"cache-control",
				]) {
					const value = up.headers[name];
					if (typeof value === "string") reply.header(name, value);
				}
				reply.raw.once("close", () => up.destroy());
				return reply.send(up);
			} catch {
				return neutral(reply);
			}
		};

	/** Passes an upload call on and gives neo's answer back as it is (a status the guest may see, and neo's small JSON). */
	async function upload(
		request: FastifyRequest,
		reply: FastifyReply,
		call: {
			method: "GET" | "POST" | "PUT";
			path: (params: { uid?: string }) => string;
			headers?: Record<string, string>;
			body?: Readable | Buffer;
		},
	) {
		const start = proxied(request);
		if (!start) return neutral(reply);
		try {
			const up = await deps.api.forward({
				method: call.method,
				path: call.path(start.params),
				grant: start.grant,
				ip: start.ip,
				headers: call.headers,
				body: call.body,
				transfer: call.body !== undefined && !Buffer.isBuffer(call.body),
			});
			const status = up.statusCode ?? 0;
			if (!PASSED_STATUS.has(status)) {
				up.resume();
				return neutral(reply);
			}
			const text = await readAll(up, 64 * 1024);
			return reply
				.code(status)
				.type("application/json; charset=utf-8")
				.send(text);
		} catch {
			return neutral(reply);
		}
	}

	app.get(
		"/r/:token/zip",
		download(() => "/room/zip"),
	);

	app.get(
		"/l/:token/item/:id/view",
		download((id) => id && `/item/${id}/view`, true),
	);

	// the same upload and download routes serve a link (/l/<token>) and a room (/r/<token>): neo decides by the grant which it is
	for (const prefix of ["/l", "/r"]) {
		app.get(
			`${prefix}/:token/item/:id/content`,
			download((id) => id && `/item/${id}/content`),
		);
		app.get(
			`${prefix}/:token/item/:id/zip`,
			download((id) => id && `/item/${id}/zip`),
		);

		app.post(
			`${prefix}/:token/upload/begin`,
			{ bodyLimit: 8192 },
			async (request, reply) =>
				upload(request, reply, {
					method: "POST",
					path: () => "/upload/begin",
					headers: { "content-type": "application/json" },
					body: Buffer.from(JSON.stringify(request.body ?? {})),
				}),
		);

		app.put(
			`${prefix}/:token/upload/:uid/chunk`,
			{
				bodyLimit: CHUNK_BYTES + 1024,
				// Before the body is read: a body of the wrong type or size is refused without taking it.
				onRequest: async (request, reply) => {
					const type = String(request.headers["content-type"] ?? "");
					const length = Number(request.headers["content-length"] ?? 0);
					if (!type.startsWith("application/octet-stream")) {
						return neutral(reply, 415);
					}
					if (length > CHUNK_BYTES) return neutral(reply, 413);
				},
			},
			async (request, reply) => {
				const query = request.query as { offset?: unknown };
				const sha = request.headers[SHA_HEADER];
				const body = request.body as Readable | undefined;
				if (
					typeof query.offset !== "string" ||
					!OFFSET.test(query.offset) ||
					typeof sha !== "string" ||
					!SHA.test(sha) ||
					typeof body?.pipe !== "function"
				) {
					request.raw.resume();
					return neutral(reply, 400);
				}
				const length = request.headers["content-length"];
				return upload(request, reply, {
					method: "PUT",
					path: ({ uid }) => `/upload/${uid}/chunk?offset=${query.offset}`,
					headers: {
						"content-type": "application/octet-stream",
						[SHA_HEADER]: sha,
						...(typeof length === "string" ? { "content-length": length } : {}),
					},
					body,
				});
			},
		);

		app.post(`${prefix}/:token/upload/:uid/commit`, async (request, reply) =>
			upload(request, reply, {
				method: "POST",
				path: ({ uid }) => `/upload/${uid}/commit`,
			}),
		);
		app.get(`${prefix}/:token/upload/:uid/status`, async (request, reply) =>
			upload(request, reply, {
				method: "GET",
				path: ({ uid }) => `/upload/${uid}/status`,
			}),
		);
		app.post(`${prefix}/:token/upload/:uid/abort`, async (request, reply) =>
			upload(request, reply, {
				method: "POST",
				path: ({ uid }) => `/upload/${uid}/abort`,
			}),
		);
	}

	return app;
}
