import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import fastifyWebsocket from "@fastify/websocket";
import fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import WebSocket from "ws";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { createJwtVerifier } from "../cloudflare/access-jwt.js";
import { createIngressApp } from "./app.js";
import { ingressOf, tunnelGateOf } from "./mark.js";
import { checkPanelGate, isHooksPath } from "./panel-gate.js";

const PANEL_AUD = "p".repeat(64);
const STACK_AUD = "s".repeat(64);
const HOST = "dev-host.example.test";
const HOOK = `/hooks/git/${"h".repeat(22)}`;

let fake: FakeCloudflare;
let main: FastifyInstance;
let ingress: FastifyInstance;
let port: number;
let mainPort: number;
let published = true;
let audited: string[];
let hooked: string[];

beforeEach(async () => {
	published = true;
	audited = [];
	hooked = [];
	fake = await startFakeCloudflare({ tokens: { x: {} } });
	const verifier = createJwtVerifier({
		teamDomain: `${fake.team}.cloudflareaccess.com`,
		certsUrl: fake.certs,
		cooldownMs: 0,
	});
	// a stand-in for the main app: it reports what the ingress listener marked
	main = fastify();
	await main.register(fastifyWebsocket);
	main.get("/who", async (request) => ({
		ingress: ingressOf(request.raw),
		subject: tunnelGateOf(request.raw)?.subject ?? null,
		listener: request.headers["x-neo-listener"] ?? null,
	}));
	main.get("/ws", { websocket: true }, (socket, request) => {
		socket.send(JSON.stringify({ ingress: ingressOf(request.raw) }));
		socket.close();
	});
	await main.listen({ port: 0, host: "127.0.0.1" });
	mainPort = (main.server.address() as AddressInfo).port;
	ingress = await createIngressApp({
		hooks: {
			handleHook: async (hookId) => {
				hooked.push(hookId);
				return { status: 202, body: { result: "queued" }, hookId };
			},
		},
		clock: Date.now,
		audit: (reason) => audited.push(reason),
		panel: {
			state: () =>
				published ? { aud: PANEL_AUD, verifier, hostname: HOST } : null,
			main: { routing: main.routing, server: main.server },
		},
	});
	await ingress.listen({ port: 0, host: "127.0.0.1" });
	port = (ingress.server.address() as AddressInfo).port;
});
afterEach(async () => {
	await ingress.close();
	await main.close();
	await fake.close();
});

interface Reply {
	status: number;
	body: string;
}
function call(
	method: string,
	path: string,
	headers: Record<string, string> = {},
	body?: string,
	target = port,
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port: target, method, path, headers },
			(res) => {
				let text = "";
				res.on("data", (c) => {
					text += c;
				});
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, body: text }),
				);
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

const TUNNEL = {
	"x-neo-listener": "tunnel",
	"x-forwarded-for": "198.51.100.7",
};
const asPanel = (extra: Record<string, string> = {}) => ({
	...TUNNEL,
	host: HOST,
	"cf-access-jwt-assertion": fake.issueJwt({ aud: PANEL_AUD, sub: "owner-1" }),
	...extra,
});

describe("the panel gate on the tunnel ingress listener", () => {
	test("the gate refuses a request without a JWT, with the sign-in page", async () => {
		const res = await call("GET", "/who", { ...TUNNEL, host: HOST });
		expect(res.status).toBe(401);
		expect(res.body).toContain("Sign in through Cloudflare Access");
		expect(audited).toEqual(["panel-gate no Access token"]);
	});

	test("the gate accepts a fake-issued JWT with the panel audience and the main app sees a tunnel request", async () => {
		const res = await call("GET", "/who", asPanel());
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body)).toEqual({
			ingress: "tunnel",
			subject: "owner-1",
			listener: "tunnel",
		});
	});

	test("the JWT may come in the CF_Authorization cookie", async () => {
		const res = await call("GET", "/who", {
			...TUNNEL,
			host: HOST,
			cookie: `CF_Authorization=${fake.issueJwt({ aud: PANEL_AUD })}`,
		});
		expect(res.status).toBe(200);
	});

	test("a JWT for a stack's application is refused", async () => {
		const res = await call("GET", "/who", {
			...asPanel(),
			"cf-access-jwt-assertion": fake.issueJwt({ aud: STACK_AUD }),
		});
		expect(res.status).toBe(401);
		expect(audited[0]).toContain("wrong_audience");
	});

	test("an expired JWT, a foreign key and another team are refused", async () => {
		const now = Math.floor(Date.now() / 1000);
		for (const jwt of [
			fake.issueJwt({ aud: PANEL_AUD, exp: now - 3600 }),
			fake.issueJwt({ aud: PANEL_AUD, foreignKey: true }),
			fake.issueJwt({
				aud: PANEL_AUD,
				iss: "https://other.cloudflareaccess.com",
			}),
			fake.issueJwt({ aud: PANEL_AUD, alg: "none" }),
			"garbage",
		]) {
			const res = await call(
				"GET",
				"/who",
				asPanel({ "cf-access-jwt-assertion": jwt }),
			);
			expect(res.status, jwt.slice(0, 20)).toBe(401);
		}
	});

	test("/hooks/ passes the gate (the signature is the defence there) and is never handed to the main app", async () => {
		const ok = await call(
			"POST",
			HOOK,
			{ ...TUNNEL, host: "neo-hooks.example.test" },
			"{}",
		);
		expect(ok.status).toBe(202);
		expect(hooked).toEqual(["h".repeat(22)]);
		// other paths under /hooks/ are the ingress's own 404, not the panel
		const other = await call("GET", "/hooks/../who", { ...TUNNEL, host: HOST });
		expect(other.status).toBe(404);
		expect(other.body).not.toContain("ingress");
		expect(isHooksPath("/hooks/x")).toBe(true);
		expect(isHooksPath("//hooks/x")).toBe(false);
		expect(isHooksPath("/hooks")).toBe(false);
	});

	test("a request without the tunnel header is 403 before anything else", async () => {
		const res = await call("GET", "/who", {
			host: HOST,
			"cf-access-jwt-assertion": fake.issueJwt({ aud: PANEL_AUD }),
		});
		expect(res.status).toBe(403);
	});

	test("while the panel is not published every panel path is 404, the hooks still work", async () => {
		published = false;
		expect((await call("GET", "/who", asPanel())).status).toBe(404);
		expect((await call("POST", HOOK, { ...TUNNEL }, "{}")).status).toBe(202);
	});

	test("another Host name is 404 even with a valid JWT", async () => {
		const res = await call(
			"GET",
			"/who",
			asPanel({ host: "neo-hooks.example.test" }),
		);
		expect(res.status).toBe(404);
	});

	test("neod Drop's public hostname is a wrong host for the panel: 404 with a valid JWT, on every path", async () => {
		// Caddy never sends the Drop name here (it goes to neo-drop-public); if a request got here anyway, it is not the panel.
		for (const path of ["/who", "/", "/api/drop/upload/begin", "/mcp", "/ws"]) {
			const res = await call(
				"GET",
				path,
				asPanel({ host: "drop.example.test" }),
			);
			expect(res.status, path).toBe(404);
			expect(res.body).not.toContain("ingress");
		}
	});

	test("a request to the main port is never a tunnel request, whatever it says", async () => {
		const res = await call(
			"GET",
			"/who",
			{ ...TUNNEL, host: HOST },
			undefined,
			mainPort,
		);
		expect(JSON.parse(res.body)).toMatchObject({
			ingress: "main",
			subject: null,
		});
	});

	test("a WebSocket upgrade without a JWT is refused", async () => {
		const status = await new Promise<number>((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
				headers: { ...TUNNEL, host: HOST },
			});
			ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
			ws.on("open", () => resolve(101));
			ws.on("error", () => {});
		});
		expect(status).toBe(401);
	});

	test("a WebSocket upgrade with a JWT reaches the main app, marked as tunnel", async () => {
		const message = await new Promise<string>((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
				headers: asPanel(),
			});
			ws.on("message", (data) => resolve(String(data)));
			ws.on("error", reject);
			ws.on("unexpected-response", (_r, res) =>
				reject(new Error(`status ${res.statusCode}`)),
			);
		});
		expect(JSON.parse(message)).toEqual({ ingress: "tunnel" });
	});

	test("a WebSocket upgrade without the tunnel header, or for /hooks/, is refused", async () => {
		const one = (path: string, headers: Record<string, string>) =>
			new Promise<number>((resolve) => {
				const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
				ws.on("unexpected-response", (_r, res) => resolve(res.statusCode ?? 0));
				ws.on("open", () => resolve(101));
				ws.on("error", () => {});
			});
		expect(
			await one("/ws", {
				host: HOST,
				"cf-access-jwt-assertion": fake.issueJwt({ aud: PANEL_AUD }),
			}),
		).toBe(403);
		expect(await one("/hooks/ws", asPanel())).toBe(404);
	});
});

describe("checkPanelGate", () => {
	test("no state is 404, a wrong host is 404, a missing token is 401", async () => {
		expect(await checkPanelGate(null, {})).toMatchObject({
			ok: false,
			status: 404,
		});
		const verifier = createJwtVerifier({
			teamDomain: "t.cloudflareaccess.com",
			certsUrl: fake.certs,
		});
		const state = { aud: PANEL_AUD, verifier, hostname: HOST };
		expect(await checkPanelGate(state, { host: "other.test" })).toMatchObject({
			status: 404,
		});
		expect(await checkPanelGate(state, { host: HOST })).toMatchObject({
			status: 401,
		});
		expect(
			await checkPanelGate(state, { host: `${HOST}:443`.toUpperCase() }),
		).toMatchObject({ status: 401 });
	});

	test("a service token's pass does not open the panel: it stands for nobody", async () => {
		const verifier = createJwtVerifier({
			teamDomain: `${fake.team}.cloudflareaccess.com`,
			certsUrl: fake.certs,
		});
		const state = { aud: PANEL_AUD, verifier, hostname: HOST };
		const headers = {
			host: HOST,
			"cf-access-jwt-assertion": fake.issueJwt({
				aud: PANEL_AUD,
				commonName: "abc123.access",
			}),
		};
		expect(await checkPanelGate(state, headers)).toMatchObject({
			ok: false,
			status: 401,
		});
	});
});
