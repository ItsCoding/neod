import {
	existsSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeInbox } from "./inbox.js";
import { BridgeServer, bridgeSocketPath } from "./server.js";

const A = "11111111-1111-4111-8111-111111111111";
const TOKENS: Record<string, string> = { host: "host-token", vm1: "vm1-token" };

let dir: string;
let now: number;
let inbox: BridgeInbox;
let server: BridgeServer;
let verified: { target: string; token: string }[];

beforeEach(() => {
	dir = mkdtempSync("/tmp/cv-");
	now = 1_000_000;
	verified = [];
	inbox = new BridgeInbox({ now: () => now });
	server = new BridgeServer({
		inbox,
		dir,
		verify: (target, token) => {
			verified.push({ target, token });
			return TOKENS[target] === token;
		},
	});
});
afterEach(async () => {
	await server.stop();
	rmSync(dir, { recursive: true, force: true });
});

function call(
	socketPath: string,
	options: {
		method?: string;
		path?: string;
		token?: string | null;
		body?: unknown;
		raw?: string;
		contentType?: string | null;
	} = {},
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const payload =
			options.raw ??
			(options.body !== undefined ? JSON.stringify(options.body) : "");
		const headers: Record<string, string> = {};
		if (options.contentType !== null)
			headers["content-type"] = options.contentType ?? "application/json";
		if (options.token !== null)
			headers.authorization = `Bearer ${options.token ?? "host-token"}`;
		if (payload) headers["content-length"] = String(Buffer.byteLength(payload));
		const req = request(
			{
				socketPath,
				method: options.method ?? "POST",
				path: options.path ?? "/claude-bridge/poll",
				headers,
			},
			(res) => {
				let body = "";
				res.on("data", (d) => {
					body += d;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
			},
		);
		req.on("error", (error) => {
			// the server may close the connection while a big body is still being written
			if (
				(error as NodeJS.ErrnoException).code === "EPIPE" ||
				(error as NodeJS.ErrnoException).code === "ECONNRESET"
			)
				resolve({ status: 413, body: "" });
			else reject(error);
		});
		req.end(payload);
	});
}

const poll = (over: Record<string, unknown> = {}) => ({
	v: 1,
	session: A,
	state: "idle",
	paused: false,
	acks: [],
	...over,
});

describe("BridgeServer", () => {
	it("answers a poll with the session's next message", async () => {
		const path = await server.listen("host");
		const sent = inbox.enqueue(
			{ target: "host", claudeSession: A },
			{ kind: "prompt", text: "hi", clientId: "c1", owner: "o", audit: {} },
		);
		const res = await call(path, { body: poll() });
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body)).toEqual({
			v: 1,
			messages: [{ id: sent.id, kind: "prompt", text: "hi" }],
		});
		expect(inbox.sends({ target: "host", claudeSession: A })[0]?.state).toBe(
			"offered",
		);
	});

	it("refuses a wrong token, a big body, bad JSON and everything else", async () => {
		const path = await server.listen("host");
		expect((await call(path, { token: "wrong", body: poll() })).status).toBe(
			401,
		);
		expect((await call(path, { token: null, body: poll() })).status).toBe(401);
		expect(
			(await call(path, { raw: "x".repeat(5 * 1024 * 1024) })).status,
		).toBe(413);
		expect((await call(path, { raw: "{not json" })).status).toBe(400);
		expect((await call(path, { body: { v: 2 } })).status).toBe(400);
		expect(
			(await call(path, { raw: "plain", contentType: "text/plain" })).status,
		).toBeGreaterThanOrEqual(400);
		expect((await call(path, { method: "GET", token: null })).status).toBe(404);
		expect((await call(path, { path: "/other", body: poll() })).status).toBe(
			404,
		);
		// nothing it answers carries the body or the header back
		const bad = await call(path, { token: "wrong", body: poll() });
		expect(bad.body).toBe("{}");
		expect((await call(path, { raw: "{not json" })).body).toBe("{}");
		// the server is still fine
		expect((await call(path, { body: poll() })).status).toBe(200);
	});

	it("does not parse a body before the token is right", async () => {
		const path = await server.listen("host");
		const res = await call(path, { token: "wrong", raw: "{not json" });
		expect(res.status).toBe(401);
	});

	it("caps the command list", async () => {
		const path = await server.listen("host");
		const commands = Array.from({ length: 8_000 }, (_, i) => ({
			name: `c${i}`,
			description: "d",
			source: "p",
		}));
		const res = await call(path, { body: poll({ commands }) });
		expect(res.status).toBe(200);
		expect(
			inbox.presence({ target: "host", claudeSession: A })?.commands,
		).toHaveLength(300);
	});

	it("a token of one machine does not open another machine's socket", async () => {
		const host = await server.listen("host");
		const vm = await server.listen("vm1");
		expect(host).not.toBe(vm);
		expect(
			(await call(host, { token: "vm1-token", body: poll() })).status,
		).toBe(401);
		expect((await call(vm, { token: "vm1-token", body: poll() })).status).toBe(
			200,
		);
		// a poll on a machine's socket is that machine's presence only
		expect(inbox.loaded({ target: "vm1", claudeSession: A })).toBe(true);
		expect(inbox.loaded({ target: "host", claudeSession: A })).toBe(false);
		expect(verified.map((v) => v.target)).toContain("vm1");
	});

	it("the socket is 0600 in a 0700 directory, and a stale socket is replaced", async () => {
		const path = bridgeSocketPath(dir, "host");
		// a socket a crashed neo left: replaced; another kind of file: the listen fails
		const stale = await server.listen("host");
		expect(stale).toBe(path);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(await server.listen("host")).toBe(path); // idempotent
		const other = new BridgeServer({ inbox, dir, verify: () => true });
		writeFileSync(bridgeSocketPath(dir, "vm1"), "not a socket");
		await expect(other.listen("vm1")).rejects.toThrow();
		await other.stop();
	});

	it("makes its own private folder when none is given", async () => {
		const own = new BridgeServer({ inbox, verify: () => true });
		const path = await own.listen("host");
		expect(path).toMatch(/^\/tmp\/cv-b-[A-Za-z0-9]+\/b-host\.sock$/);
		expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
		await own.stop();
		expect(existsSync(path)).toBe(false);
		expect(existsSync(join(path, ".."))).toBe(false);
	});

	it("unlisten closes the socket file", async () => {
		const path = await server.listen("host");
		await server.unlisten("host");
		expect(existsSync(path)).toBe(false);
		await expect(call(path, { body: poll() })).rejects.toThrow();
		expect(await server.listen("host")).toBe(path);
		expect((await call(path, { body: poll() })).status).toBe(200);
	});

	it("refuses a socket path that is too long or has odd characters", () => {
		expect(() => bridgeSocketPath(dir, "a".repeat(100))).toThrow();
		expect(() => bridgeSocketPath(dir, "../x")).toThrow();
		expect(() => bridgeSocketPath(dir, "a b")).toThrow();
	});
});
