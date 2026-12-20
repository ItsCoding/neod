import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { HookAnswer } from "../git/service.js";
import { createIngressApp } from "./app.js";
import { HookRateLimit } from "./hooks-route.js";

let app: FastifyInstance;
let seen: { hookId: string; raw: Buffer; headers: Record<string, unknown> }[];
let audited: { reason: string; ip: string; target?: string }[];
let answer: HookAnswer;
let now: number;

beforeEach(async () => {
	seen = [];
	audited = [];
	now = 0;
	answer = { status: 202, body: { result: "queued" }, hookId: "h".repeat(22) };
	app = await createIngressApp({
		hooks: {
			handleHook: async (hookId, headers, raw) => {
				seen.push({ hookId, raw, headers });
				return answer;
			},
		},
		clock: () => now,
		audit: (reason, ip, target) => audited.push({ reason, ip, target }),
	});
});
afterEach(async () => {
	await app.close();
});

const TUNNEL = {
	"x-neo-listener": "tunnel",
	"x-forwarded-for": "198.51.100.7",
};
const post = (
	url: string,
	payload: string | Buffer,
	headers: Record<string, string> = {},
) =>
	app.inject({
		method: "POST",
		url,
		payload,
		headers: { ...TUNNEL, ...headers },
	});
const HOOK = `/hooks/git/${"h".repeat(22)}`;

describe("tunnel ingress listener", () => {
	test("a request without X-Neo-Listener: tunnel is 403 and reaches no handler", async () => {
		for (const headers of [
			{},
			{ "x-neo-listener": "internal" },
			{ "x-neo-listener": "Tunnel" },
		]) {
			const res = await app.inject({
				method: "POST",
				url: HOOK,
				payload: "{}",
				headers,
			});
			expect(res.statusCode).toBe(403);
		}
		const get = await app.inject({ method: "GET", url: "/trpc/auth.me" });
		expect(get.statusCode).toBe(403);
		expect(seen).toEqual([]);
	});

	test("everything but the hooks route is 404, /trpc and the panel included", async () => {
		for (const url of [
			"/trpc/stacks.list",
			"/",
			"/api/docker/logs/x.txt",
			"/hooks/other/x",
			"/healthz",
		]) {
			const res = await app.inject({ method: "GET", url, headers: TUNNEL });
			expect(res.statusCode).toBe(404);
		}
		const wrongMethod = await app.inject({
			method: "GET",
			url: HOOK,
			headers: TUNNEL,
		});
		expect(wrongMethod.statusCode).toBe(404);
		const trpc = await post("/trpc/stacks.deploy", "{}");
		expect(trpc.statusCode).toBe(404);
	});

	test("the handler gets the body exactly as it came, whatever the content type", async () => {
		const raw = Buffer.from('{ "ref" :  "refs/heads/main" ,\n"x": [1,2] }\n');
		const mac = `sha256=${createHmac("sha256", "k").update(raw).digest("hex")}`;
		for (const type of [
			"application/json",
			"application/x-www-form-urlencoded",
			"text/plain",
			"application/octet-stream",
		]) {
			seen = [];
			const res = await post(HOOK, raw, {
				"content-type": type,
				"x-hub-signature-256": mac,
			});
			expect(res.statusCode).toBe(202);
			expect(seen[0]?.raw.equals(raw)).toBe(true);
			expect(seen[0]?.headers["x-hub-signature-256"]).toBe(mac);
		}
		expect(res202(await post(HOOK, ""))).toBe(true);
		expect(seen.at(-1)?.raw.length).toBe(0);
	});

	test("the answer of the handler is passed through, a refusal is audited with the client address", async () => {
		answer = {
			status: 401,
			body: { error: "invalid signature" },
			refused: "bad-signature",
			hookId: "h".repeat(22),
		};
		const res = await post(HOOK, "{}");
		expect(res.statusCode).toBe(401);
		expect(res.json()).toEqual({ error: "invalid signature" });
		expect(audited).toEqual([
			{ reason: "bad-signature", ip: "198.51.100.7", target: "h".repeat(22) },
		]);
	});

	test("a forwarded address is trusted from the loopback peer only and must be an address", async () => {
		answer = {
			status: 401,
			body: { error: "invalid signature" },
			refused: "unknown-hook",
			hookId: null,
		};
		await post(HOOK, "{}", { "x-forwarded-for": "not an ip" });
		expect(audited.at(-1)?.ip).toBe("127.0.0.1");
	});

	test("a 2 MiB body is refused before any handler", async () => {
		const res = await post(HOOK, Buffer.alloc(2 * 1024 * 1024, 97));
		expect(res.statusCode).toBe(413);
		expect(seen).toEqual([]);
	});

	test("30 requests a minute per hook id, then 429; the window passes; another hook id is unaffected", async () => {
		for (let i = 0; i < 30; i++)
			expect((await post(HOOK, "{}")).statusCode).toBe(202);
		const limited = await post(HOOK, "{}");
		expect(limited.statusCode).toBe(429);
		expect(audited.at(-1)?.reason).toBe("rate-limit");
		expect((await post(`/hooks/git/${"g".repeat(22)}`, "{}")).statusCode).toBe(
			202,
		);
		now += 61_000;
		expect((await post(HOOK, "{}")).statusCode).toBe(202);
	});

	test("a hook id longer than the limit is refused without reaching the handler", async () => {
		const res = await post(`/hooks/git/${"x".repeat(100)}`, "{}");
		expect(res.statusCode).toBe(429);
		expect(seen).toEqual([]);
	});
});

const res202 = (res: { statusCode: number }) => res.statusCode === 202;

describe("HookRateLimit", () => {
	test("300 a minute overall, however many hook ids", () => {
		let t = 0;
		const limit = new HookRateLimit(() => t);
		let allowed = 0;
		for (let i = 0; i < 400; i++) if (limit.take(`id-${i % 50}`)) allowed += 1;
		expect(allowed).toBe(300);
		t += 60_000;
		expect(limit.take("id-1")).toBe(true);
	});
});
