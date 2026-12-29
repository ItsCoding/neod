import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SocketApi } from "./api-client.js";

let dir: string;
let server: Server;
let socket: string;
let api: SocketApi | undefined;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-api-client-"));
	socket = join(dir, "api.sock");
	// neo that takes every request and never answers it
	server = createServer(() => {});
	await new Promise<void>((resolve) => server.listen(socket, resolve));
});
afterEach(async () => {
	api?.close();
	api = undefined;
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	rmSync(dir, { recursive: true, force: true });
});

describe("a room stream that neod does not answer", () => {
	test("gives up after its start limit, so a full pool fails fast for the next page", async () => {
		api = new SocketApi(socket, 100);
		const started = Date.now();
		await expect(
			api.forward({
				method: "GET",
				path: "/room/events",
				grant: "g",
				ip: "203.0.113.9",
				stream: true,
			}),
		).rejects.toThrow(/did not answer/);
		expect(Date.now() - started).toBeLessThan(2000);
	});
});

describe("downloads that stay open", () => {
	test("take no connection from the pages: a link still opens while hundreds of them hang", async () => {
		server.removeAllListeners("request");
		server.on("request", (request, response) => {
			if (request.url === "/config")
				response.end(JSON.stringify({ hostname: "drop.example.test" }));
			// every other call hangs
		});
		const client = new SocketApi(socket);
		api = client;
		const hanging = Array.from({ length: 300 }, () =>
			client
				.forward({
					method: "GET",
					path: "/item/x/content",
					grant: "g",
					ip: "203.0.113.9",
					transfer: true,
				})
				.catch(() => undefined),
		);
		expect(await client.config()).toEqual({ hostname: "drop.example.test" });
		client.close();
		server.closeAllConnections();
		void hanging;
	});

	test("a short call that gets no connection gives up at its time limit", async () => {
		const client = new SocketApi(socket);
		api = client;
		const call = (timeoutMs?: number) =>
			client.forward({
				method: "GET",
				path: "/link",
				grant: "g",
				ip: "203.0.113.9",
				...(timeoutMs === undefined ? {} : { timeoutMs }),
			});
		for (let i = 0; i < 64; i++) call().catch(() => undefined);
		await expect(call(100)).rejects.toThrow(/did not answer/);
	});
});
