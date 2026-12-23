import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_NEEDS_SESSION } from "@neo/shared";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import {
	type AppHarness,
	createAppHarness,
	ORIGIN,
	type Session,
} from "../../test/assistant-app.js";
import {
	createTokenService,
	type TokenService,
} from "../api-tokens/service.js";
import { RateLimiter } from "../auth/ratelimit.js";
import { apiToken, apiTokenCall, audit } from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { withImageProjects } from "../files/ops.js";
import { FilesService } from "../files/service.js";
import { markTunnelRequest } from "../ingress/mark.js";
import { registerMcpRoute, summaryOf } from "./route.js";

// `POST /mcp` through the real app (database, auth, routers, the stack service and the file service on a temporary folder, the mock
// host), as Claude Code would call it: JSON-RPC over HTTP with a bearer token. The rows are read back from the database.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MCP_HEADERS = {
	"content-type": "application/json",
	accept: "application/json, text/event-stream",
	"x-neo-listener": "internal",
};

let h: AppHarness;
let tokens: TokenService;
let base: string;
let id = 0;

beforeEach(async () => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-mcp-")));
	mkdirSync(join(base, "projects"), { recursive: true });
	mkdirSync(join(base, "state"), { recursive: true });
	const files = new FilesService({
		user: "neo",
		maxUploadBytes: 1 << 20,
		places: [{ id: "stacks", label: "Stacks", path: "/projects" }],
		executor: createLocalExecutor({
			root: base,
			user: "neo",
			allow: ["/projects"],
			split: withImageProjects(["/projects"], ["/projects"]),
		}),
	});
	h = await createAppHarness({
		features: ["home", "assistant", "docker", "terminal"],
		appDeps: {
			files,
			stacks: {
				projects: join(base, "projects"),
				state: join(base, "state"),
			},
		},
	});
	tokens = createTokenService(h.db, () => h.clock.now);
	id = 0;
});
afterEach(async () => {
	await h.close();
	rmSync(base, { recursive: true, force: true });
});

const makeToken = (
	ceiling: "read" | "safe" | "control" | "always",
	opts: {
		allowShell?: boolean;
		name?: string;
		lifetime?: "30d" | "90d" | "1y" | "none";
	} = {},
) =>
	tokens.create({
		name: opts.name ?? `t${++id}`,
		ceiling,
		allowShell: opts.allowShell ?? false,
		lifetime: opts.lifetime ?? "90d",
	});

const rpc = (
	token: string | undefined,
	body: unknown,
	extra: Record<string, string> = {},
	remoteAddress?: string,
) =>
	h.app.inject({
		method: "POST",
		url: "/mcp",
		...(remoteAddress && { remoteAddress }),
		headers: {
			...MCP_HEADERS,
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...extra,
		},
		payload: JSON.stringify(body),
	});

let rpcId = 0;
const call = (name: string, args: unknown = {}) => ({
	jsonrpc: "2.0",
	id: ++rpcId,
	method: "tools/call",
	params: { name, arguments: args },
});
const list = () => ({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" });

type ToolResultBody = {
	result: { content: { type: string; text: string }[]; isError?: boolean };
};
const textOf = (res: { json(): unknown }) => {
	const body = res.json() as ToolResultBody;
	return body.result.content.map((c) => c.text).join("\n");
};
const isError = (res: { json(): unknown }) =>
	(res.json() as ToolResultBody).result.isError === true;
const callRows = (tokenId: string) =>
	h.db
		.select()
		.from(apiTokenCall)
		.all()
		.filter((row) => row.tokenId === tokenId);
const namesOf = (res: { json(): unknown }) =>
	(res.json() as { result: { tools: { name: string }[] } }).result.tools.map(
		(t) => t.name,
	);

async function createStack(owner: Session, name = "web") {
	const res = await owner.mutate("stacks.create", {
		opId: crypto.randomUUID(),
		name,
		source: { kind: "inline" },
		compose: "services:\n  web:\n    image: nginx:1\n",
		tags: [],
		description: "",
		env: [],
		internal: null,
		publicHostname: null,
		deploy: false,
	});
	expect(res.status).toBe(200);
}

describe("the protocol", () => {
	test("initialize answers with the server `neo` and its version, and the tools capability", async () => {
		const { token } = makeToken("read");
		const res = await rpc(token, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "test", version: "1" },
			},
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toMatch(/application\/json/);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers["mcp-session-id"]).toBeUndefined();
		const body = res.json() as {
			result: {
				serverInfo: { name: string; version: string };
				capabilities: object;
			};
		};
		expect(body.result.serverInfo).toEqual({ name: "neo", version: "1.0.0" });
		expect(body.result.capabilities).toHaveProperty("tools");
	});

	test("tools/list for a read token has the read tools and not the ones above it", async () => {
		const { token } = makeToken("read");
		const names = namesOf(await rpc(token, list()));
		expect(names).toContain("stacks_list");
		expect(names).not.toContain("stack_deploy");
		expect(names).not.toContain("stack_delete");
		expect(names).not.toContain("host_shell");
		for (const chatOnly of ["computer", "machine_use", "memory_remember"])
			expect(names).not.toContain(chatOnly);
	});

	test("tools/list for a control token has the control tools (snapshot_revert) and stack_deploy, not the always tools or the shell", async () => {
		const { token } = makeToken("control");
		const names = namesOf(await rpc(token, list()));
		expect(names).toContain("stack_deploy");
		expect(names).toContain("snapshot_revert");
		expect(namesOf(await rpc(makeToken("safe").token, list()))).not.toContain(
			"snapshot_revert",
		);
		expect(names).not.toContain("stack_delete");
		expect(names).not.toContain("host_shell");
		const tools = (await rpc(token, list())).json() as {
			result: {
				tools: {
					name: string;
					description: string;
					inputSchema: { type: string };
				}[];
			};
		};
		const deploy = tools.result.tools.find((t) => t.name === "snapshot_revert");
		expect(deploy?.description).toMatch(/\(risk: control\)$/);
		expect(deploy?.inputSchema.type).toBe("object");
	});

	test("the shell tool is listed only with the switch (when the host has a shell)", async () => {
		const off = namesOf(await rpc(makeToken("always").token, list()));
		const on = namesOf(
			await rpc(makeToken("always", { allowShell: true }).token, list()),
		);
		expect(off).not.toContain("host_shell");
		// the mock host has no shell: the switch adds nothing, and never anything else
		expect(on.filter((n) => !off.includes(n))).toEqual(
			on.includes("host_shell") ? ["host_shell"] : [],
		);
	});
});

describe("calls", () => {
	test("tools/call of a read tool returns its text, writes a `ran` row and sets the last use", async () => {
		await h.login();
		const { id: tokenId, token } = makeToken("read");
		h.clock.now += 5_000;
		const res = await rpc(token, call("stacks_list"));
		expect(res.statusCode).toBe(200);
		expect(isError(res)).toBe(false);
		expect(textOf(res).length).toBeGreaterThan(0);
		expect(callRows(tokenId)).toEqual([
			expect.objectContaining({
				tool: "stacks_list",
				summary: "stacks_list",
				outcome: "ran",
				reason: null,
				source: "127.0.0.1",
			}),
		]);
		expect(tokens.get(tokenId)).toMatchObject({
			lastUsedAt: h.clock.now,
			lastSource: "127.0.0.1",
		});
	});

	test("a safe tool writes a file in a stack folder (files_write), as the owner would", async () => {
		const owner = await h.login();
		await createStack(owner);
		const { id: tokenId, token } = makeToken("safe");
		const res = await rpc(
			token,
			call("files_write", {
				scope: { stack: "web" },
				path: "notes.txt",
				content: "hello from claude\n",
			}),
		);
		expect(res.statusCode).toBe(200);
		expect(textOf(res)).not.toBe("");
		expect(isError(res), textOf(res)).toBe(false);
		expect(
			readFileSync(join(base, "projects", "web", "notes.txt"), "utf8"),
		).toBe("hello from claude\n");
		expect(callRows(tokenId)[0]).toMatchObject({
			tool: "files_write",
			summary: "files_write notes.txt",
			outcome: "ran",
		});
		// the routers' own rows say who did it
		const actors = h.db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action.startsWith("files."))
			.map((row) => row.actor);
		expect(actors.length).toBeGreaterThan(0);
		for (const actor of actors)
			expect(actor).toBe(`token:${tokens.get(tokenId)?.name}`);
	});

	test("a call above the ceiling is a tool error, a `refused` row, and nothing runs", async () => {
		const owner = await h.login();
		await createStack(owner);
		const { id: tokenId, token } = makeToken("read");
		const res = await rpc(
			token,
			call("files_write", {
				scope: { stack: "web" },
				path: "nope.txt",
				content: "x",
			}),
		);
		expect(res.statusCode).toBe(200);
		expect(isError(res)).toBe(true);
		expect(textOf(res)).toBe(
			"This token's ceiling is read; files_write needs safe.",
		);
		expect(existsSync(join(base, "projects", "web", "nope.txt"))).toBe(false);
		expect(callRows(tokenId)).toEqual([
			expect.objectContaining({
				tool: "files_write",
				outcome: "refused",
				reason: "This token's ceiling is read; files_write needs safe.",
			}),
		]);
	});

	test("an unknown tool and an invalid input are tool errors with a refused row", async () => {
		const { id: tokenId, token } = makeToken("always");
		const unknown = await rpc(token, call("no_such_tool"));
		expect(isError(unknown)).toBe(true);
		expect(textOf(unknown)).toBe("No such tool.");
		const invalid = await rpc(token, call("stack_get", { name: 5 }));
		expect(isError(invalid)).toBe(true);
		expect(textOf(invalid)).toMatch(/^The input was refused: name/);
		expect(callRows(tokenId).map((r) => r.outcome)).toEqual([
			"refused",
			"refused",
		]);
	});

	test("a token call needs a live session of the owner: refused with the sentence while none is open, and runs once the owner signs in", async () => {
		const owner = await h.login();
		await createStack(owner);
		const { id: tokenId, token } = makeToken("safe");
		// the owner signs out: no live session anywhere
		await h.app.inject({
			method: "POST",
			url: "/trpc/auth.logout",
			headers: {
				origin: ORIGIN,
				cookie: owner.cookie,
				"x-neo-csrf": owner.csrf,
				"content-type": "application/json",
			},
			payload: "{}",
		});
		const args = {
			scope: { stack: "web" },
			path: "later.txt",
			content: "x",
		};
		const refused = await rpc(token, call("files_write", args));
		expect(isError(refused)).toBe(true);
		expect(textOf(refused)).toBe(TOKEN_NEEDS_SESSION);
		expect(existsSync(join(base, "projects", "web", "later.txt"))).toBe(false);
		// the owner signs in again, hours later: no 12 h rule any more
		h.clock.now += 13 * HOUR;
		await h.login();
		const ran = await rpc(token, call("files_write", args));
		expect(isError(ran), textOf(ran)).toBe(false);
		expect(existsSync(join(base, "projects", "web", "later.txt"))).toBe(true);
		expect(callRows(tokenId).map((r) => r.outcome)).toEqual(["refused", "ran"]);
	});

	test("a token cannot reach the token router: tokens are made in the panel", async () => {
		// there is no tool for it, and the caller refuses the Assistant's own router; the token router itself is tested in its own file
		const { token } = makeToken("always");
		const names = namesOf(await rpc(token, list()));
		expect(names.filter((n) => /token|assistant/.test(n))).toEqual([]);
	});
});

describe("who is let in", () => {
	test("a computer's token for Memory is not an MCP token: a 403 and no call is made", async () => {
		const device = tokens.create({
			name: "memory:d-1",
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
			kind: "memory-device",
		});
		const res = await rpc(device.token, list(), {}, "127.1.1.2");
		expect(res.statusCode).toBe(403);
		expect(callRows(device.id)).toEqual([]);
	});

	test("an upload-only token of neod Drop is not an MCP token: a 403, counted as a failed attempt, and no call is made", async () => {
		const drop = tokens.create({
			name: "iPhone",
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
			kind: "drop-upload",
		});
		const res = await rpc(drop.token, list(), {}, "127.1.1.1");
		expect(res.statusCode).toBe(403);
		expect(callRows(drop.id)).toEqual([]);
		for (let i = 0; i < 4; i++) {
			expect((await rpc(drop.token, list(), {}, "127.1.1.1")).statusCode).toBe(
				403,
			);
		}
		// Five failures lock the address out, as five wrong bearers do.
		expect((await rpc(drop.token, list(), {}, "127.1.1.1")).statusCode).toBe(
			429,
		);
	});

	test("a request without `X-Neo-Listener: internal` is a 404, whatever else it carries", async () => {
		const { token } = makeToken("read");
		for (const listener of [
			undefined,
			"tunnel",
			"Internal",
			"internal, tunnel",
		]) {
			const res = await h.app.inject({
				method: "POST",
				url: "/mcp",
				headers: {
					...MCP_HEADERS,
					authorization: `Bearer ${token}`,
					...(listener === undefined
						? { "x-neo-listener": "" }
						: { "x-neo-listener": listener }),
				},
				payload: JSON.stringify(list()),
			});
			// a request that says `tunnel` is refused at the front door of the app (403) or by the route (404): never served
			expect([403, 404]).toContain(res.statusCode);
			expect(res.body).not.toContain("tools");
		}
		const bare = await h.app.inject({
			method: "POST",
			url: "/mcp",
			headers: {
				"content-type": "application/json",
				accept: MCP_HEADERS.accept,
				authorization: `Bearer ${token}`,
			},
			payload: JSON.stringify(list()),
		});
		expect(bare.statusCode).toBe(404);
	});

	test("`X-Neo-Listener: internal` counts only from a loopback peer: a LAN peer that sends it is a 404 (review m-1)", async () => {
		const { token } = makeToken("read");
		for (const peer of [
			"192.168.1.50",
			"10.0.0.7",
			"100.64.1.2",
			"::ffff:192.168.1.50",
		]) {
			const res = await rpc(token, list(), {}, peer);
			expect(res.statusCode, peer).toBe(404);
			expect(res.body, peer).not.toContain("tools");
		}
		for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"])
			expect((await rpc(token, list(), {}, peer)).statusCode, peer).toBe(200);
		// a LAN peer is not even counted against the rate limit: it never got that far
		for (let i = 0; i < 8; i++)
			expect(
				(await rpc("neo_wrong", list(), {}, "192.168.1.51")).statusCode,
			).toBe(404);
	});

	test("the other methods are 405 with Allow: POST (before any token is asked for)", async () => {
		for (const method of ["GET", "PUT", "DELETE", "PATCH"] as const) {
			const res = await h.app.inject({
				method,
				url: "/mcp",
				headers: { "x-neo-listener": "internal" },
			});
			expect(res.statusCode, method).toBe(405);
			expect(res.headers.allow).toBe("POST");
		}
	});

	test("a browser's foreign Origin is refused; the panel's own and none at all pass", async () => {
		const { token } = makeToken("read");
		const foreign = await rpc(token, list(), {
			origin: "https://evil.example",
		});
		expect(foreign.statusCode).toBe(403);
		expect((await rpc(token, list(), { origin: ORIGIN })).statusCode).toBe(200);
		expect((await rpc(token, list())).statusCode).toBe(200);
	});

	test("no, wrong, malformed, expired and revoked bearers are 401 with WWW-Authenticate: Bearer", async () => {
		const good = makeToken("read", { lifetime: "30d" });
		const revoked = makeToken("read");
		tokens.revoke(revoked.id);
		const expired = makeToken("read", { lifetime: "30d" });
		const wrong = `${good.token.slice(0, -1)}${good.token.endsWith("a") ? "b" : "a"}`;
		h.clock.now += 31 * DAY;
		const limiterSafe = [
			"127.1.0.1",
			"127.1.0.2",
			"127.1.0.3",
			"127.1.0.4",
			"127.1.0.5",
		];
		const attempts: [string | undefined, string][] = [
			[undefined, "none"],
			[wrong, "wrong"],
			["not-a-token", "malformed"],
			[revoked.token, "revoked"],
			[expired.token, "expired"],
		];
		let n = 0;
		for (const [token, why] of attempts) {
			const res = await rpc(token, list(), {}, limiterSafe[n++]);
			expect(res.statusCode, why).toBe(401);
			expect(res.headers["www-authenticate"], why).toBe("Bearer");
		}
		// the one that is good is let in again at once when its time has not run out (a fresh token)
		const fresh = makeToken("read");
		expect((await rpc(fresh.token, list(), {}, "127.1.0.9")).statusCode).toBe(
			200,
		);
	});

	test("the sixth failure from one address is 429, and a good token from that address is refused too; another address is not", async () => {
		const { token } = makeToken("read");
		for (let i = 0; i < 5; i++)
			expect((await rpc("neo_wrong", list(), {}, "127.2.0.1")).statusCode).toBe(
				401,
			);
		expect((await rpc("neo_wrong", list(), {}, "127.2.0.1")).statusCode).toBe(
			429,
		);
		expect((await rpc(token, list(), {}, "127.2.0.1")).statusCode).toBe(429);
		expect((await rpc(token, list(), {}, "127.2.0.2")).statusCode).toBe(200);
		// a success of another address does not clear this one's count
		expect((await rpc(token, list(), {}, "127.2.0.1")).statusCode).toBe(429);
	});

	test("a good bearer clears the failures of its address: four wrong ones, a good one, then four more are all still 401 (review m-6)", async () => {
		const { token } = makeToken("read");
		const peer = "127.4.0.1";
		for (let i = 0; i < 4; i++)
			expect((await rpc("neo_wrong", list(), {}, peer)).statusCode).toBe(401);
		expect((await rpc(token, list(), {}, peer)).statusCode).toBe(200);
		for (let i = 0; i < 4; i++)
			expect((await rpc("neo_wrong", list(), {}, peer)).statusCode).toBe(401);
		expect((await rpc(token, list(), {}, peer)).statusCode).toBe(200);
		// five in a row still block
		for (let i = 0; i < 5; i++) await rpc("neo_wrong", list(), {}, peer);
		expect((await rpc(token, list(), {}, peer)).statusCode).toBe(429);
	});

	test("a revoke between two calls: the second is a 401", async () => {
		const { id: tokenId, token } = makeToken("read");
		expect((await rpc(token, call("stacks_list"))).statusCode).toBe(200);
		tokens.revoke(tokenId);
		const second = await rpc(token, call("stacks_list"));
		expect(second.statusCode).toBe(401);
		expect(callRows(tokenId)).toHaveLength(1);
	});

	test("a body over 1 MB is a 413 (for a token that is let in), and is never read for one that is not", async () => {
		const { token } = makeToken("read");
		const big = { ...call("stacks_list"), pad: "x".repeat(1_100_000) };
		const refused = await rpc(token, big);
		expect(refused.statusCode).toBe(413);
		const anonymous = await rpc(undefined, big);
		expect(anonymous.statusCode).toBe(401);
		// 1 MB less a little still goes through
		const fits = call("stacks_list", { pad: "x".repeat(900_000) });
		expect((await rpc(token, fits)).statusCode).toBe(200);
	});

	test("the token never reaches a row of the database or a response beyond its hash", async () => {
		const { token } = makeToken("read");
		await rpc(token, call("stacks_list"));
		await rpc("neo_wrong", list(), {}, "127.3.0.1");
		const dump = JSON.stringify([
			h.db.select().from(apiToken).all(),
			h.db.select().from(apiTokenCall).all(),
			h.db.select().from(audit).all(),
		]);
		expect(dump).not.toContain(token);
		expect(dump).not.toContain(token.slice(4));
	});
});

describe("the route on its own", () => {
	test("a request the tunnel ingress handed over is a 404 even with the internal header", async () => {
		const app = Fastify();
		app.addHook("onRequest", async (request) => {
			if (request.headers["x-test-ingress"] === "1")
				markTunnelRequest(request.raw, { subject: "s", email: "e@example" });
		});
		const limiter = new RateLimiter();
		registerMcpRoute(app, {
			tokens,
			limiter,
			makeContext: () => ({ ip: "127.9.0.1", peer: "127.9.0.1" }) as never,
			registry: { tools: () => [], tool: () => undefined } as never,
			assistant: {} as never,
			originAllowed: () => true,
			log: () => undefined,
			clock: () => h.clock.now,
			version: "1",
		});
		const { token } = makeToken("read");
		const headers = { ...MCP_HEADERS, authorization: `Bearer ${token}` };
		const tunnel = await app.inject({
			method: "POST",
			url: "/mcp",
			headers: { ...headers, "x-test-ingress": "1" },
			payload: JSON.stringify(list()),
		});
		expect(tunnel.statusCode).toBe(404);
		const main = await app.inject({
			method: "POST",
			url: "/mcp",
			headers,
			payload: JSON.stringify(list()),
		});
		expect(main.statusCode).toBe(200);
		await app.close();
	});

	test("a token revoked after the request was let in (between the hook and the handler) gets `no longer valid`, not a run (review m-9)", async () => {
		const app = Fastify();
		let ran = false;
		const { token, id: tokenId } = makeToken("read");
		// `isActive` says no from the handler on: `authenticate` (the hook) has already let the request in
		const wrapped = {
			...tokens,
			isActive: () => false,
		} as unknown as TokenService;
		registerMcpRoute(app, {
			tokens: wrapped,
			limiter: new RateLimiter(),
			makeContext: () => ({ ip: "127.9.0.1", peer: "127.9.0.1" }) as never,
			registry: {
				tools: () => [
					{
						name: "stacks_list",
						description: "d",
						risk: "read",
						input: z.object({}),
						execute: async () => {
							ran = true;
							return { text: "ran" };
						},
					},
				],
				tool: () => undefined,
			} as never,
			assistant: {} as never,
			originAllowed: () => true,
			log: () => undefined,
			clock: () => h.clock.now,
			version: "1",
		});
		const res = await app.inject({
			method: "POST",
			url: "/mcp",
			headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
			payload: JSON.stringify(call("stacks_list")),
		});
		expect(res.statusCode).toBe(200);
		expect(textOf(res)).toBe("This token is no longer valid.");
		expect(isError(res)).toBe(true);
		expect(ran).toBe(false);
		expect(callRows(tokenId)).toEqual([
			expect.objectContaining({
				outcome: "refused",
				reason: "This token is no longer valid.",
			}),
		]);
		await app.close();
	});

	test("the tunnel ingress app does not serve /mcp", async () => {
		const { createIngressApp } = await import("../ingress/app.js");
		expect(createIngressApp).toBeTypeOf("function");
		const source = readFileSync(
			new URL("../ingress/app.ts", import.meta.url),
			"utf8",
		);
		expect(source).not.toMatch(/\/mcp|registerMcpRoute/);
	});

	test("the summary of a call is the tool and the one target it names, never the raw input", () => {
		expect(summaryOf("stack_get", { name: "web", secret: "s3cr3t" })).toBe(
			"stack_get web",
		);
		expect(
			summaryOf("files_read", { path: "a/b.txt", scope: { stack: "w" } }),
		).toBe("files_read a/b.txt");
		expect(summaryOf("machine_power", { machine: "vm1", action: "stop" })).toBe(
			"machine_power vm1",
		);
		expect(summaryOf("stacks_list", {})).toBe("stacks_list");
		expect(summaryOf("x", null)).toBe("x");
		expect(
			summaryOf("x", { name: "n".repeat(500) }).length,
		).toBeLessThanOrEqual(110);
	});
});
