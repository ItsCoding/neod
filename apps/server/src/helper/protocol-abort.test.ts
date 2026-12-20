import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Handlers, OpContext } from "./ops.js";
import { createHelperServer, type ProtocolDeps } from "./protocol.js";

// A long operation (disk.scan) is ended by its client in two ways: a `stop` line after the request (the handler wraps up and
// still answers) and a closed connection (nobody is listening any more). An operation whose timer ran out is ended too.

let dir: string;
let closers: Array<() => void> = [];
let rigs = 0;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-helper-abort-"));
});
afterEach(() => {
	for (const close of closers) close();
	closers = [];
	rmSync(dir, { recursive: true, force: true });
});

const RESULT = {
	root: "/srv",
	fsType: "ext4",
	device: "d",
	total: { disk: 1, size: 1 },
	files: 0,
	dirs: 1,
	unreadable: 0,
	complete: false,
	tree: { name: "/srv", disk: 1, size: 1, dir: true },
};
const ARGS = { root: "/srv", maxMs: 60_000, allowedNas: [] };

async function rig(
	handler: (ctx: OpContext | undefined) => Promise<unknown>,
	over: Partial<ProtocolDeps> = {},
) {
	const handlers = {
		"disk.scan": async (_args: unknown, ctx?: OpContext) => handler(ctx),
	} as unknown as Handlers;
	const helper = createHelperServer({
		handlers,
		audit: () => {},
		...over,
	});
	const socket = join(dir, `h${++rigs}.sock`);
	await new Promise<void>((resolve) => helper.server.listen(socket, resolve));
	closers.push(() => helper.server.close());
	return socket;
}

const request = `${JSON.stringify({ v: 1, id: "s1", op: "disk.scan", args: ARGS })}\n`;

function open(socket: string): {
	s: Socket;
	out: () => string;
	closed: Promise<void>;
} {
	const s = connect(socket);
	let out = "";
	s.on("data", (d) => {
		out += d.toString();
	});
	const closed = new Promise<void>((resolve) => s.on("close", () => resolve()));
	s.on("error", () => {});
	return { s, out: () => out, closed };
}

const until = async (what: () => boolean, ms = 3000): Promise<void> => {
	const end = Date.now() + ms;
	while (!what()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 10));
	}
};

describe("a request's signal", () => {
	test("is given to the handler and is not aborted for a request that simply finishes", async () => {
		let seen: AbortSignal | undefined;
		const socket = await rig(async (ctx) => {
			seen = ctx?.signal;
			return RESULT;
		});
		const c = open(socket);
		c.s.write(request);
		await c.closed;
		expect(JSON.parse(c.out().split("\n")[0] ?? "")).toMatchObject({
			ok: true,
		});
		expect(seen).toBeDefined();
		expect(seen?.aborted).toBe(false);
	});

	test("a `stop` line after the request aborts it, and the handler's answer still arrives", async () => {
		let signal: AbortSignal | undefined;
		const socket = await rig(async (ctx) => {
			signal = ctx?.signal;
			await new Promise<void>((resolve) =>
				ctx?.signal.addEventListener("abort", () => resolve()),
			);
			return RESULT;
		});
		const c = open(socket);
		c.s.write(request);
		await until(() => signal !== undefined);
		expect(signal?.aborted).toBe(false);
		c.s.write("stop\n");
		await c.closed;
		expect(signal?.aborted).toBe(true);
		expect(JSON.parse(c.out().split("\n")[0] ?? "")).toMatchObject({
			ok: true,
			result: { complete: false },
		});
	});

	test("a `stop` line that comes in the same chunk as the request is not lost (review m-6)", async () => {
		let aborted: boolean | undefined;
		const socket = await rig(async (ctx) => {
			aborted = ctx?.signal.aborted;
			await new Promise<void>((resolve) => {
				if (ctx?.signal.aborted) resolve();
				else ctx?.signal.addEventListener("abort", () => resolve());
			});
			return RESULT;
		});
		const c = open(socket);
		c.s.write(`${request}stop\n`);
		await c.closed;
		expect(aborted).toBe(true);
		expect(JSON.parse(c.out().split("\n")[0] ?? "")).toMatchObject({
			ok: true,
		});
	});

	test("other bytes in the chunk of the request are still ignored", async () => {
		let aborted: boolean | undefined;
		const socket = await rig(async (ctx) => {
			aborted = ctx?.signal.aborted;
			return RESULT;
		});
		const c = open(socket);
		c.s.write(`${request}stop now\nstop`);
		await c.closed;
		expect(aborted).toBe(false);
	});

	test("any other bytes after the request are ignored", async () => {
		let signal: AbortSignal | undefined;
		let release: () => void = () => {};
		const socket = await rig(async (ctx) => {
			signal = ctx?.signal;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return RESULT;
		});
		const c = open(socket);
		c.s.write(request);
		await until(() => signal !== undefined);
		c.s.write("stopp\n");
		c.s.write("hello\n");
		c.s.write(`${"x".repeat(100_000)}\n`);
		c.s.write("not stop\n");
		await new Promise((r) => setTimeout(r, 100));
		expect(signal?.aborted).toBe(false);
		release();
		await c.closed;
		expect(JSON.parse(c.out().split("\n")[0] ?? "")).toMatchObject({
			ok: true,
		});
	});

	test("closing the connection aborts it", async () => {
		let signal: AbortSignal | undefined;
		const socket = await rig(async (ctx) => {
			signal = ctx?.signal;
			await new Promise<void>((resolve) =>
				ctx?.signal.addEventListener("abort", () => resolve()),
			);
			return RESULT;
		});
		const c = open(socket);
		c.s.write(request);
		await until(() => signal !== undefined);
		c.s.destroy();
		await until(() => signal?.aborted === true);
	});

	test("the kill timer of the operation aborts it and the caller hears UNAVAILABLE", async () => {
		let signal: AbortSignal | undefined;
		const socket = await rig(
			async (ctx) => {
				signal = ctx?.signal;
				await new Promise<void>((resolve) =>
					ctx?.signal.addEventListener("abort", () => resolve()),
				);
				return RESULT;
			},
			{ timeoutFor: () => 150 },
		);
		const c = open(socket);
		c.s.write(request);
		await c.closed;
		expect(signal?.aborted).toBe(true);
		expect(JSON.parse(c.out().split("\n")[0] ?? "")).toMatchObject({
			ok: false,
			error: { code: "UNAVAILABLE" },
		});
	});
});
