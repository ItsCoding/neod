import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { AGENT_OPS, type AgentOpTable, NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import {
	BoxConnection,
	type BoxConnectionTiming,
	DEFAULT_RECONNECT_MS,
	reconnectDelayMs,
} from "./connection.js";
import {
	type BoxSession,
	type BoxTransport,
	localTransport,
} from "./transport.js";

// BoxConnection against a stand-in agent that is a separate process speaking the protocol by hand (__fixtures__/fake-agent.mjs).

const entry = fileURLToPath(
	new URL("./__fixtures__/fake-agent.mjs", import.meta.url),
);

const echoResult = z.strictObject({ echo: z.unknown() });
const ops = {
	...AGENT_OPS,
	"test.echo": { args: z.unknown(), result: echoResult },
	"test.slow": {
		args: z.strictObject({ ms: z.number() }),
		result: z.strictObject({ echo: z.unknown() }),
	},
	"test.bad": {
		args: z.strictObject({}),
		result: z.strictObject({ t: z.number() }),
	},
	"test.fail": { args: z.strictObject({}), result: z.unknown() },
	"test.event": { args: z.strictObject({}), result: echoResult },
	"test.exit": { args: z.strictObject({}), result: z.unknown() },
	"test.never": {
		args: z.strictObject({}),
		result: z.unknown(),
		timeoutMs: 100,
	},
	"test.count": {
		mode: "call",
		args: z.strictObject({ n: z.number(), delayMs: z.number().optional() }),
		result: z.strictObject({ done: z.number() }),
		progress: z.strictObject({ i: z.number() }),
		timeoutMs: 5000,
	},
	"test.wait": {
		mode: "call",
		args: z.strictObject({ marker: z.string() }),
		result: z.unknown(),
		timeoutMs: 10_000,
	},
	"test.callfail": {
		mode: "call",
		args: z.strictObject({}),
		result: z.unknown(),
	},
	"test.badprogress": {
		mode: "call",
		args: z.strictObject({}),
		result: z.unknown(),
		progress: z.strictObject({ i: z.number() }),
	},
	"test.sink": { mode: "stream", args: z.strictObject({}), result: z.null() },
	"test.source": {
		mode: "stream",
		args: z.strictObject({ bytes: z.number() }),
		result: z.null(),
	},
	"test.echo-stream": {
		mode: "stream",
		args: z.strictObject({}),
		result: z.null(),
	},
	"test.streamfail": {
		mode: "stream",
		args: z.strictObject({}),
		result: z.null(),
	},
} as const satisfies AgentOpTable;

/** The connection without its operation types, for names and arguments that the types would refuse. */
const loose = (connection: BoxConnection<typeof ops>) =>
	connection as unknown as BoxConnection<AgentOpTable>;

const FAST: BoxConnectionTiming = {
	reconnectMs: [20, 20, 50],
	pingIntervalMs: 100,
	pingDeadMs: 5000,
	helloTimeoutMs: 10_000,
	timeoutSlackMs: 50,
	stableMs: 10_000,
};

const open: BoxConnection<typeof ops>[] = [];
const folders: string[] = [];
let spawned = 0;
const sessions: BoxSession[] = [];

function countingTransport(env: Record<string, string>): BoxTransport {
	const inner = localTransport({ entry, env });
	return {
		open() {
			spawned += 1;
			const session = inner.open();
			sessions.push(session);
			return session;
		},
	};
}

function connect(
	env: Record<string, string> = {},
	release = "1.0.0",
	timing: Partial<BoxConnectionTiming> = {},
): BoxConnection<typeof ops> {
	const connection = new BoxConnection({
		name: "box-2",
		release,
		transport: countingTransport(env),
		ops,
		timing: { ...FAST, ...timing },
	});
	open.push(connection);
	return connection;
}

async function until(
	connection: BoxConnection<typeof ops>,
	test: (link: string, reason: string | null) => boolean,
	ms = 5000,
): Promise<void> {
	if (test(connection.state.link, connection.state.reason)) return;
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			off();
			reject(
				new Error(
					`still ${connection.state.link} (${connection.state.reason ?? "no reason"})`,
				),
			);
		}, ms);
		const off = connection.onState((state) => {
			if (!test(state.link, state.reason)) return;
			clearTimeout(timer);
			off();
			resolve();
		});
	});
}

const online = async (
	env: Record<string, string> = {},
	release = "1.0.0",
	timing: Partial<BoxConnectionTiming> = {},
): Promise<BoxConnection<typeof ops>> => {
	const connection = connect(env, release, timing);
	connection.start();
	await until(connection, (l) => l === "online");
	return connection;
};

afterEach(async () => {
	await Promise.all(open.splice(0).map((c) => c.stop()));
	for (const dir of folders.splice(0))
		rmSync(dir, { recursive: true, force: true });
	spawned = 0;
	sessions.length = 0;
});

const pattern = (i: number): number => (i * 31 + 7) & 0xff;
const MB50 = 50 * 1024 * 1024;

function patternHash(bytes: number): string {
	const hash = createHash("sha256");
	for (let i = 0; i < bytes; i += 65536) {
		const n = Math.min(65536, bytes - i);
		const chunk = Buffer.alloc(n);
		for (let k = 0; k < n; k += 1) chunk[k] = pattern(i + k);
		hash.update(chunk);
	}
	return hash.digest("hex");
}

/** The pattern, in 64 KiB chunks, as a Readable that only produces as fast as it is read. */
function patternReadable(bytes: number): Readable {
	let i = 0;
	return new Readable({
		read() {
			if (i >= bytes) return void this.push(null);
			const n = Math.min(65536, bytes - i);
			const chunk = Buffer.alloc(n);
			for (let k = 0; k < n; k += 1) chunk[k] = pattern(i + k);
			i += n;
			this.push(chunk);
		},
	});
}

describe("reconnect schedule", () => {
	test("is 1, 2, 5, 10 seconds and then every 30", () => {
		expect(DEFAULT_RECONNECT_MS).toEqual([1000, 2000, 5000, 10_000, 30_000]);
		const delays = [0, 1, 2, 3, 4, 5, 9, 100].map((n) => reconnectDelayMs(n));
		expect(delays).toEqual([
			1000, 2000, 5000, 10_000, 30_000, 30_000, 30_000, 30_000,
		]);
	});
});

describe("connecting", () => {
	test("goes online with the box's release and a state change per step", async () => {
		const connection = connect();
		const links: string[] = [];
		connection.onState((s) => links.push(s.link));
		expect(connection.machineId).toBeNull();
		expect(connection.state.link).toBe("offline");
		connection.start();
		await until(connection, (l) => l === "online");
		expect(links).toEqual(["connecting", "online"]);
		expect(connection.state.release).toBe("1.0.0");
		expect(connection.state.reason).toBeNull();
		expect(connection.state.since).toBeGreaterThan(0);
		expect(connection.machineId).toBe("0123456789abcdef0123456789abcdef");
	});

	test("a call before start, and after stop, fails at once as offline", async () => {
		const connection = connect();
		await expect(connection.request("box.ping", {})).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "box-2 is offline",
		});
		await connection.start();
		await until(connection, (l) => l === "online");
		await connection.stop();
		expect(connection.state.link).toBe("offline");
		await expect(connection.request("box.ping", {})).rejects.toThrow(
			"box-2 is offline",
		);
		await expect(connection.call("test.count", { n: 1 }, {})).rejects.toThrow(
			"box-2 is offline",
		);
		await expect(connection.stream("test.sink", {})).rejects.toThrow(
			"box-2 is offline",
		);
	});

	test("stop ends the agent process and nothing reconnects afterwards", async () => {
		const connection = await online();
		await connection.stop();
		const count = spawned;
		await new Promise((r) => setTimeout(r, 200));
		expect(spawned).toBe(count);
		expect(connection.state.link).toBe("offline");
	});

	test("a wrong release is a mismatch that still answers the core operations", async () => {
		const connection = connect({ FAKE_RELEASE: "2.0.0" });
		connection.start();
		await until(connection, (l) => l === "mismatch");
		expect(connection.state.release).toBe("2.0.0");
		await expect(connection.request("box.info", {})).resolves.toMatchObject({
			hostName: "box-2",
		});
		await expect(connection.request("box.ping", {})).resolves.toMatchObject({});
		await expect(connection.request("test.echo", 1)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(
			connection.call("test.count", { n: 1 }, {}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(connection.stream("test.sink", {})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("an action on a box of another release is refused with '<name> is being updated', or with the words the owner of the connection gives", async () => {
		const connection = connect({ FAKE_RELEASE: "2.0.0" });
		connection.start();
		await until(connection, (l) => l === "mismatch");
		await expect(connection.request("test.echo", 1)).rejects.toMatchObject({
			message: "box-2 is being updated",
		});
		await expect(connection.stream("test.sink", {})).rejects.toMatchObject({
			message: "box-2 is being updated",
		});
		const own = new BoxConnection({
			name: "box-2",
			release: "1.0.0",
			transport: countingTransport({ FAKE_RELEASE: "2.0.0" }),
			ops,
			timing: FAST,
			mismatchMessage: () => "box-2 could not be updated",
		});
		open.push(own);
		own.start();
		await until(own, (l) => l === "mismatch");
		await expect(own.request("test.echo", 1)).rejects.toMatchObject({
			message: "box-2 could not be updated",
		});
	});

	test("reconnect ends the control session and opens a new one at once", async () => {
		const connection = await online();
		const before = spawned;
		const offline = new Promise<void>((resolve) => {
			const off = connection.onState((s) => {
				if (s.link !== "offline") return;
				off();
				resolve();
			});
		});
		connection.reconnect();
		await offline;
		await until(connection, (l) => l === "online");
		expect(spawned).toBeGreaterThan(before);
		await expect(connection.request("box.ping", {})).resolves.toMatchObject({});
	});

	test("a rejected key or host key is refused and not retried", async () => {
		const connection = connect({ FAKE_MODE: "refuse" });
		connection.start();
		await until(connection, (l) => l === "refused");
		expect(connection.state.reason).toMatch(/rejected neod's key/);
		const count = spawned;
		await new Promise((r) => setTimeout(r, 300));
		expect(spawned).toBe(count);
		expect(connection.state.link).toBe("refused");
	});

	test("a hello of another protocol number, or none, keeps it offline with a reason", async () => {
		const wrong = connect({ FAKE_MODE: "wrongv" });
		wrong.start();
		await until(wrong, (l, r) => l === "offline" && r !== null);
		expect(wrong.state.reason).toMatch(/unexpected/);
		const mute = connect({ FAKE_MODE: "mute" }, "1.0.0", {
			helloTimeoutMs: 600,
		});
		mute.start();
		await until(mute, (l, r) => l === "offline" && r !== null);
		expect(mute.state.reason).toMatch(/did not answer/);
	});
});

describe("requests", () => {
	test("one request, checked on both ends", async () => {
		const connection = await online();
		const info = await connection.request("box.info", {});
		expect(info.address).toBe("192.168.1.20");
		await expect(
			connection.request("test.echo", { a: [1, 2] }),
		).resolves.toEqual({
			echo: { a: [1, 2] },
		});
	});

	test("refuses an unknown operation, a call as a request and bad arguments before anything is sent", async () => {
		const connection = await online();
		await expect(
			loose(connection).request("no.such", {}),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			connection.request("helper.call", { op: "x", args: null }),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			loose(connection).request("test.slow", { ms: "x" }),
		).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("many requests at once are answered each by its own id", async () => {
		const connection = await online();
		const delays = Array.from({ length: 30 }, (_, i) => (i * 37) % 90);
		const results = await Promise.all(
			delays.map((ms, i) =>
				connection.request("test.slow", { ms }).then((r) => [i, r.echo]),
			),
		);
		results.forEach(([i, echo]) => {
			expect(echo).toEqual({ ms: delays[i as number] });
		});
	});

	test("an error of the box keeps its code and message", async () => {
		const connection = await online();
		const error = await connection
			.request("test.fail", {})
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error).toMatchObject({ code: "CONFLICT", message: "it is taken" });
	});

	test("an answer that does not fit the schema is an error of the box, and the link stays", async () => {
		const connection = await online();
		await expect(connection.request("test.bad", {})).rejects.toMatchObject({
			code: "INTERNAL",
			message: expect.stringContaining("box-2"),
		});
		expect(connection.state.link).toBe("online");
	});

	test("a request that gets no answer ends at its timeout, a late answer is ignored", async () => {
		const connection = await online();
		await expect(connection.request("test.never", {})).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("did not answer in time"),
		});
		await expect(connection.request("box.ping", {})).resolves.toBeDefined();
		expect(connection.state.link).toBe("online");
	});

	test("an aborted request stops waiting", async () => {
		const connection = await online();
		const abort = new AbortController();
		const pending = connection.request(
			"test.slow",
			{ ms: 300 },
			{ signal: abort.signal },
		);
		abort.abort(new Error("changed my mind"));
		await expect(pending).rejects.toThrow("changed my mind");
		await expect(connection.request("box.ping", {})).resolves.toBeDefined();
	});

	test("events pushed by the agent reach the listeners", async () => {
		const connection = await online();
		const seen: unknown[] = [];
		connection.onEvent((e) => seen.push(e));
		await connection.request("test.event", {});
		expect(seen).toEqual([{ topic: "test.hello", data: { n: 1 } }]);
	});

	test("the 64th open request is kept for the ping: more than 63 are refused here, not sent", async () => {
		const connection = await online();
		const many = Array.from({ length: 70 }, () =>
			connection.request("test.slow", { ms: 200 }).then(
				() => "ok",
				(e: NeoError) => e.message,
			),
		);
		const results = await Promise.all(many);
		expect(results.filter((r) => r === "ok")).toHaveLength(63);
		expect(results.filter((r) => r.includes("busy"))).toHaveLength(7);
	});
});

describe("calls", () => {
	test("a call reports its progress and ends with the result", async () => {
		const connection = await online();
		const progress: number[] = [];
		const result = await connection.call(
			"test.count",
			{ n: 5, delayMs: 5 },
			{ onProgress: (p) => progress.push((p as { i: number }).i) },
		);
		expect(result).toEqual({ done: 5 });
		expect(progress).toEqual([0, 1, 2, 3, 4]);
	});

	test("the box's error, a bad progress line and a call as a stream are errors", async () => {
		const connection = await online();
		await expect(
			connection.call("test.callfail", {}, {}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "nope",
		});
		await expect(
			connection.call("test.badprogress", {}, {}),
		).rejects.toMatchObject({
			code: "INTERNAL",
		});
		await expect(
			loose(connection).call("test.echo", 1, {}),
		).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("aborting a call ends its session, which stops the operation on the box", async () => {
		const folder = mkdtempSync(join(tmpdir(), "neo-box-contract-"));
		folders.push(folder);
		const connection = await online();
		const abort = new AbortController();
		const pending = connection.call(
			"test.wait",
			{ marker: join(folder, "aborted") },
			{ signal: abort.signal },
		);
		await new Promise((r) => setTimeout(r, 150));
		const session = sessions.at(-1) as BoxSession;
		abort.abort(new Error("stop it"));
		await expect(pending).rejects.toThrow("stop it");
		// the process of the call is gone, and the control session is untouched
		await session.done;
		expect(connection.state.link).toBe("online");
		await expect(connection.request("box.ping", {})).resolves.toBeDefined();
	});

	test("a call that does not finish ends at its timeout", async () => {
		const folder = mkdtempSync(join(tmpdir(), "neo-box-contract-"));
		folders.push(folder);
		const short = {
			...ops,
			"test.wait": { ...ops["test.wait"], timeoutMs: 100 },
		};
		const connection = new BoxConnection({
			name: "box-2",
			release: "1.0.0",
			transport: countingTransport({}),
			ops: short,
			timing: FAST,
		});
		open.push(connection as unknown as BoxConnection<typeof ops>);
		connection.start();
		await until(
			connection as unknown as BoxConnection<typeof ops>,
			(l) => l === "online",
		);
		await expect(
			connection.call("test.wait", { marker: join(folder, "m") }, {}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("streams", () => {
	test("50 MB from the box arrive intact", async () => {
		const connection = await online();
		const stream = await connection.stream("test.source", { bytes: MB50 });
		const hash = createHash("sha256");
		let count = 0;
		for await (const chunk of stream) {
			hash.update(chunk as Buffer);
			count += (chunk as Buffer).length;
		}
		expect(count).toBe(MB50);
		expect(hash.digest("hex")).toBe(patternHash(MB50));
	}, 60_000);

	test("50 MB to the box arrive intact, and a writer that is faster than the pipe has to wait", async () => {
		const connection = await online();
		const stream = await connection.stream("test.sink", {});
		let drains = 0;
		stream.on("drain", () => {
			drains += 1;
		});
		const answer: Buffer[] = [];
		stream.on("data", (c: Buffer) => answer.push(c));
		const source = patternReadable(MB50);
		await new Promise<void>((resolve, reject) => {
			source.on("error", reject);
			source.on("data", (chunk: Buffer) => {
				if (!stream.write(chunk)) {
					source.pause();
					stream.once("drain", () => source.resume());
				}
			});
			source.on("end", () => {
				stream.end();
				resolve();
			});
		});
		await new Promise((r) => stream.once("end", r));
		expect(Buffer.concat(answer).toString().trim()).toBe(
			`${MB50} ${patternHash(MB50)}`,
		);
		expect(drains).toBeGreaterThan(0);
	}, 60_000);

	test("50 MB both ways at the same time", async () => {
		const connection = await online();
		const stream = await connection.stream("test.echo-stream", {});
		const received = createHash("sha256");
		let count = 0;
		stream.on("data", (chunk: Buffer) => {
			received.update(chunk);
			count += chunk.length;
		});
		const ended = new Promise((r) => stream.once("end", r));
		patternReadable(MB50).pipe(stream);
		await ended;
		expect(count).toBe(MB50);
		expect(received.digest("hex")).toBe(patternHash(MB50));
	}, 60_000);

	test("an error before the bytes is an error of the call", async () => {
		const connection = await online();
		await expect(
			connection.stream("test.streamfail", {}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "no such thing",
		});
	});

	test("destroying the stream or aborting ends the session", async () => {
		const connection = await online();
		const abort = new AbortController();
		const stream = await connection.stream(
			"test.source",
			{ bytes: MB50 },
			{ signal: abort.signal },
		);
		stream.on("error", () => {});
		abort.abort();
		await new Promise((r) => stream.once("close", r));
		expect(stream.destroyed).toBe(true);
		expect(connection.state.link).toBe("online");
	});
});

describe("a box that misbehaves", () => {
	test("an agent that is killed comes back: pending calls fail, the link recovers and a resync is emitted", async () => {
		const connection = await online();
		const events: string[] = [];
		connection.onEvent((e) => events.push(e.topic));
		const pending = connection.request("test.never", {}, {});
		pending.catch(() => {});
		const exit = connection.request("test.exit", {});
		await expect(exit).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "box-2 is offline",
		});
		await until(connection, (l) => l === "offline");
		await until(connection, (l) => l === "online");
		await expect(connection.request("box.ping", {})).resolves.toBeDefined();
		expect(events).toContain("resync");
		expect(events.filter((t) => t === "resync")).toHaveLength(1);
	});

	test("an agent that hangs is closed when box.ping gets no answer", async () => {
		const connection = connect({ FAKE_MODE: "hang" }, "1.0.0", {
			pingDeadMs: 500,
		});
		connection.start();
		await until(connection, (l) => l === "online");
		await until(connection, (l) => l === "offline");
		expect(connection.state.reason).toMatch(/did not answer/);
	});

	test("an agent that sends rubbish is dropped with a reason that does not repeat the rubbish", async () => {
		const connection = connect({ FAKE_MODE: "rubbish" });
		connection.start();
		await until(connection, (l, r) => l === "offline" && r !== null);
		expect(connection.state.reason).toMatch(/unexpected message/);
		expect(connection.state.reason).not.toContain("this is not json");
	});

	test("a line over 1 MiB is dropped", async () => {
		const connection = connect({ FAKE_MODE: "bigline" });
		connection.start();
		await until(connection, (l, r) => l === "offline" && r !== null);
		expect(connection.state.reason).toMatch(/line too long/);
	});
});
