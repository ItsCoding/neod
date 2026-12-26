import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { dirname } from "node:path";
import { isSafeNextPath, type Network } from "@neo/shared";
import fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import type { GateAnswer, LoginGate } from "../app-login/gate.js";
import type { PublicGate } from "../app-login/public-gate.js";
import { STYLE_SOURCE } from "../app-login/style.js";
import {
	CHECK_PATH,
	LOGIN_WELL_KNOWN,
	PUBLIC_CHECK_PATH,
	SVC_AUTH_LISTENER,
	SVC_COOKIE,
	SVC_WELL_KNOWN,
} from "../gateway/caddy-config.js";
import { desktopRefusal, pageHtml } from "../gateway/pages.js";
import { clientIpOf } from "../terminal/transport.js";
import type { DenyReason, ServiceGrants } from "./grants.js";

export interface ServiceAuthDeps {
	grants: ServiceGrants;
	/** The https origins that may frame a desktop-only app: the denial pages say it in `frame-ancestors`. */
	panelOrigins: () => string[];
	/** `desktop-ticket.refused <reason>` with the client address (the audit table). */
	audit: (reason: string, ip: string) => void;
	/** Signing in to apps (feature `app-login`); without it a `login` address is refused. */
	login?: LoginGate;
	/** The check of a public address behind Cloudflare Access (feature `app-login`); without it there is none. */
	publicGate?: PublicGate;
	/** The network a request was made from, which a `login` address asks for. */
	network?: (headers: IncomingHttpHeaders, ip: string) => Network;
}

const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const TICKET = /^[A-Za-z0-9_-]{20,64}$/;

/** `Set-Cookie` that removes a dead grant. */
const CLEAR_COOKIE = `${SVC_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

/**
 * The 401 page's one script tells the panel (and only the panel: `targetOrigin` is the panel's own origin) to fetch a
 * new ticket and reload the frame. It is allowed by its hash, so the page needs no `'unsafe-inline'`. A list of origins
 * posts to each; a message to an origin that is not the frame's parent is dropped by the browser.
 */
export function denyScript(origins: readonly string[]): string {
	return `for(const o of ${JSON.stringify(origins)})parent.postMessage({type:"neo-svc-auth"},o)`;
}

const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("base64");

/** The headers every answer of this listener carries: its answers go to the client verbatim (Caddy writes them out). */
function policyHeaders(
	origins: readonly string[],
	withScript: boolean,
	/** A page of signing in: it carries the one stylesheet, and may be a page for any frame. */
	signIn?: { anyFrame: boolean },
): Record<string, string> {
	const ancestors = signIn?.anyFrame
		? "*"
		: origins.length > 0
			? origins.join(" ")
			: "'none'";
	const style = signIn ? `style-src ${STYLE_SOURCE}; ` : "";
	const script = withScript
		? `script-src 'sha256-${sha256(denyScript(origins))}'; `
		: "";
	return {
		"cache-control": "no-store",
		// style-src-attr: the pages of pages.ts are styled by style attributes only (no <style> block, no script of theirs)
		"content-security-policy": `default-src 'none'; ${script}${style}style-src-attr 'unsafe-inline'; frame-ancestors ${ancestors}`,
		"x-content-type-options": "nosniff",
		"referrer-policy": "no-referrer",
	};
}

const header = (value: string | string[] | undefined): string | undefined =>
	typeof value === "string" ? value : undefined;

/**
 * neo's service-auth listener (Desktop view, spec 5.5): `127.0.0.1:<NEO_SVC_AUTH_PORT>`, reached through Caddy only. Caddy
 * sets `X-Neo-Listener: svc-auth` itself and replaces a client's value; a request without it (a direct hit on the port) is
 * refused. Host, method and upgrade come from the `X-Forwarded-*` headers Caddy writes, never from the request line.
 *
 * - `GET /check/address` is Caddy's auth subrequest for every request of a protected host, websocket upgrades included: 204
 *   allows, anything else is written to the client as sent. It does one in-memory lookup and one indexed session lookup,
 *   and logs nothing (the original query string travels with it).
 * - `GET /.well-known/neo-desktop/enter?t=<ticket>&next=<path>` exchanges a ticket for the grant cookie.
 * - With `login`, `/check` of a `login` address also sends a page view without a grant to the sign-in host, names who
 *   signed in on its 2xx answer, and `/.well-known/neo-login/{callback,logout}` are served (`app-login/gate.ts`).
 * - With `publicGate`, `GET /check/public` is Caddy's subrequest for a public address behind Cloudflare Access
 *   (`app-login/public-gate.ts`).
 * - Everything else is 404.
 */
export async function createServiceAuthApp(
	deps: ServiceAuthDeps,
): Promise<FastifyInstance> {
	const app = fastify({
		logger: false,
		exposeHeadRoutes: false,
		// Caddy accepts requests with headers up to 1 MiB and forwards the cookies and the URI of each to /check: the
		// listener must take what Caddy takes, or a big cookie (a sibling's cookie bomb) is a 431 written to the client.
		http: { maxHeaderSize: 1024 * 1024 },
		routerOptions: { maxParamLength: 200 },
	});

	/** The answers that are pages of signing in (`app-login/pages.ts`), made by a gate. */
	const signInPages = new WeakMap<FastifyReply, { anyFrame: boolean }>();

	app.addHook("onRequest", async (request, reply) => {
		if (request.headers["x-neo-listener"] !== SVC_AUTH_LISTENER)
			return reply.code(403).send({ error: "Forbidden" });
	});

	// Every answer past the listener check goes to the client verbatim: no-store, and framing only by the panel.
	app.addHook("onSend", async (request, reply, payload) => {
		if (request.headers["x-neo-listener"] !== SVC_AUTH_LISTENER) return payload;
		if (reply.statusCode === 204) return payload;
		const page = String(reply.getHeader("content-type") ?? "").startsWith(
			"text/html",
		);
		const withScript = reply.statusCode === 401 && page;
		for (const [name, value] of Object.entries(
			policyHeaders(deps.panelOrigins(), withScript, signInPages.get(reply)),
		))
			reply.header(name, value);
		return payload;
	});

	const clientIp = (request: { headers: Record<string, unknown> }) => {
		const forwarded = request.headers["x-forwarded-for"];
		// A Unix socket has no peer address; everything that reaches it came through Caddy, which writes X-Forwarded-For.
		return clientIpOf(
			"127.0.0.1",
			typeof forwarded === "string" ? forwarded : undefined,
			true,
		);
	};

	const send = (
		reply: FastifyReply,
		status: 401 | 403 | 404,
		reason: DenyReason | string,
		clear: boolean,
	) => {
		if (clear) reply.header("set-cookie", CLEAR_COOKIE);
		reply.header("x-neo-deny-reason", reason);
		const forwarded = header(reply.request.headers["x-forwarded-host"]);
		const page = desktopRefusal(
			status,
			forwarded !== undefined && HOST.test(forwarded.toLowerCase())
				? forwarded.toLowerCase()
				: "",
			reason,
		);
		// the 401 is always a page (its script asks the panel for a new ticket); the others only for a browser
		if (status === 401)
			return reply
				.code(401)
				.type("text/html; charset=utf-8")
				.send(pageHtml(page, denyScript(deps.panelOrigins())));
		if (/text\/html/i.test(header(reply.request.headers.accept) ?? ""))
			return reply
				.code(status)
				.type("text/html; charset=utf-8")
				.header("vary", "Accept")
				.send(pageHtml(page));
		return reply
			.code(status)
			.type("text/plain; charset=utf-8")
			.header("vary", "Accept")
			.send(page.plain);
	};

	const passOn = (reply: FastifyReply, answer: GateAnswer) => {
		if (String(answer.headers["content-type"]).startsWith("text/html"))
			signInPages.set(reply, { anyFrame: answer.anyFrame === true });
		return reply.code(answer.status).headers(answer.headers).send(answer.body);
	};

	const check = async (
		request: FastifyRequest,
		reply: FastifyReply,
		uri: string,
	) => {
		const host = header(request.headers["x-forwarded-host"])?.toLowerCase();
		const method = header(request.headers["x-forwarded-method"]);
		const upgrade = header(request.headers["x-forwarded-upgrade"]);
		if (!host || !HOST.test(host) || !method || upgrade === undefined)
			return send(reply, 403, "bad-request", false);
		const ip = clientIp(request);
		const login = await deps.login?.check({
			headers: request.headers,
			host,
			ip,
			method,
			uri,
			upgrade: upgrade.trim() !== "",
		});
		if (login)
			return "frame" in login
				? send(reply, 401, login.reason, login.clearCookie)
				: passOn(reply, login);
		const result = deps.grants.check({
			cookie: header(request.headers.cookie),
			host,
			method,
			origin: header(request.headers.origin),
			secFetchSite: header(request.headers["sec-fetch-site"]),
			secFetchMode: header(request.headers["sec-fetch-mode"]),
			upgrade: upgrade.trim() !== "",
			network: deps.network?.(request.headers, ip),
			ip,
		});
		if (result.ok) return reply.code(204).send();
		return send(reply, result.status, result.reason, result.clearCookie);
	};
	// An address nobody vouches for is no address: nothing is open by it, and a sign-in ends at "/".
	app.get("/check", (request, reply) => check(request, reply, ""));
	app.get(CHECK_PATH, (request, reply) =>
		check(request, reply, header(request.headers["x-neo-uri"]) ?? ""),
	);

	app.get(PUBLIC_CHECK_PATH, async (request, reply) => {
		const gate = deps.publicGate;
		if (!gate) return send(reply, 404, "not-found", false);
		const host = header(request.headers["x-forwarded-host"])?.toLowerCase();
		if (!host || !HOST.test(host))
			return send(reply, 403, "bad-request", false);
		return passOn(
			reply,
			await gate.check({
				headers: request.headers,
				host,
				ip: clientIp(request),
			}),
		);
	});

	app.get(`${SVC_WELL_KNOWN}enter`, async (request, reply) => {
		const refuse = (reason: string) => {
			deps.audit(reason, clientIp(request));
			return send(reply, 403, reason, false);
		};
		const host = header(request.headers["x-forwarded-host"])?.toLowerCase();
		if (!host || !HOST.test(host)) return refuse("bad-request");
		const query = request.query as Record<string, unknown>;
		const ticket = query.t;
		const next = query.next ?? "/";
		if (typeof ticket !== "string" || !TICKET.test(ticket))
			return refuse("bad-ticket");
		// `next` is checked before the ticket is used up: a mangled link does not cost the ticket.
		if (typeof next !== "string" || !isSafeNextPath(next))
			return refuse("bad-next");
		const ip = clientIp(request);
		const result = deps.grants.enter(ticket, host, {
			network: deps.network?.(request.headers, ip),
			ip,
		});
		if (!result.ok) return refuse(result.reason);
		return reply
			.code(302)
			.header("location", next)
			.header(
				"set-cookie",
				`${SVC_COOKIE}=${result.grant}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${result.maxAgeS}`,
			)
			.send();
	});

	for (const path of ["callback", "logout"] as const)
		app.get(`${LOGIN_WELL_KNOWN}${path}`, async (request, reply) => {
			const host = header(request.headers["x-forwarded-host"])?.toLowerCase();
			const gate = deps.login;
			const on =
				host && HOST.test(host)
					? { headers: request.headers, host, ip: clientIp(request) }
					: null;
			const answer =
				gate && on
					? path === "callback"
						? gate.callback(on, request.query)
						: gate.logout(on)
					: null;
			return answer
				? passOn(reply, answer)
				: send(reply, 404, "not-found", false);
		});

	app.setNotFoundHandler((_request, reply) =>
		send(reply, 404, "not-found", false),
	);
	app.setErrorHandler((_error, _request, reply) =>
		send(reply, 403, "bad-request", false),
	);
	return app;
}

/**
 * Listens on the Unix socket Caddy dials. The directory (`/run/neo`, `RuntimeDirectory=neo`, mode 0711) is writable by neo
 * only, so only neo can bind this path: that is what keeps a local process from answering Caddy's auth subrequests. The
 * socket itself is 0666 so that Caddy's user can connect; the directory, not the file, decides who can create it. A
 * leftover socket of a crashed neo is removed first; anything else at the path stops the start. `mode` is the socket's (neo Drop's
 * own socket is 0660: its group is the public service's).
 */
export async function listenOnSocket(
	app: FastifyInstance,
	path: string,
	mode = 0o666,
): Promise<void> {
	mkdirSync(dirname(path), { recursive: true, mode: 0o711 });
	let stale = false;
	try {
		stale = lstatSync(path).isSocket();
		if (!stale) throw new Error(`${path} exists and is not a socket`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (stale) unlinkSync(path);
	await app.listen({ path });
	chmodSync(path, mode);
}
