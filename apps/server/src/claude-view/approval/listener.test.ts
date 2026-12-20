import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalConnection } from "./inbox.js";
import { listenApprovals, localSocketPath } from "./listener.js";

let dir: string;
const opened: { close(): Promise<void> }[] = [];
const clients: Socket[] = [];

beforeEach(() => {
	dir = mkdtempSync("/tmp/cv-al-");
});
afterEach(async () => {
	for (const c of clients.splice(0)) c.destroy();
	for (const l of opened.splice(0)) await l.close();
	rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function start(
	over: Partial<Parameters<typeof listenApprovals>[0]> = {},
) {
	const lines: { line: string; connection: ApprovalConnection }[] = [];
	const listener = await listenApprovals({
		dir: join(dir, "a"),
		target: "host",
		onRequest: (line, connection) => lines.push({ line, connection }),
		...over,
	});
	opened.push(listener);
	return { listener, lines };
}
function client(path: string): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = connect(path);
		clients.push(socket);
		socket.on("error", () => {});
		socket.once("connect", () => resolve(socket));
		socket.once("error", reject);
	});
}
const received = (socket: Socket) => {
	const chunks: string[] = [];
	let ended = false;
	socket.on("data", (d) => chunks.push(d.toString()));
	socket.on("close", () => {
		ended = true;
	});
	return {
		get text() {
			return chunks.join("");
		},
		get ended() {
			return ended;
		},
	};
};

describe("listenApprovals", () => {
	it("hands over one request line and writes one reply on the same connection", async () => {
		const { listener, lines } = await start();
		const socket = await client(listener.path);
		const got = received(socket);
		socket.write('{"v":1,"id":"x"}\n');
		await sleep(50);
		expect(lines.map((l) => l.line)).toEqual(['{"v":1,"id":"x"}']);
		expect(lines[0]?.connection.reply('{"v":1,"verdict":"allow"}\n')).toBe(
			true,
		);
		await sleep(50);
		expect(got.text).toBe('{"v":1,"verdict":"allow"}\n');
		lines[0]?.connection.close();
		await sleep(50);
		expect(got.ended).toBe(true);
	});

	it("ignores what follows the first line", async () => {
		const { listener, lines } = await start();
		const socket = await client(listener.path);
		socket.write("first\nsecond\nthird\n");
		await sleep(50);
		socket.write("more\n");
		await sleep(30);
		expect(lines.map((l) => l.line)).toEqual(["first"]);
	});

	it("drops a connection without a newline in time, or over the line cap", async () => {
		const { listener, lines } = await start({ firstLineMs: 100 });
		const slow = await client(listener.path);
		const gotSlow = received(slow);
		slow.write("no newline here");
		await sleep(250);
		expect(gotSlow.ended).toBe(true);
		expect(lines).toHaveLength(0);

		const big = await client(listener.path);
		const gotBig = received(big);
		big.write("x".repeat(2 * 1_048_576));
		await sleep(250);
		expect(gotBig.ended).toBe(true);
		expect(lines).toHaveLength(0);

		// a line of exactly the cap is fine, one byte more is not
		const { listener: small, lines: smallLines } = await start({
			dir: join(dir, "b"),
			target: "vm1",
			maxLineBytes: 20,
		});
		const ok = await client(small.path);
		ok.write(`${"y".repeat(20)}\n`);
		await sleep(50);
		expect(smallLines).toHaveLength(1);
		const over = await client(small.path);
		over.write(`${"y".repeat(21)}\n`);
		await sleep(50);
		expect(smallLines).toHaveLength(1);
	});

	it("reports a closed connection and refuses a late reply", async () => {
		const { listener, lines } = await start();
		const socket = await client(listener.path);
		socket.write("req\n");
		await sleep(50);
		const connection = lines[0]?.connection as ApprovalConnection;
		let closed = 0;
		connection.onClose(() => {
			closed += 1;
		});
		socket.destroy();
		await sleep(80);
		expect(closed).toBe(1);
		expect(connection.reply("late\n")).toBe(false);
		connection.close();
		expect(closed).toBe(1);
	});

	it("tells onClose once even when the server closes it", async () => {
		const { listener, lines } = await start();
		const socket = await client(listener.path);
		const got = received(socket);
		socket.write("req\n");
		await sleep(50);
		const connection = lines[0]?.connection as ApprovalConnection;
		let closed = 0;
		connection.onClose(() => {
			closed += 1;
		});
		connection.close();
		connection.close();
		await sleep(80);
		expect(closed).toBe(1);
		expect(got.ended).toBe(true);
		expect(connection.reply("x\n")).toBe(false);
	});

	it("creates its directory 700 and its socket 600, and replaces only a stale socket", async () => {
		const { listener } = await start();
		expect(statSync(join(dir, "a")).mode & 0o777).toBe(0o700);
		expect(statSync(listener.path).mode & 0o777).toBe(0o600);
		// a stale socket (a crashed neo leaves its file behind) is replaced
		const stale = localSocketPath(join(dir, "c"), "vm9");
		mkdirSync(join(dir, "c"), { recursive: true });
		const dead = spawn("perl", [
			"-e",
			"use IO::Socket::UNIX; IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 1) or die; sleep 30",
			stale,
		]);
		for (let i = 0; i < 100 && !existsSync(stale); i++) await sleep(20);
		expect(existsSync(stale)).toBe(true);
		await new Promise<void>((done) => {
			dead.on("close", () => done());
			dead.kill("SIGKILL");
		});
		expect(existsSync(stale)).toBe(true);
		const again = await listenApprovals({
			dir: join(dir, "c"),
			target: "vm9",
			onRequest: () => {},
		});
		opened.push(again);
		expect(again.path).toBe(stale);
		expect(statSync(stale).isSocket()).toBe(true);
		// anything else at the path stops the listen
		const file = localSocketPath(join(dir, "d"), "vm8");
		mkdirSync(join(dir, "d"), { recursive: true });
		writeFileSync(file, "not a socket");
		await expect(
			listenApprovals({
				dir: join(dir, "d"),
				target: "vm8",
				onRequest: () => {},
			}),
		).rejects.toThrow(/not a socket/);
	});

	it("closes connections beyond the limit", async () => {
		const { listener, lines } = await start({ maxConnections: 2 });
		const a = await client(listener.path);
		const b = await client(listener.path);
		a.write("a\n");
		b.write("b\n");
		await sleep(50);
		const c = await client(listener.path);
		const gotC = received(c);
		c.write("c\n");
		await sleep(100);
		expect(gotC.ended).toBe(true);
		expect(lines.map((l) => l.line).sort()).toEqual(["a", "b"]);
	});

	it("builds a socket path from the target's hash and refuses one that is too long", () => {
		const path = localSocketPath("/tmp/cv-x", "host");
		expect(path).toMatch(/^\/tmp\/cv-x\/a-[0-9a-f]{12}\.sock$/);
		expect(localSocketPath("/tmp/cv-x", "host")).toBe(path);
		expect(localSocketPath("/tmp/cv-x", "vm1")).not.toBe(path);
		expect(() => localSocketPath(`/tmp/${"d".repeat(120)}`, "host")).toThrow();
	});

	it("close() ends every connection and removes the socket", async () => {
		const { listener } = await start();
		const socket = await client(listener.path);
		const got = received(socket);
		await listener.close();
		await sleep(50);
		expect(got.ended).toBe(true);
		expect(() => statSync(listener.path)).toThrow();
	});
});
