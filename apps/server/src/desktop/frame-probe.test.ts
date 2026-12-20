import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { GatewayRoute } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { probeRoute } from "./frame-probe.js";

describe("probeRoute", () => {
	let server: Server | undefined;
	afterEach(async () => {
		await new Promise((r) => (server ? server.close(r) : r(null)));
		server = undefined;
	});

	const route = (
		over: Partial<GatewayRoute["upstream"]> = {},
		auth: GatewayRoute["auth"] = "none",
	): GatewayRoute => ({
		id: "aaaaaaaaaaaa",
		label: "notes",
		listener: "internal",
		owner: { kind: "stack", id: "notes" },
		upstream: {
			host: "127.0.0.1",
			port: 80,
			scheme: "http",
			tlsInsecure: false,
			...over,
		},
		access: { kind: "any" },
		auth,
		createdAt: 1,
		updatedAt: 1,
	});

	async function listen(
		handler: Parameters<typeof createServer>[1],
	): Promise<number> {
		server = createServer(handler);
		await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
		return (server.address() as AddressInfo).port;
	}

	test("a GET of / straight to the upstream, no cookie and no credential, reading only the headers", async () => {
		const seen: Record<string, unknown>[] = [];
		const port = await listen((req, res) => {
			seen.push({ url: req.url, method: req.method, headers: req.headers });
			res.writeHead(200, { "x-frame-options": "SAMEORIGIN" });
			res.end("<html>secret body</html>");
		});
		const result = await probeRoute(route({ port }), { clock: () => 42 });
		expect(result).toMatchObject({ frame: "ok", checkedAt: 42 });
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ url: "/", method: "GET" });
		const headers = seen[0]?.headers as Record<string, string>;
		expect(Object.keys(headers).sort()).toEqual([
			"accept",
			"connection",
			"host",
		]);
	});

	test("the app's own framing headers do not decide: the gateway replaces them (FA)", async () => {
		const policies: Array<Record<string, string>> = [
			{ "x-frame-options": "DENY" },
			{ "x-frame-options": "SAMEORIGIN" },
			{ "x-frame-options": "ALLOW-FROM https://x.test" },
			{ "content-security-policy": "frame-ancestors 'none'" },
			{
				"x-frame-options": "DENY",
				"content-security-policy": "frame-ancestors 'self'",
			},
		];
		for (const auth of ["none", "neo"] as const) {
			for (const headers of policies) {
				const port = await listen((_req, res) => {
					res.writeHead(200, headers);
					res.end();
				});
				const result = await probeRoute(route({ port }, auth), {
					clock: () => 1,
				});
				expect(result.frame, `${auth} ${JSON.stringify(headers)}`).toBe("ok");
				await new Promise((r) => server?.close(r));
				server = undefined;
			}
		}
	});

	test("an error status still means the app answered", async () => {
		const port = await listen((_req, res) => {
			res.writeHead(503);
			res.end();
		});
		expect((await probeRoute(route({ port }), { clock: () => 1 })).frame).toBe(
			"ok",
		);
	});

	test("a redirect is not followed and decides nothing", async () => {
		let hits = 0;
		const port = await listen((_req, res) => {
			hits++;
			res.writeHead(302, { location: "http://127.0.0.1:1/login" });
			res.end();
		});
		const result = await probeRoute(route({ port }), { clock: () => 1 });
		expect(result.frame).toBe("unknown");
		expect(hits).toBe(1);
	});

	test("a refused connection or a timeout is unknown, not an error", async () => {
		const result = await probeRoute(route({ port: 1 }), {
			clock: () => 1,
			timeoutMs: 200,
		});
		expect(result).toEqual({
			frame: "unknown",
			checkedAt: 1,
			detail: "The app did not answer",
		});
		const hang = await listen(() => undefined);
		const slow = await probeRoute(route({ port: hang }), {
			clock: () => 1,
			timeoutMs: 100,
		});
		expect(slow.frame).toBe("unknown");
	});

	test("no header at all: ok", async () => {
		const port = await listen((_req, res) => res.end("hi"));
		expect((await probeRoute(route({ port }), { clock: () => 1 })).frame).toBe(
			"ok",
		);
	});
});
