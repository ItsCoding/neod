import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	FAKE_RFB,
	FAKE_SCREENSHOT,
	type FakeRfbServer,
	parsePixelFormat,
	startFakeRfb,
} from "./fake-rfb.js";
import { createMockVm } from "./vm.js";

let dir: string;
const open: Socket[] = [];
const servers: FakeRfbServer[] = [];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-rfb-"));
});
afterEach(async () => {
	for (const s of open.splice(0)) s.destroy();
	await Promise.all(servers.splice(0).map((s) => s.close()));
	rmSync(dir, { recursive: true, force: true });
});

/** A raw client that collects what the server sends and lets a test wait for a number of bytes. */
function client(path: string) {
	const socket = connect(path);
	open.push(socket);
	let buffer = Buffer.alloc(0);
	let waiting: { n: number; done: () => void } | null = null;
	let ended = false;
	socket.on("data", (c: Buffer) => {
		buffer = Buffer.concat([buffer, c]);
		if (waiting && buffer.length >= waiting.n) waiting.done();
	});
	socket.on("close", () => {
		ended = true;
		waiting?.done();
	});
	socket.on("error", () => {});
	return {
		socket,
		get closed() {
			return ended;
		},
		async take(n: number): Promise<Buffer> {
			if (buffer.length < n)
				await new Promise<void>((done) => {
					waiting = { n, done };
				});
			waiting = null;
			const out = buffer.subarray(0, n);
			buffer = buffer.subarray(n);
			return out;
		},
	};
}

async function handshake(c: ReturnType<typeof client>) {
	expect((await c.take(12)).toString("latin1")).toBe("RFB 003.008\n");
	c.socket.write("RFB 003.008\n");
	expect([...(await c.take(2))]).toEqual([1, 1]); // one security type: 1
	c.socket.write(Buffer.from([1]));
	expect([...(await c.take(4))]).toEqual([0, 0, 0, 0]); // SecurityResult OK
	c.socket.write(Buffer.from([1])); // ClientInit
	const head = await c.take(24);
	const nameLength = head.readUInt32BE(20);
	const name = (await c.take(nameLength)).toString("utf8");
	return { head, name };
}

describe("fake RFB server", () => {
	test("a raw client sees RFB 003.008, type 1, result 0 and the ServerInit name", async () => {
		const server = await startFakeRfb(join(dir, "a.sock"), "dev-01");
		servers.push(server);
		const c = client(server.path);
		const { head, name } = await handshake(c);
		expect(head.readUInt16BE(0)).toBe(800);
		expect(head.readUInt16BE(2)).toBe(600);
		expect(name).toBe("neod mock (dev-01)");
	});

	test("a full FramebufferUpdateRequest gets one solid raw rectangle", async () => {
		const server = await startFakeRfb(join(dir, "b.sock"), "x");
		servers.push(server);
		const c = client(server.path);
		await handshake(c);
		const request = Buffer.alloc(10);
		request.writeUInt8(3, 0);
		request.writeUInt8(0, 1); // not incremental
		request.writeUInt16BE(0, 2);
		request.writeUInt16BE(0, 4);
		request.writeUInt16BE(16, 6);
		request.writeUInt16BE(8, 8);
		c.socket.write(request);
		const head = await c.take(16);
		expect(head.readUInt8(0)).toBe(0);
		expect(head.readUInt16BE(2)).toBe(1);
		expect([head.readUInt16BE(8), head.readUInt16BE(10)]).toEqual([16, 8]);
		expect(head.readInt32BE(12)).toBe(0);
		const pixels = await c.take(16 * 8 * 4);
		expect([...pixels.subarray(0, 4)]).toEqual([0x5f, 0x3a, 0x1e, 0]);
	});

	test("pixels follow the format the viewer set (noVNC: red first, shifts 0, 8, 16)", async () => {
		const server = await startFakeRfb(join(dir, "f.sock"), "x");
		servers.push(server);
		const c = client(server.path);
		await handshake(c);
		// SetPixelFormat: 32 bit, depth 24, little endian, true colour, 255 x3, shifts 0, 8, 16
		const format = Buffer.alloc(20);
		format.writeUInt8(0, 0);
		format.writeUInt8(32, 4);
		format.writeUInt8(24, 5);
		format.writeUInt8(0, 6);
		format.writeUInt8(1, 7);
		format.writeUInt16BE(255, 8);
		format.writeUInt16BE(255, 10);
		format.writeUInt16BE(255, 12);
		format.writeUInt8(0, 14);
		format.writeUInt8(8, 15);
		format.writeUInt8(16, 16);
		c.socket.write(format);
		c.socket.write(Buffer.from([3, 0, 0, 0, 0, 0, 0, 2, 0, 1]));
		await c.take(16);
		expect([...(await c.take(2 * 4)).subarray(0, 4)]).toEqual([
			0x1e, 0x3a, 0x5f, 0,
		]);
	});

	test("a format that is not true colour is ignored", () => {
		const palette = Buffer.alloc(20);
		palette.writeUInt8(8, 4);
		expect(parsePixelFormat(palette)).toBeNull();
	});

	test("other client messages are consumed, and a wrong banner closes the connection", async () => {
		const server = await startFakeRfb(join(dir, "c.sock"), "x");
		servers.push(server);
		const c = client(server.path);
		await handshake(c);
		// SetEncodings with 2 encodings, a KeyEvent and a PointerEvent in one write, then a full request still works
		const encodings = Buffer.from([2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 1]);
		const key = Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0x0d]);
		const pointer = Buffer.from([5, 0, 0, 1, 0, 1]);
		const request = Buffer.from([3, 0, 0, 0, 0, 0, 0, 1, 0, 1]);
		c.socket.write(Buffer.concat([encodings, key, pointer, request]));
		expect((await c.take(16)).readUInt16BE(8)).toBe(1);
		const bad = client(server.path);
		await bad.take(12);
		bad.socket.write("HTTP/1.1 200\n");
		await new Promise((done) => setTimeout(done, 100));
		expect(bad.closed).toBe(true);
	});

	test("close ends open connections", async () => {
		const server = await startFakeRfb(join(dir, "d.sock"), "x");
		const c = client(server.path);
		await c.take(12);
		await server.close();
		await new Promise((done) => setTimeout(done, 50));
		expect(c.closed).toBe(true);
	});
});

describe("the mock driver's console", () => {
	test("consoleSocket of a running machine speaks RFB, a stopped machine is CONFLICT", async () => {
		const mock = createMockVm();
		const running = (await mock.list()).find((m) => m.state === "running");
		expect(running).toBeDefined();
		const name = running?.name as string;
		const path = await mock.consoleSocket(name);
		const c = client(path);
		const { name: shown } = await handshake(c);
		expect(shown).toBe(`neod mock (${name})`);
		const stopped = (await mock.list()).find((m) => m.state === "stopped");
		await expect(
			mock.consoleSocket(stopped?.name as string),
		).rejects.toMatchObject({ code: "CONFLICT" });
		mock.reset();
	});

	test("powering the machine off ends its connection, and the next start has a new socket", async () => {
		const mock = createMockVm();
		const name = (await mock.list()).find((m) => m.state === "running")
			?.name as string;
		const first = await mock.consoleSocket(name);
		const c = client(first);
		await c.take(12);
		await mock.power(name, "forceOff");
		await new Promise((done) => setTimeout(done, 100));
		expect(c.closed).toBe(true);
		await expect(mock.consoleSocket(name)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await mock.power(name, "start");
		expect(await mock.consoleSocket(name)).not.toBe(first);
		mock.reset();
	});

	test("the screenshot is as big as the screen, so a click placed on it is not refused as a changed size", () => {
		expect(FAKE_SCREENSHOT.readUInt32BE(16)).toBe(FAKE_RFB.width);
		expect(FAKE_SCREENSHOT.readUInt32BE(20)).toBe(FAKE_RFB.height);
	});

	test("screenshot writes a PNG for a running machine only", async () => {
		const mock = createMockVm();
		const name = (await mock.list()).find((m) => m.state === "running")
			?.name as string;
		const file = join(dir, "s.png");
		await mock.screenshot(name, file);
		const { readFileSync } = await import("node:fs");
		const bytes = readFileSync(file);
		expect(bytes.equals(FAKE_SCREENSHOT)).toBe(true);
		expect([...bytes.subarray(0, 8)]).toEqual([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		]);
		const stopped = (await mock.list()).find((m) => m.state === "stopped");
		await expect(
			mock.screenshot(stopped?.name as string, join(dir, "t.png")),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(mock.screenshot(name, "relative.png")).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});
