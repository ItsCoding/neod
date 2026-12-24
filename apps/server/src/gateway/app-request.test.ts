import { createServer, request as httpRequest, type Server } from "node:http";
import type { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { APP_REQUEST_TIMEOUT_MS, appRequest } from "./app-request.js";

const HOST = "immich.lab.example.net";
const servers: Server[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});

/** A gateway played by a plain server: the request is the same but for the TLS in front of it. */
async function gateway(
	handle: Parameters<typeof createServer>[1],
): Promise<number> {
	const server = createServer(handle);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return (server.address() as AddressInfo).port;
}

const ask = (port: number, over: Record<string, unknown> = {}) =>
	appRequest(
		"127.0.0.1",
		HOST,
		{ method: "GET", path: "/api/things?page=2", headers: {} },
		{ limit: 100, port, send: httpRequest, ...over },
	);

describe("a request to an app through the gateway", () => {
	test("asks the gateway's own address under the app's name, and follows nothing", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const port = await gateway((request, response) => {
			let body = "";
			request.on("data", (part) => {
				body += part;
			});
			request.on("end", () => {
				seen.push({
					method: request.method,
					url: request.url,
					host: request.headers.host,
					cookie: request.headers.cookie,
					length: request.headers["content-length"],
					body,
				});
				response.writeHead(302, {
					location: "https://elsewhere.example.com/x",
					"content-type": "text/html",
					"set-cookie": ["a=1", "b=2"],
				});
				response.end("moved");
			});
		});
		const reply = await appRequest(
			"127.0.0.1",
			HOST,
			{
				method: "POST",
				path: "/api/things?page=2",
				// a host of the caller's own is not sent
				headers: { cookie: "c=1", host: "other.example.com" },
				body: "ü",
			},
			{ limit: 100, port, send: httpRequest },
		);
		expect(seen).toEqual([
			{
				method: "POST",
				url: "/api/things?page=2",
				host: HOST,
				cookie: "c=1",
				length: "2",
				body: "ü",
			},
		]);
		expect(reply).toEqual({
			status: 302,
			contentType: "text/html",
			location: "https://elsewhere.example.com/x",
			setCookie: ["a=1", "b=2"],
			body: Buffer.from("moved"),
			truncated: false,
		});
	});

	test("goes over TLS to port 443 with the app's name", async () => {
		const options: unknown[] = [];
		const reply = await appRequest(
			"192.168.1.2",
			HOST,
			{ method: "GET", path: "/", headers: {} },
			{
				limit: 1,
				send: ((given: unknown) => {
					options.push(given);
					throw new Error("not sent");
				}) as unknown as typeof httpsRequest,
			},
		);
		expect(reply).toBeNull();
		expect(options[0]).toMatchObject({
			host: "192.168.1.2",
			port: 443,
			servername: HOST,
			headers: { host: HOST },
		});
	});

	test("stops reading at the limit", async () => {
		const port = await gateway((_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			response.write("x".repeat(60));
			response.write("y".repeat(60));
			// never ends: what is read is enough
		});
		const reply = await ask(port);
		expect(reply?.truncated).toBe(true);
		expect(reply?.body).toHaveLength(100);
	});

	test("answers null after 30 seconds, or what was set", async () => {
		expect(APP_REQUEST_TIMEOUT_MS).toBe(30_000);
		const port = await gateway(() => {});
		expect(await ask(port, { timeoutMs: 50 })).toBeNull();
	});

	test("a whole answer that only trickles is cut off too", async () => {
		const port = await gateway((_request, response) => {
			response.writeHead(200);
			const timer = setInterval(() => response.write("."), 10);
			response.on("close", () => clearInterval(timer));
		});
		expect(await ask(port, { timeoutMs: 80 })).toBeNull();
	});

	test("answers null when nobody listens", async () => {
		expect(await ask(1)).toBeNull();
	});
});
