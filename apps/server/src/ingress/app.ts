import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import fastify, { type FastifyInstance } from "fastify";
import { headerLimit, PANEL_COOKIES } from "../header-limit.js";
import { clientIpOf } from "../terminal/transport.js";
import {
	HOOK_BODY_LIMIT,
	type HooksRouteDeps,
	registerHooksRoute,
} from "./hooks-route.js";
import { markTunnelRequest } from "./mark.js";
import {
	checkPanelGate,
	isHooksPath,
	type PanelGateState,
	SIGN_IN_PAGE,
} from "./panel-gate.js";

export interface IngressPanel {
	/** The published panel (audience, verifier, hostname), or null while it is not published. */
	state: () => PanelGateState | null;
	/** The main app: a request that passed the gate is handed to its router, a WebSocket upgrade to its server. */
	main: {
		routing: (req: IncomingMessage, res: ServerResponse) => void;
		server: Server;
	};
}

export interface IngressDeps {
	hooks: HooksRouteDeps["hooks"];
	clock: () => number;
	audit: HooksRouteDeps["audit"];
	/** Replaces the client address rule (default: `X-Forwarded-For` from a loopback peer, else the peer). */
	clientIp?: HooksRouteDeps["clientIp"];
	/** The Access-gated panel (3.12). Without it this listener serves the hooks and nothing else. */
	panel?: IngressPanel;
	/** With sign-in to apps: the panel's larger limit of request headers, and its page past it (`header-limit.ts`). */
	largeHeaders?: boolean;
}

/**
 * The client behind Caddy's `tunnel` server (it writes exactly one `X-Forwarded-For` from `Cf-Connecting-Ip`): 2c's
 * rule, always trusting a loopback peer here because this listener is reached through Caddy only.
 */
function defaultClientIp(request: {
	ip: string;
	headers: Record<string, unknown>;
}): string {
	const forwarded = request.headers["x-forwarded-for"];
	return clientIpOf(
		request.ip,
		typeof forwarded === "string" || Array.isArray(forwarded)
			? forwarded
			: undefined,
		true,
	);
}

/**
 * The tunnel ingress listener (D16): neo's second HTTP server, on `127.0.0.1:<NEO_TUNNEL_INGRESS_PORT>`, reached only
 * through Caddy's `tunnel` server. The accepting socket decides the ingress and the header must agree: a request
 * without `X-Neo-Listener: tunnel` is refused. `POST /hooks/git/:hookId` is verified by its signature (3.4). Everything
 * else is the panel (3.12): it needs a valid Access JWT for the panel application and is then handed to the main app,
 * marked as having come through this listener (`mark.ts`); WebSocket upgrades get the same check. Without a published
 * panel every other path is 404, `/trpc` included.
 */
export async function createIngressApp(
	deps: IngressDeps,
): Promise<FastifyInstance> {
	const app = fastify({
		logger: false,
		bodyLimit: HOOK_BODY_LIMIT,
		routerOptions: { maxParamLength: 200 },
		...(deps.largeHeaders ? headerLimit(PANEL_COOKIES) : {}),
	});
	const ipOf = deps.clientIp ?? defaultClientIp;
	const audit = (reason: string, req: IncomingMessage) =>
		deps.audit(
			`panel-gate ${reason}`,
			ipOf({
				ip: req.socket.remoteAddress ?? "unknown",
				headers: req.headers,
			}),
		);
	app.addHook("onRequest", async (request, reply) => {
		if (request.headers["x-neo-listener"] !== "tunnel")
			return reply.code(403).send({ error: "Forbidden" });
		const panel = deps.panel;
		if (!panel || isHooksPath(request.raw.url)) return;
		const result = await checkPanelGate(panel.state(), request.headers);
		if (!result.ok) {
			if (result.status === 404)
				return reply.code(404).send({ error: "not found" });
			audit(result.reason, request.raw);
			return reply
				.code(401)
				.type("text/html; charset=utf-8")
				.send(SIGN_IN_PAGE);
		}
		markTunnelRequest(request.raw, {
			subject: result.identity.subject,
			email: result.identity.email,
		});
		// The main app answers from here on: its hooks, session, CSRF and Origin rules all still apply.
		reply.hijack();
		panel.main.routing(request.raw, reply.raw);
	});
	if (deps.panel) {
		const panel = deps.panel;
		app.server.on(
			"upgrade",
			(req: IncomingMessage, socket: Duplex, head: Buffer) => {
				socket.on("error", () => socket.destroy());
				void (async () => {
					const refuse = (line: string) => {
						socket.end(
							`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
						);
					};
					if (req.headers["x-neo-listener"] !== "tunnel")
						return refuse("403 Forbidden");
					if (isHooksPath(req.url)) return refuse("404 Not Found");
					const result = await checkPanelGate(panel.state(), req.headers);
					if (!result.ok) {
						if (result.status === 401) audit(result.reason, req);
						return refuse(
							result.status === 401 ? "401 Unauthorized" : "404 Not Found",
						);
					}
					markTunnelRequest(req, {
						subject: result.identity.subject,
						email: result.identity.email,
					});
					panel.main.server.emit("upgrade", req, socket, head);
				})().catch(() => socket.destroy());
			},
		);
	}
	// Any content type, the body kept exactly as it came: the signature is over these bytes.
	app.removeAllContentTypeParsers();
	app.addContentTypeParser(
		"*",
		{ parseAs: "buffer", bodyLimit: HOOK_BODY_LIMIT },
		(_req, body, done) => done(null, body),
	);
	registerHooksRoute(app, {
		hooks: deps.hooks,
		clock: deps.clock,
		audit: deps.audit,
		clientIp: ipOf,
	});
	app.setNotFoundHandler((_request, reply) =>
		reply.code(404).send({ error: "not found" }),
	);
	app.setErrorHandler((error: { statusCode?: number }, _request, reply) => {
		const status = error.statusCode;
		if (typeof status === "number" && status >= 400 && status < 500)
			return reply.code(status).send({ error: "refused" });
		return reply.code(500).send({ error: "failed" });
	});
	return app;
}
