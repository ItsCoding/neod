import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type { InputEvent } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	FAKE_RFB,
	type FakeRfbServer,
	startFakeRfb,
} from "../mock/fake-rfb.js";
import { KEYSYM } from "./keymap.js";
import { BUTTON, connectRfb, type RfbClient, sendInput } from "./rfb-input.js";

let dir: string;
let fake: FakeRfbServer;
const clients: RfbClient[] = [];
const raw: Server[] = [];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-rfbin-"));
	fake = await startFakeRfb(join(dir, "vnc.sock"), "t");
});
afterEach(async () => {
	await Promise.all(clients.splice(0).map((c) => c.close()));
	await fake.close();
	for (const s of raw.splice(0)) s.close();
	rmSync(dir, { recursive: true, force: true });
});

async function open(signal?: AbortSignal): Promise<RfbClient> {
	const client = await connectRfb(fake.path, { signal });
	clients.push(client);
	return client;
}

const keys = (events: ReturnType<FakeRfbServer["events"]>) =>
	events.map((e) =>
		e.type === "key"
			? `${e.down ? "v" : "^"}${e.keysym.toString(16)}`
			: `p${e.x},${e.y},${e.mask}`,
	);

describe("connectRfb", () => {
	test("does the 3.8 handshake, reads the size and asks for a shared session", async () => {
		const client = await open();
		expect(client.width).toBe(FAKE_RFB.width);
		expect(client.height).toBe(FAKE_RFB.height);
		expect(client.name).toBe("neod mock (t)");
		await vi.waitFor(() => expect(fake.clientInits()).toEqual([1]));
	});

	test("key and pointer messages arrive in the order they were sent", async () => {
		const client = await open();
		await client.key(0x61, true);
		await client.key(0x61, false);
		await client.pointer(10, 20, 1);
		await client.pointer(10, 20, 0);
		await vi.waitFor(() => expect(fake.events()).toHaveLength(4));
		expect(fake.events()).toEqual([
			{ type: "key", keysym: 0x61, down: true },
			{ type: "key", keysym: 0x61, down: false },
			{ type: "pointer", x: 10, y: 20, mask: 1 },
			{ type: "pointer", x: 10, y: 20, mask: 0 },
		]);
	});

	test("two clients at once, with the owner's viewer connected as well", async () => {
		const a = await open();
		const b = await open();
		await vi.waitFor(() => expect(fake.connections()).toBe(2));
		await a.key(0x62, true);
		await b.key(0x63, true);
		await vi.waitFor(() => expect(fake.events()).toHaveLength(2));
		await a.close();
		await b.close();
		await vi.waitFor(() => expect(fake.connections()).toBe(0));
	});

	test("close is safe twice and ends the connection", async () => {
		const client = await open();
		await client.close();
		await client.close();
		await vi.waitFor(() => expect(fake.connections()).toBe(0));
		await expect(client.key(0x61, true)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("a missing socket is UNAVAILABLE", async () => {
		await expect(connectRfb(join(dir, "none.sock"))).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("not available"),
		});
	});

	test("a server that wants a password is UNAVAILABLE and says so", async () => {
		const secured = await startFakeRfb(join(dir, "pw.sock"), "pw", {
			securityTypes: [2],
		});
		try {
			await expect(connectRfb(secured.path)).rejects.toMatchObject({
				code: "UNAVAILABLE",
				message: expect.stringContaining("authentication"),
			});
		} finally {
			await secured.close();
		}
	});

	test("something that does not speak RFB is refused", async () => {
		const path = join(dir, "http.sock");
		const server = createServer((socket) => {
			socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
		});
		raw.push(server);
		await new Promise<void>((done) => server.listen(path, done));
		await expect(connectRfb(path)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("does not speak RFB"),
		});
	});

	test("a server that closes during the handshake is a clear error", async () => {
		const path = join(dir, "drop.sock");
		const server = createServer((socket) => {
			socket.write("RFB 003.008\n");
			socket.once("data", () => socket.destroy());
		});
		raw.push(server);
		await new Promise<void>((done) => server.listen(path, done));
		await expect(connectRfb(path)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("closed by the machine"),
		});
	});

	test("a silent server ends at the handshake timeout", async () => {
		const path = join(dir, "mute.sock");
		const server = createServer(() => {});
		raw.push(server);
		await new Promise<void>((done) => server.listen(path, done));
		await expect(
			connectRfb(path, { handshakeTimeoutMs: 50 }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("an already aborted signal rejects before anything is opened", async () => {
		const controller = new AbortController();
		controller.abort(new Error("stop"));
		await expect(
			connectRfb(fake.path, { signal: controller.signal }),
		).rejects.toThrow("stop");
		expect(fake.connections()).toBe(0);
	});
});

describe("sendInput", () => {
	test("typed text on en-us: shift is held around a capital and released after it", async () => {
		const client = await open();
		await sendInput(client, [{ type: "text", text: "aB" }], {
			keymap: "en-us",
			keyDelayMs: 0,
		});
		await vi.waitFor(() => expect(fake.events()).toHaveLength(6));
		expect(keys(fake.events())).toEqual([
			"v61",
			"^61",
			`v${KEYSYM.Shift_L.toString(16)}`,
			"v42",
			"^42",
			`^${KEYSYM.Shift_L.toString(16)}`,
		]);
	});

	test("typed text on de: @ and the euro sign go through AltGr", async () => {
		const client = await open();
		await sendInput(client, [{ type: "text", text: "@€" }], {
			keymap: "de",
			keyDelayMs: 0,
		});
		await vi.waitFor(() => expect(fake.events()).toHaveLength(8));
		const altgr = KEYSYM.AltGr.toString(16);
		expect(keys(fake.events())).toEqual([
			`v${altgr}`,
			"v40",
			"^40",
			`^${altgr}`,
			`v${altgr}`,
			"v20ac",
			"^20ac",
			`^${altgr}`,
		]);
	});

	test("a key press is down then up; a combination releases in reverse; explicit down and up are single", async () => {
		const client = await open();
		const events: InputEvent[] = [
			{ type: "key", key: "ctrl+alt+Delete" },
			{ type: "key", key: "Return", down: true },
			{ type: "key", key: "Return", down: false },
		];
		await sendInput(client, events, { keymap: "de", keyDelayMs: 0 });
		await vi.waitFor(() => expect(fake.events()).toHaveLength(8));
		const h = (n: number) => n.toString(16);
		expect(keys(fake.events())).toEqual([
			`v${h(KEYSYM.Control_L)}`,
			`v${h(KEYSYM.Alt_L)}`,
			`v${h(KEYSYM.Delete)}`,
			`^${h(KEYSYM.Delete)}`,
			`^${h(KEYSYM.Alt_L)}`,
			`^${h(KEYSYM.Control_L)}`,
			`v${h(KEYSYM.Return)}`,
			`^${h(KEYSYM.Return)}`,
		]);
	});

	test("pointer events carry the button mask; positions past the edge are put on it", async () => {
		const client = await open();
		await sendInput(
			client,
			[
				{ type: "pointer", x: 100, y: 50, buttons: 0 },
				{ type: "pointer", x: 100, y: 50, buttons: 1 },
				{ type: "pointer", x: 100, y: 50, buttons: 0 },
				{ type: "pointer", x: 5000, y: 7000, buttons: 4 },
				{ type: "pointer", x: 5000, y: 7000, buttons: 0 },
			],
			{ keymap: "de", keyDelayMs: 0 },
		);
		await vi.waitFor(() => expect(fake.events()).toHaveLength(5));
		expect(keys(fake.events())).toEqual([
			"p100,50,0",
			"p100,50,1",
			"p100,50,0",
			`p${FAKE_RFB.width - 1},${FAKE_RFB.height - 1},4`,
			`p${FAKE_RFB.width - 1},${FAKE_RFB.height - 1},0`,
		]);
	});

	test("scroll moves the pointer, then presses the wheel button once per step", async () => {
		const client = await open();
		await sendInput(client, [{ type: "scroll", x: 30, y: 40, dx: 0, dy: 2 }], {
			keymap: "de",
			keyDelayMs: 0,
		});
		await sendInput(
			client,
			[{ type: "scroll", x: 30, y: 40, dx: -1, dy: -1 }],
			{ keymap: "de", keyDelayMs: 0 },
		);
		await vi.waitFor(() => expect(fake.events()).toHaveLength(1 + 4 + 1 + 4));
		const down = BUTTON.wheelDown;
		expect(keys(fake.events())).toEqual([
			"p30,40,0",
			`p30,40,${down}`,
			"p30,40,0",
			`p30,40,${down}`,
			"p30,40,0",
			"p30,40,0",
			`p30,40,${BUTTON.wheelUp}`,
			"p30,40,0",
			`p30,40,${BUTTON.wheelLeft}`,
			"p30,40,0",
		]);
	});

	test("a scroll of more than 100 steps is INVALID and sends nothing", async () => {
		const client = await open();
		await expect(
			sendInput(client, [{ type: "scroll", x: 1, y: 1, dx: 0, dy: 101 }], {
				keymap: "de",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(fake.events()).toEqual([]);
	});

	test("an unsupported character is INVALID, names the character and nothing was typed", async () => {
		const client = await open();
		await expect(
			sendInput(client, [{ type: "text", text: "abc→def" }], {
				keymap: "de",
				keyDelayMs: 0,
			}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining('"→"'),
		});
		await new Promise((done) => setTimeout(done, 30));
		expect(fake.events()).toEqual([]);
	});

	test("an unknown key name is INVALID", async () => {
		const client = await open();
		await expect(
			sendInput(client, [{ type: "key", key: "Hyper" }], { keymap: "de" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("events are paced", async () => {
		const client = await open();
		const started = Date.now();
		await sendInput(client, [{ type: "text", text: "abcd" }], {
			keymap: "en-us",
			keyDelayMs: 10,
		});
		// 8 messages, 7 pauses of 10 ms
		expect(Date.now() - started).toBeGreaterThanOrEqual(60);
	});

	test("an abort in the middle ends the call and releases what is held", async () => {
		const client = await open();
		const controller = new AbortController();
		const call = sendInput(
			client,
			[{ type: "text", text: "ABCDEFGHIJKLMNOPQRSTUVWXYZ".repeat(4) }],
			{ keymap: "en-us", keyDelayMs: 5, signal: controller.signal },
		);
		setTimeout(() => controller.abort(new Error("stopped by the owner")), 40);
		await expect(call).rejects.toThrow("stopped by the owner");
		await new Promise((done) => setTimeout(done, 50));
		const events = fake.events();
		// It stopped early ...
		expect(events.length).toBeLessThan(26 * 4 * 6);
		expect(events.length).toBeGreaterThan(0);
		// ... and every key that went down came up again.
		const down = new Map<number, number>();
		for (const e of events) {
			if (e.type !== "key") continue;
			down.set(e.keysym, (down.get(e.keysym) ?? 0) + (e.down ? 1 : -1));
		}
		expect([...down.values()].every((n) => n === 0)).toBe(true);
	});

	test("a drag that is aborted lets go of the button", async () => {
		const client = await open();
		const controller = new AbortController();
		const call = sendInput(
			client,
			[
				{ type: "pointer", x: 1, y: 1, buttons: 1 },
				{ type: "pointer", x: 50, y: 50, buttons: 1 },
				{ type: "pointer", x: 90, y: 90, buttons: 1 },
				{ type: "pointer", x: 120, y: 120, buttons: 0 },
			],
			{ keymap: "de", keyDelayMs: 30, signal: controller.signal },
		);
		setTimeout(() => controller.abort(new Error("stop")), 45);
		await expect(call).rejects.toThrow("stop");
		await vi.waitFor(() => {
			const last = fake.events().at(-1);
			expect(last).toMatchObject({ type: "pointer", mask: 0 });
		});
	});

	test("a server that stops reading does not hold the call past an abort", async () => {
		// A blocked QEMU: the handshake works, then no write is ever acknowledged (the socket buffer is full).
		let writes = 0;
		const stalled = new Duplex({
			read() {},
			write(_chunk, _encoding, callback) {
				writes += 1;
				if (writes === 1)
					this.push(Buffer.from([1, 1])); // after the version: one security type, None
				else if (writes === 2)
					this.push(Buffer.alloc(4)); // after the choice: SecurityResult ok
				else if (writes === 3) {
					// after ClientInit: ServerInit, 800x600 and an empty name
					const init = Buffer.alloc(24);
					init.writeUInt16BE(800, 0);
					init.writeUInt16BE(600, 2);
					this.push(init);
				}
				if (writes <= 3) callback();
				// later writes (key events) are never acknowledged
			},
		});
		stalled.push(Buffer.from("RFB 003.008\n", "latin1"));
		const client = await connectRfb("unused", { connect: () => stalled });
		const controller = new AbortController();
		const call = sendInput(client, [{ type: "text", text: "abc" }], {
			keymap: "en-us",
			keyDelayMs: 0,
			releaseTimeoutMs: 20,
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(new Error("stopped by the owner")), 30);
		await expect(call).rejects.toThrow("stopped by the owner");
		stalled.destroy();
	}, 3000);

	// A connection that finishes the handshake and then hands `afterHandshake` the stream, so a test can break it at a chosen moment.
	function broken(
		onKeyWrite: (stream: Duplex, callback: (error?: Error) => void) => void,
	): Duplex {
		let writes = 0;
		const stream = new Duplex({
			read() {},
			write(_chunk, _encoding, callback) {
				writes += 1;
				if (writes === 1) this.push(Buffer.from([1, 1]));
				else if (writes === 2) this.push(Buffer.alloc(4));
				else if (writes === 3) {
					const init = Buffer.alloc(24);
					init.writeUInt16BE(800, 0);
					init.writeUInt16BE(600, 2);
					this.push(init);
				}
				if (writes <= 3) callback();
				else onKeyWrite(this, callback);
			},
		});
		stream.push(Buffer.from("RFB 003.008\n", "latin1"));
		return stream;
	}
	const errno = (code: string) =>
		Object.assign(new Error(`write ${code}`), { code });

	test.each(["EPIPE", "ECONNRESET"])(
		"a %s while a key is written is reported as closed by the machine, whichever of the error and the close comes first",
		async (code) => {
			const stream = broken((_stream, callback) => callback(errno(code)));
			const client = await connectRfb("unused", { connect: () => stream });
			await expect(client.key(0x61, true)).rejects.toMatchObject({
				code: "UNAVAILABLE",
				message: "The machine's screen connection was closed by the machine",
			});
			// Everything after it says the same, not a different wording.
			await expect(client.pointer(1, 1, 0)).rejects.toMatchObject({
				message: "The machine's screen connection was closed by the machine",
			});
		},
	);

	test("a connection reset on the socket (a read side error) is reported as closed by the machine", async () => {
		const stream = broken(() => {});
		const client = await connectRfb("unused", { connect: () => stream });
		stream.destroy(errno("ECONNRESET"));
		await expect(client.key(0x61, true)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The machine's screen connection was closed by the machine",
		});
	});

	test("a reset during the handshake reads the same", async () => {
		const stream = new Duplex({
			read() {},
			write(_chunk, _encoding, callback) {
				callback();
			},
		});
		stream.push(Buffer.from("RFB 003.008\n", "latin1"));
		const connected = connectRfb("unused", { connect: () => stream });
		setImmediate(() => stream.destroy(errno("ECONNRESET")));
		await expect(connected).rejects.toMatchObject({
			message: "The machine's screen connection was closed by the machine",
		});
	});

	test("another socket error keeps its own message", async () => {
		const stream = broken((_stream, callback) =>
			callback(Object.assign(new Error("boom"), { code: "EIO" })),
		);
		const client = await connectRfb("unused", { connect: () => stream });
		await expect(client.key(0x61, true)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The machine's screen connection failed: boom",
		});
	});

	test("a server that closes in the middle gives a clear error", async () => {
		const client = await open();
		const call = sendInput(client, [{ type: "text", text: "a".repeat(200) }], {
			keymap: "de",
			keyDelayMs: 5,
		});
		setTimeout(() => void fake.close(), 40);
		await expect(call).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("closed by the machine"),
		});
	});
});
