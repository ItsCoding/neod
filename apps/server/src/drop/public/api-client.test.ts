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
