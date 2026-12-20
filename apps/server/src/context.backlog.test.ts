import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { contextFor } from "./context.js";

// `changes()` (routers/changes.ts) holds a subscription back while the socket's write buffer is high, and reads that buffer through
// `ctx.backlog`. The tRPC adapter hands the connection's `ws` socket to the context as `res`: if that object stopped having
// `bufferedAmount`, the wait would silently turn into a no-op. This builds the context from a real ws socket.

const open: Array<() => void> = [];
afterEach(() => {
	for (const close of open.splice(0)) close();
});

async function serverSide(): Promise<WebSocket> {
	const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
	open.push(() => server.close());
	await new Promise<void>((resolve) => server.once("listening", resolve));
	const { port } = server.address() as AddressInfo;
	const accepted = new Promise<WebSocket>((resolve) =>
		server.once("connection", resolve),
	);
	const client = new WebSocket(`ws://127.0.0.1:${port}`);
	client.on("error", () => {});
	open.push(() => client.close());
	const socket = await accepted;
	await new Promise<void>((resolve) => client.once("open", resolve));
	open.push(() => socket.terminate());
	return socket;
}

const build = () =>
	contextFor(
		{
			auth: { validate: () => null, otherNetwork: () => false },
			config: { cookieSecure: false },
		} as never,
		{} as never,
		{} as never,
		{} as never,
		{} as never,
		{} as never,
		{} as never,
		{ clientIp: () => "127.0.0.1", allowedOrigins: () => [] } as never,
		{ classify: () => "lan" } as never,
	);

describe("ctx.backlog on a real WebSocket", () => {
	it("reads the socket's own write buffer", async () => {
		const socket = await serverSide();
		const ctx = build()({
			req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } },
			res: socket,
		} as never);
		expect(typeof ctx.backlog).toBe("function");
		expect(ctx.backlog?.()).toBe(socket.bufferedAmount);
		expect(ctx.backlog?.()).toBe(0);
	});

	it("a plain HTTP response has none", () => {
		const ctx = build()({
			req: { headers: {}, socket: { remoteAddress: "127.0.0.1" } },
			res: { header: () => ({}) },
		} as never);
		expect(ctx.backlog).toBeUndefined();
	});
});
