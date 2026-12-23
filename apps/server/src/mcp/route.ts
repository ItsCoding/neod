import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiTokenRow, TokenService } from "../api-tokens/service.js";
import type { Logger, Registry } from "../assistant/registry.js";
import type { AssistantService } from "../assistant/service.js";
import type { RateLimiter } from "../auth/ratelimit.js";
import type { Context } from "../context.js";
import { ingressOf } from "../ingress/mark.js";
import { isLoopback, unmapAddress } from "../terminal/transport.js";
import { type CallResult, callTool, listFor } from "./adapter.js";

// `POST /mcp` (spec 4.5): neo as an MCP server over Streamable HTTP, stateless, for the API tokens of Settings. The panel app only:
// the tunnel ingress app never registers it, and a request is served only when Caddy says it came in on the internal listener.
// Everything before the SDK is plain HTTP: listener, method, rate limit, bearer, body size, in that order, all in `onRequest` so that
// nothing is read from a client that is not allowed in. The tools themselves are the adapter's (`adapter.ts`).

export const MCP_PATH = "/mcp";
export const MCP_BODY_LIMIT = 1024 * 1024;
const METHODS = [
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
] as const;
const SUMMARY_KEYS = ["name", "stack", "machine", "path", "box"] as const;
const SUMMARY_VALUE_CHARS = 100;

export interface McpRouteDeps {
	tokens: TokenService;
	/** Counts the failed bearers per address (the login's `RateLimiter`, its own instance). */
	limiter: RateLimiter;
	/** The context of a request, as tRPC would build it: the connection the transport rule judges, and the address. */
	makeContext(request: FastifyRequest): Context;
	registry: Registry;
	assistant: Pick<AssistantService, "withExternalOwner" | "preflightGate">;
	/** Whether a browser's `Origin` is one of the panel's own. A request without an Origin (Claude Code) is not a browser's. */
	originAllowed(origin: string | undefined): boolean;
	log: Logger;
	clock: () => number;
	/** The server's version, for the MCP server info. */
	version: string;
	/** Replaces the 10 minute cap of a call (tests). */
	capMs?: number;
}

/** What the log of a call shows of it: the tool and the one target it names (never the raw input). */
export function summaryOf(tool: string, args: unknown): string {
	if (typeof args === "object" && args !== null && !Array.isArray(args)) {
		for (const key of SUMMARY_KEYS) {
			const value = (args as Record<string, unknown>)[key];
			if (typeof value === "string" && value !== "")
				return `${tool} ${value.slice(0, SUMMARY_VALUE_CHARS)}`;
		}
	}
	return tool;
}

const bearerOf = (
	header: string | string[] | undefined,
): string | undefined => {
	if (typeof header !== "string") return undefined;
	const match = /^Bearer ([^\s]+)$/i.exec(header.trim());
	return match?.[1];
};

type Authed = FastifyRequest & { mcpToken?: ApiTokenRow; mcpIp?: string };

export function registerMcpRoute(
	app: FastifyInstance,
	deps: McpRouteDeps,
): void {
	const notFound = (reply: FastifyReply) =>
		reply.code(404).send({ error: "Not found" });

	app.route({
		method: [...METHODS],
		url: MCP_PATH,
		bodyLimit: MCP_BODY_LIMIT,
		// 1 to 5, in this order, before the body is read.
		onRequest: async (request: Authed, reply) => {
			const listener = request.headers["x-neo-listener"];
			if (listener !== "internal" || ingressOf(request.raw) === "tunnel")
				return notFound(reply);
			// The header is Caddy's: from a peer that is not loopback (the panel's LAN address in interim mode) it counts for nothing.
			const peer = deps.makeContext(request).peer;
			if (!peer || !isLoopback(unmapAddress(peer))) return notFound(reply);
			// A browser page is not an MCP client: its Origin must be one of the panel's own (DNS rebinding, MCP spec).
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
			const ip = deps.makeContext(request).ip;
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
			// An upload-only token of neo Drop is a good bearer for one other endpoint only; here it is a failed attempt like any wrong one.
			if (token.kind !== "mcp") {
				deps.limiter.fail(ip, now);
				return reply.code(403).send({ error: "Forbidden" });
			}
			// A good bearer clears the address's failures, as the login does (an old token that Claude Code still sends is not held
			// against a new one from the same computer).
			deps.limiter.reset(ip);
			request.mcpToken = token;
			request.mcpIp = ip;
		},
		handler: async (request: Authed, reply) => {
			const token = request.mcpToken;
			const ip = request.mcpIp ?? "";
			if (!token) return notFound(reply);
			const base = deps.makeContext(request);
			const abort = new AbortController();

			const server = new Server(
				{ name: "neo", version: deps.version },
				{ capabilities: { tools: {} } },
			);
			server.setRequestHandler(ListToolsRequestSchema, async () => ({
				tools: listFor(deps.registry, token),
			}));
			server.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
				const { name, arguments: args } = call.params;
				const signal = AbortSignal.any([abort.signal, extra.signal]);
				// The token is looked up again: a revoke (or an expiry) after the request was let in counts for the call.
				const current = deps.tokens.isActive(token.id)
					? deps.tokens.get(token.id)
					: undefined;
				const result: CallResult = current
					? await callTool(
							{
								registry: deps.registry,
								assistant: deps.assistant,
								base,
								log: deps.log,
								capMs: deps.capMs,
							},
							current,
							name,
							args,
							{ source: ip, signal },
						)
					: {
							text: "This token is no longer valid.",
							isError: true,
							outcome: "refused",
							reason: "This token is no longer valid.",
						};
				deps.tokens.logCall({
					tokenId: token.id,
					tool: name,
					summary: summaryOf(name, args),
					outcome: result.outcome,
					reason: result.reason ?? null,
					source: ip,
				});
				deps.tokens.touch(token.id, ip);
				return {
					content: [{ type: "text" as const, text: result.text }],
					isError: result.isError,
				};
			});

			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
				maxRequestBodySize: MCP_BODY_LIMIT,
			});
			// The SDK writes the answer itself, so Fastify's hooks (the security headers of `onSend`) do not run: say what matters.
			reply.hijack();
			reply.raw.setHeader("cache-control", "no-store");
			reply.raw.setHeader("x-content-type-options", "nosniff");
			reply.raw.once("close", () => {
				// A request that went away before its answer was written ends the call it started.
				if (!reply.raw.writableEnded) abort.abort(new Error("closed"));
				void transport.close().catch(() => undefined);
				void server.close().catch(() => undefined);
			});
			try {
				await server.connect(transport);
				await transport.handleRequest(request.raw, reply.raw, request.body);
			} catch (error) {
				deps.log("an /mcp request failed", {
					message: error instanceof Error ? error.message : String(error),
				});
				if (!reply.raw.headersSent) {
					reply.raw.statusCode = 500;
					reply.raw.setHeader("content-type", "application/json");
					reply.raw.end(JSON.stringify({ error: "Internal error" }));
				} else reply.raw.end();
			}
		},
	});
}
