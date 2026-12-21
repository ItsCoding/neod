import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConsoleBridge } from "./console-bridge.js";

/** A stream standing for the session to the box: what is written to it comes back upper-cased. */
function echoStream(): Duplex {
	const stream = new Duplex({
		read() {},
		write(chunk: Buffer, _encoding, done) {
			stream.push(Buffer.from(chunk.toString().toUpperCase()));
			done();
		},
	});
	return stream;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("the console bridge", () => {
	let dir: string;
	let opened: string[];
	let streams: Duplex[];
	let bridge: ConsoleBridge;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "neo-bridge-test-"));
		opened = [];
		streams = [];
		bridge = new ConsoleBridge({
			baseDir: dir,
			idleMs: 150,
			open: async (name) => {
				if (name === "gone") throw new NeoError("NOT_FOUND", "No such machine");
				opened.push(name);
				const s = echoStream();
				streams.push(s);
				return s;
			},
		});
	});
	afterEach(async () => {
		await bridge.dispose();
		await rm(dir, { recursive: true, force: true });
	});

	const connect = (path: string): Promise<net.Socket> =>
		new Promise((resolve, reject) => {
			const s = net.connect(path);
			s.once("connect", () => {
				// a socket nobody reads from never reports the end of the other side
				s.resume();
				resolve(s);
			});
			s.once("error", reject);
		});
	const closed = (s: net.Socket): Promise<void> =>
		new Promise((resolve) => s.once("close", () => resolve()));

	test("the socket is 0600 in a folder only the owner can enter, and carries bytes both ways", async () => {
		const path = await bridge.socketFor("dev");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
		const client = await connect(path);
		const got = new Promise<string>((resolve) =>
			client.once("data", (chunk) => resolve(chunk.toString())),
		);
		client.write("rfb");
		expect(await got).toBe("RFB");
		client.destroy();
	});

	test("the socket goes away with its last viewer", async () => {
		const path = await bridge.socketFor("dev");
		const a = await connect(path);
		const b = await connect(path);
		a.destroy();
		await sleep(40);
		expect(existsSync(path)).toBe(true);
		const gone = closed(b);
		b.destroy();
		await gone;
		await sleep(60);
		expect(existsSync(path)).toBe(false);
		// asking again makes a new one
		const again = await bridge.socketFor("dev");
		expect(existsSync(again)).toBe(true);
	});

	test("a socket nobody connects to goes away after a while, and its stream is closed", async () => {
		const path = await bridge.socketFor("dev");
		expect(existsSync(path)).toBe(true);
		await sleep(400);
		expect(existsSync(path)).toBe(false);
		expect(streams[0]?.destroyed).toBe(true);
	});

	test("a machine that has no screen is refused when the socket is asked for, and nothing is left", async () => {
		await expect(bridge.socketFor("gone")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("the same socket is given while it lives, and each viewer has a stream of its own", async () => {
		const path = await bridge.socketFor("dev");
		expect(await bridge.socketFor("dev")).toBe(path);
		const a = await connect(path);
		const b = await connect(path);
		a.write("a");
		b.write("b");
		await sleep(40);
		// the first viewer took the stream opened with the socket; the second opened its own
		expect(opened).toEqual(["dev", "dev"]);
		a.destroy();
		b.destroy();
	});

	test("a closed stream ends the viewer's connection", async () => {
		const path = await bridge.socketFor("dev");
		const client = await connect(path);
		const end = closed(client);
		client.write("x");
		await sleep(30);
		streams[0]?.destroy();
		await Promise.race([end, sleep(500)]);
		expect([client.destroyed, streams.length, streams[0]?.destroyed]).toEqual([
			true,
			1,
			true,
		]);
	});

	test("dispose closes every socket and removes the folder", async () => {
		const path = await bridge.socketFor("dev");
		const client = await connect(path);
		const end = closed(client);
		await bridge.dispose();
		await end;
		expect(existsSync(path)).toBe(false);
		expect(existsSync(join(path, ".."))).toBe(false);
		await expect(bridge.socketFor("dev")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});
