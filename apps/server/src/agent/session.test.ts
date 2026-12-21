import { createHash } from "node:crypto";
import { PassThrough, type Readable } from "node:stream";
import { LineReader } from "@neo/host/box";
import {
	AGENT_MAX_LINE_BYTES,
	AGENT_OPS,
	AgentCallOut,
	AgentControlOut,
	type AgentHello,
	type AgentOpTable,
	AgentStreamOut,
	NeoError,
	parseWireLine,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
	type AgentHandlers,
	type AgentSessionOptions,
	runAgentSession,
} from "./session.js";

const hello: AgentHello = {
	v: 1,
	release: "2026.12.20-1",
	machineId: "0123456789abcdef0123456789abcdef",
	role: "worker",
};

const defs = {
	"box.ping": AGENT_OPS["box.ping"],
	"t.echo": { args: z.unknown(), result: z.unknown() },
	"t.strip": { args: z.strictObject({}), result: z.object({ a: z.number() }) },
	"t.slow": { args: z.strictObject({}), result: z.unknown(), timeoutMs: 80 },
	"t.big": { args: z.strictObject({}), result: z.unknown() },
	"t.count": {
		mode: "call",
		args: z.strictObject({ n: z.number() }),
		result: z.strictObject({ done: z.number() }),
		progress: z.strictObject({ i: z.number() }),
		timeoutMs: 100,
	},
	"t.hold": {
		mode: "call",
		args: z.strictObject({}),
		result: z.unknown(),
		timeoutMs: 5000,
	},
	"t.source": {
		mode: "stream",
		args: z.strictObject({ bytes: z.number() }),
		result: z.null(),
	},
	"t.sink": { mode: "stream", args: z.strictObject({}), result: z.null() },
	"t.nostream": { mode: "stream", args: z.strictObject({}), result: z.null() },
	// operations that return nothing: the answer must still carry a `result` key
	"t.void": { args: z.strictObject({}), result: z.unknown() },
	"t.voidcall": {
		mode: "call",
		args: z.strictObject({}),
		result: z.unknown(),
		progress: z.unknown(),
	},
	"t.voidstream": {
		mode: "stream",
		args: z.strictObject({}),
		result: z.unknown(),
	},
} as const satisfies AgentOpTable;

const seen = { aborted: [] as string[], secretLogged: [] as string[] };

const handlers: AgentHandlers<typeof defs> = {
	"box.ping": async () => ({ t: 5 }),
	"t.echo": async (args, ctx) => {
		if (args && typeof args === "object" && "throw" in args) {
			const kind = (args as { throw: string }).throw;
			if (kind === "neo") throw new NeoError("CONFLICT", "it is taken");
			throw new Error("secret-token-123 leaked in a message");
		}
		if (args && typeof args === "object" && "event" in args)
			ctx.event("t.happened", { n: 1 });
		if (args && typeof args === "object" && "wait" in args) {
			await new Promise<void>((resolve) => {
				ctx.signal.addEventListener("abort", () => {
					seen.aborted.push("echo");
					resolve();
				});
			});
		}
		return args;
	},
	"t.strip": async () => {
		const leaky = { a: 1, secret: "hash-of-a-key" };
		return leaky;
	},
	"t.slow": async (_args, ctx) => {
		await new Promise<void>((resolve) =>
			ctx.signal.addEventListener("abort", () => {
				seen.aborted.push("slow");
				resolve();
			}),
		);
		return null;
	},
	"t.big": async () => "x".repeat(AGENT_MAX_LINE_BYTES),
	"t.count": async ({ n }, ctx) => {
		for (let i = 0; i < n; i += 1) ctx.progress({ i });
		if (n === 99) await new Promise((r) => setTimeout(r, 400));
		return { done: n };
	},
	"t.hold": async (_args, ctx) => {
		await new Promise<void>((resolve) =>
			ctx.signal.addEventListener("abort", () => {
				seen.aborted.push("hold");
				resolve();
			}),
		);
		return null;
	},
	"t.source": async ({ bytes }) => ({
		result: null,
		async run({ output, signal }) {
			let sent = 0;
			while (sent < bytes && !signal.aborted) {
				const n = Math.min(65536, bytes - sent);
				const chunk = Buffer.alloc(n);
				for (let k = 0; k < n; k += 1) chunk[k] = (sent + k) & 0xff;
				sent += n;
				if (!output.write(chunk))
					await new Promise((resolve) => {
						output.once("drain", resolve);
						signal.addEventListener("abort", resolve);
					});
			}
			if (signal.aborted) seen.aborted.push("source");
		},
		// (the write loop above waits for a drain that never comes once the output is gone, unless it also hears the abort)
	}),
	"t.sink": async () => ({
		result: null,
		async run({ input, output }) {
			const hash = createHash("sha256");
			let count = 0;
			for await (const chunk of input) {
				hash.update(chunk as Buffer);
				count += (chunk as Buffer).length;
			}
			output.write(`${count} ${hash.digest("hex")}\n`);
		},
	}),
	"t.nostream": async () => {
		throw new NeoError("NOT_FOUND", "no such thing");
	},
	"t.void": async (_args, ctx) => {
		ctx.event("t.nothing", undefined);
	},
	"t.voidcall": async (_args, ctx) => {
		ctx.progress(undefined);
	},
	"t.voidstream": async () => ({
		result: undefined,
		async run() {},
	}),
};

function start(extra: Partial<Omit<AgentSessionOptions, "ops">> = {}) {
	const input = new PassThrough();
	const output = new PassThrough();
	const reader = new LineReader(output, AGENT_MAX_LINE_BYTES * 2);
	const done = runAgentSession({
		input,
		output,
		hello,
		ops: { defs, handlers },
		openTimeoutMs: 300,
		idleMs: 400,
		log: () => {},
		...extra,
	});
	// the process ends with the session, which closes its stdout
	void done.then(() => output.end());
	const send = (value: unknown) => input.write(`${JSON.stringify(value)}\n`);
	const next = async (): Promise<Record<string, unknown>> => {
		const line = await reader.readLine();
		if (line === null) throw new Error("the session ended");
		return JSON.parse(line) as Record<string, unknown>;
	};
	return { input, output, reader, done, send, next };
}

const collect = async (stream: Readable): Promise<Buffer> => {
	const parts: Buffer[] = [];
	for await (const chunk of stream) parts.push(chunk as Buffer);
	return Buffer.concat(parts);
};

describe("the first lines", () => {
	test("the hello comes first, before anything is asked", async () => {
		const s = start();
		expect(await s.next()).toEqual(hello);
		s.input.end();
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("no first line in time ends the session with a reason", async () => {
		const s = start();
		await s.next();
		expect(await s.next()).toEqual({
			fatal: { code: "INVALID", message: "no first line in time" },
		});
		expect(await s.done).toMatchObject({ code: 2 });
	});

	test("a closed input before the first line is a quiet end", async () => {
		const s = start();
		await s.next();
		s.input.end();
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test.each([
		["malformed", "{nope"],
		["an unknown kind", JSON.stringify({ kind: "shell" })],
		["an extra field", JSON.stringify({ kind: "control", op: "box.ping" })],
		["a call without an operation", JSON.stringify({ kind: "call", args: {} })],
	])(
		"%s ends the session with a reason that does not repeat the line",
		async (_name, line) => {
			const s = start();
			await s.next();
			s.input.write(`${line}\n`);
			const out = await s.next();
			expect(out).toHaveProperty("fatal.code", "INVALID");
			expect(JSON.stringify(out)).not.toContain("shell");
			expect(await s.done).toMatchObject({ code: 2 });
		},
	);

	test("a first line over 1 MiB ends the session", async () => {
		const s = start();
		await s.next();
		s.input.write(`${"x".repeat(AGENT_MAX_LINE_BYTES + 5)}\n`);
		expect(await s.next()).toEqual({
			fatal: { code: "INVALID", message: "line too long" },
		});
		expect(await s.done).toMatchObject({ code: 2 });
	});
});

describe("control session", () => {
	const control = async () => {
		const s = start();
		await s.next();
		s.send({ kind: "control" });
		return s;
	};

	test("answers a request with its id, and the result is checked", async () => {
		const s = await control();
		s.send({ id: 7, op: "box.ping", args: {} });
		expect(await s.next()).toEqual({ id: 7, ok: true, result: { t: 5 } });
		s.input.end();
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("a result is cut to its schema, so a stray field never leaves the box", async () => {
		const s = await control();
		s.send({ id: 1, op: "t.strip", args: {} });
		const out = await s.next();
		expect(out).toEqual({ id: 1, ok: true, result: { a: 1 } });
		s.input.end();
	});

	test("an operation that returns nothing answers null, and box 1's parser takes the line", async () => {
		const s = await control();
		s.send({ id: 3, op: "t.void", args: {} });
		const lines = [await s.next(), await s.next()];
		expect(lines).toContainEqual({ id: 3, ok: true, result: null });
		expect(lines).toContainEqual({ event: { topic: "t.nothing", data: null } });
		for (const line of lines)
			expect(parseWireLine(JSON.stringify(line), AgentControlOut).ok).toBe(
				true,
			);
		s.input.end();
	});

	test("bad arguments are an error of that request and the session goes on", async () => {
		const s = await control();
		s.send({ id: 1, op: "box.ping", args: { extra: 1 } });
		expect(await s.next()).toEqual({
			id: 1,
			ok: false,
			error: { code: "INVALID", message: "Invalid arguments" },
		});
		s.send({ id: 2, op: "box.ping", args: {} });
		expect(await s.next()).toMatchObject({ id: 2, ok: true });
		s.input.end();
	});

	test("an unknown operation ends the session, and so does a call or stream operation", async () => {
		for (const op of ["no.such", "t.count", "t.source", "helper.call"]) {
			const s = await control();
			s.send({ id: 1, op, args: {} });
			// (helper.call is a real operation, but not in this test's table)
			expect(await s.next()).toEqual({
				fatal: { code: "INVALID", message: "unknown operation" },
			});
			expect(await s.done).toMatchObject({ code: 2 });
		}
	});

	test("a malformed request ends the session", async () => {
		const s = await control();
		s.input.write("not json\n");
		expect(await s.next()).toEqual({
			fatal: { code: "INVALID", message: "not JSON" },
		});
		expect(await s.done).toMatchObject({ code: 2 });
	});

	test("an operation that throws a NeoError keeps its code, anything else is a plain failure", async () => {
		const s = await control();
		s.send({ id: 1, op: "t.echo", args: { throw: "neo" } });
		expect(await s.next()).toEqual({
			id: 1,
			ok: false,
			error: { code: "CONFLICT", message: "it is taken" },
		});
		s.send({ id: 2, op: "t.echo", args: { throw: "plain" } });
		const out = await s.next();
		expect(out).toEqual({
			id: 2,
			ok: false,
			error: { code: "INTERNAL", message: "The operation failed" },
		});
		expect(JSON.stringify(out)).not.toContain("secret-token");
		s.input.end();
	});

	test("what the log gets about a failed operation has no part of its message", async () => {
		const logs: string[] = [];
		const s = start({ log: (line) => logs.push(line) });
		await s.next();
		s.send({ kind: "control" });
		s.send({ id: 1, op: "t.echo", args: { throw: "plain" } });
		await s.next();
		s.input.end();
		await s.done;
		expect(logs.join("\n")).toContain("t.echo");
		expect(logs.join("\n")).not.toContain("secret-token");
	});

	test("an answer over 1 MiB becomes an error", async () => {
		const s = await control();
		s.send({ id: 1, op: "t.big", args: {} });
		expect(await s.next()).toEqual({
			id: 1,
			ok: false,
			error: { code: "INTERNAL", message: "The answer is too large" },
		});
		s.input.end();
	});

	test("an event from an operation is pushed on the session", async () => {
		const s = await control();
		s.send({ id: 1, op: "t.echo", args: { event: true } });
		expect(await s.next()).toEqual({
			event: { topic: "t.happened", data: { n: 1 } },
		});
		expect(await s.next()).toMatchObject({ id: 1, ok: true });
		s.input.end();
	});

	test("requests run side by side", async () => {
		const s = await control();
		s.send({ id: 1, op: "t.echo", args: { wait: true } });
		s.send({ id: 2, op: "box.ping", args: {} });
		expect(await s.next()).toMatchObject({ id: 2, ok: true });
		s.input.end();
		await s.done;
	});

	test("a request ends at its timeout and its operation is told to stop", async () => {
		const s = await control();
		s.send({ id: 1, op: "t.slow", args: {} });
		expect(await s.next()).toEqual({
			id: 1,
			ok: false,
			error: { code: "UNAVAILABLE", message: "The operation took too long" },
		});
		expect(seen.aborted).toContain("slow");
		s.input.end();
	});

	test("the 65th open request ends the session", async () => {
		const s = await control();
		for (let id = 0; id < 65; id += 1)
			s.send({ id, op: "t.echo", args: { wait: true } });
		expect(await s.next()).toEqual({
			fatal: { code: "INVALID", message: "too many open requests" },
		});
		expect(await s.done).toMatchObject({ code: 2 });
	});

	test("closing the session tells every open operation to stop", async () => {
		seen.aborted.length = 0;
		const s = await control();
		s.send({ id: 1, op: "t.echo", args: { wait: true } });
		s.send({ id: 2, op: "t.echo", args: { wait: true } });
		await new Promise((r) => setTimeout(r, 30));
		s.input.end();
		expect(await s.done).toMatchObject({ code: 0 });
		expect(seen.aborted.filter((a) => a === "echo")).toHaveLength(2);
	});

	test("a session that hears nothing for too long ends", async () => {
		const s = start({ idleMs: 60 });
		await s.next();
		s.send({ kind: "control" });
		expect(await s.done).toMatchObject({ code: 0, reason: "idle" });
	});
});

describe("call session", () => {
	const call = async (op: string, args: unknown) => {
		const s = start();
		await s.next();
		s.send({ kind: "call", op, args });
		return s;
	};

	test("progress lines, then the result, then the session ends", async () => {
		const s = await call("t.count", { n: 3 });
		expect(await s.next()).toEqual({ progress: { i: 0 } });
		expect(await s.next()).toEqual({ progress: { i: 1 } });
		expect(await s.next()).toEqual({ progress: { i: 2 } });
		expect(await s.next()).toEqual({ ok: true, result: { done: 3 } });
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("a call that returns nothing answers null, and so does its empty progress", async () => {
		const s = await call("t.voidcall", {});
		const first = await s.next();
		const second = await s.next();
		expect(first).toEqual({ progress: null });
		expect(second).toEqual({ ok: true, result: null });
		for (const line of [first, second])
			expect(parseWireLine(JSON.stringify(line), AgentCallOut).ok).toBe(true);
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("an unknown operation, or a request operation as a call, ends the session", async () => {
		for (const op of ["no.such", "box.ping", "t.source"]) {
			const s = await call(op, {});
			expect(await s.next()).toEqual({
				fatal: { code: "INVALID", message: "unknown operation" },
			});
			expect(await s.done).toMatchObject({ code: 2 });
		}
	});

	test("bad arguments are an error answer", async () => {
		const s = await call("t.count", { n: "x" });
		expect(await s.next()).toEqual({
			ok: false,
			error: { code: "INVALID", message: "Invalid arguments" },
		});
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("closing the session aborts the operation", async () => {
		seen.aborted.length = 0;
		const s = await call("t.hold", {});
		await new Promise((r) => setTimeout(r, 30));
		s.input.end();
		await s.done;
		expect(seen.aborted).toContain("hold");
	});

	test("a call that takes too long is aborted and answered as such", async () => {
		const s = await call("t.count", { n: 99 });
		for (let i = 0; i < 99; i += 1) await s.next();
		expect(await s.next()).toEqual({
			ok: false,
			error: { code: "UNAVAILABLE", message: "The operation took too long" },
		});
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("another line after the first one is a violation that aborts the call", async () => {
		seen.aborted.length = 0;
		const s = await call("t.hold", {});
		s.send({ id: 1, op: "box.ping", args: {} });
		expect(await s.next()).toEqual({
			fatal: { code: "INVALID", message: "unexpected line" },
		});
		expect(await s.done).toMatchObject({ code: 2 });
		expect(seen.aborted).toContain("hold");
	});
});

describe("stream session", () => {
	const stream = async (op: string, args: unknown) => {
		const s = start();
		await s.next();
		s.send({ kind: "stream", op, args });
		return s;
	};

	test("one answer line, then raw bytes that the line reader does not touch", async () => {
		const s = await stream("t.source", { bytes: 300_000 });
		expect(await s.next()).toEqual({ ok: true, result: null });
		const rest = await collect(s.reader.takeover());
		expect(rest).toHaveLength(300_000);
		expect(rest[256]).toBe(0);
		expect(rest[299_999]).toBe(299_999 & 0xff);
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("a stream that starts with no result answers null", async () => {
		const s = await stream("t.voidstream", {});
		const line = await s.next();
		expect(line).toEqual({ ok: true, result: null });
		expect(parseWireLine(JSON.stringify(line), AgentStreamOut).ok).toBe(true);
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("bytes written after the first line, newlines and all, reach the operation", async () => {
		const s = await stream("t.sink", {});
		expect(await s.next()).toEqual({ ok: true, result: null });
		const payload = Buffer.alloc(1_000_000);
		for (let i = 0; i < payload.length; i += 1)
			payload[i] = i % 7 === 0 ? 10 : i & 0xff;
		// the first bytes travel in the same chunk as the open line, as they do over ssh
		s.input.write(payload.subarray(0, 1000));
		s.input.write(payload.subarray(1000));
		s.input.end();
		const answer = (await collect(s.reader.takeover())).toString().trim();
		expect(answer).toBe(
			`${payload.length} ${createHash("sha256").update(payload).digest("hex")}`,
		);
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("an error before the bytes is the answer line, and nothing follows", async () => {
		const s = await stream("t.nostream", {});
		expect(await s.next()).toEqual({
			ok: false,
			error: { code: "NOT_FOUND", message: "no such thing" },
		});
		expect(await s.done).toMatchObject({ code: 0 });
	});

	test("an unknown operation, or a call as a stream, ends the session", async () => {
		for (const op of ["no.such", "t.count"]) {
			const s = await stream(op, {});
			expect(await s.next()).toEqual({
				fatal: { code: "INVALID", message: "unknown operation" },
			});
			expect(await s.done).toMatchObject({ code: 2 });
		}
	});

	test("a reader that goes away stops the operation", async () => {
		seen.aborted.length = 0;
		const s = await stream("t.source", { bytes: 500_000_000 });
		await s.next();
		await new Promise((r) => setTimeout(r, 20));
		s.output.destroy();
		await s.done;
		expect(seen.aborted).toContain("source");
	});
});
