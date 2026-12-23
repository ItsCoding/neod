import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { openTrpcSocket } from "../integration-real/trpc-ws.mjs";

// tests/integration-real/trpc-ws.mjs: the tRPC WebSocket of the real-host test clients. The server of neod keeps a /trpc socket
// alive like tRPC's own server (app.ts keepAlive): the text "PING" every `pingMs`, the socket closed when no "PONG" comes within
// `pongWaitMs`. Here that server runs with 40 ms and 150 ms instead of 30 s and 5 s, so a client that does not answer is cut off
// after about 190 ms, as a real client is after about 35 s.
const requireWs = createRequire(
	join(import.meta.dirname, "..", "..", "apps", "server", "package.json"),
);
const { WebSocketServer } = requireWs("ws") as {
	WebSocketServer: new (o: {
		port: number;
	}) => {
		address(): AddressInfo;
		on(event: "connection", cb: (socket: FakeSocket) => void): void;
		close(): void;
	};
};
interface FakeSocket {
	send(data: string): void;
	close(): void;
	on(event: "message", cb: (data: Buffer) => void): void;
	on(event: "close", cb: () => void): void;
}

const PING_MS = 40;
const PONG_WAIT_MS = 150;
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

function keepAliveServer() {
	const seen = { pongs: 0, closedForSilence: false, closed: false };
	const server = new WebSocketServer({ port: 0 });
	cleanups.push(() => server.close());
	server.on("connection", (socket) => {
		let lastPong = Date.now();
		socket.on("message", (data) => {
			if (data.toString() === "PONG") {
				seen.pongs += 1;
				lastPong = Date.now();
			}
		});
		socket.on("close", () => {
			seen.closed = true;
			clearInterval(timer);
		});
		const timer = setInterval(() => {
			if (Date.now() - lastPong > PONG_WAIT_MS + PING_MS) {
				seen.closedForSilence = true;
				socket.close();
				return;
			}
			socket.send("PING");
		}, PING_MS);
		cleanups.push(() => clearInterval(timer));
		socket.send(JSON.stringify({ result: { data: "first" } }));
	});
	return { seen, port: server.address().port };
}

describe("openTrpcSocket", () => {
	test("answers every PING, keeps the socket open across several keep-alive rounds, and hands only the real replies on", async () => {
		const { seen, port } = keepAliveServer();
		const replies: unknown[] = [];
		const ws = openTrpcSocket(
			{
				base: `http://127.0.0.1:${port}`,
				origin: "http://localhost:8080",
				cookie: "c=1",
			},
			(reply: unknown) => replies.push(reply),
		);
		cleanups.push(() => ws.close());
		// five rounds of keep-alive, well past the time after which a silent client is closed
		await vi.waitFor(() => expect(seen.pongs).toBeGreaterThanOrEqual(5), {
			timeout: 5000,
			interval: 10,
		});
		expect(seen.closedForSilence).toBe(false);
		expect(seen.closed).toBe(false);
		expect(ws.readyState).toBe(WebSocket.OPEN);
		expect(replies).toEqual([{ result: { data: "first" } }]);
	});

	test("a client that does not answer is the one the server cuts off (what the old clients did)", async () => {
		const { seen, port } = keepAliveServer();
		const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`);
		cleanups.push(() => ws.close());
		await vi.waitFor(() => expect(seen.closedForSilence).toBe(true), {
			timeout: 5000,
			interval: 10,
		});
		expect(seen.pongs).toBe(0);
	});
});
