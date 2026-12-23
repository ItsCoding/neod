import type { Readable, Writable } from "node:stream";
import { LineError, LineReader } from "@neo/host/box/lines";
import {
	AGENT_DEFAULT_TIMEOUT_MS,
	AGENT_MAX_LINE_BYTES,
	AGENT_MAX_OPEN_REQUESTS,
	AGENT_OPEN_TIMEOUT_MS,
	AgentControlOut,
	type AgentError,
	type AgentHello,
	type AgentOpDef,
	AgentOpen,
	type AgentOpTable,
	AgentRequest,
	parseWireLine,
} from "@neo/shared/agent-wire";
import { NeoError } from "@neo/shared/errors";
import type { z } from "zod";

// The agent's side of the protocol in `@neo/shared/boxes`: one session of box 1 on stdin and stdout. This file is the trust boundary
// of the second box: every line is size checked and parsed against a schema, an operation that is not in the table (or is of another
// mode) ends the session, results are cut to their schema before they leave, and nothing an operation throws is passed on except
// what a `NeoError` says on purpose.

export interface AgentContext {
	/** Set when the session closes, the operation times out or box 1 goes away. */
	signal: AbortSignal;
	/** A progress line of a call; checked against the operation's `progress` schema and dropped if it has none or does not fit. */
	progress(value: unknown): void;
	/** Pushes an event on the control session. */
	event(topic: string, data: unknown): void;
}

export interface StreamIo {
	/** What box 1 sends after the first line, untouched. */
	input: Readable;
	/** The bytes after the one answer line. */
	output: Writable;
	signal: AbortSignal;
}

export interface StreamStart {
	/** The result in the answer line, checked against the operation's schema. */
	result: unknown;
	/** Moves the bytes. The session ends, and the process with it, when this returns. */
	run(io: StreamIo): Promise<void>;
}

type HandlerOf<D extends AgentOpDef> = D extends { mode: "stream" }
	? (
			args: z.output<D["args"]>,
			ctx: { signal: AbortSignal },
		) => Promise<StreamStart>
	: (
			args: z.output<D["args"]>,
			ctx: AgentContext,
		) => Promise<z.input<D["result"]>>;

export type AgentHandlers<T extends AgentOpTable> = {
	[K in keyof T]: HandlerOf<T[K]>;
};

/** What the agent pushes on a control session without being asked (the events of the VM driver). */
export interface AgentEvents {
	/** Starts pushing; the returned function stops it. `push` is called with a topic and the data of one event. */
	subscribe(push: (topic: string, data: unknown) => void): () => void;
}

export interface AgentOps<T extends AgentOpTable> {
	defs: T;
	handlers: AgentHandlers<T>;
	/** Pushed on every control session for as long as it lasts. */
	events?: AgentEvents | null;
}

export interface AgentSessionOptions<T extends AgentOpTable = AgentOpTable> {
	input: Readable;
	output: Writable;
	hello: AgentHello;
	/** The operations; as a function they are made once box 1 has said what the session is for, so only that is loaded. */
	ops: AgentOps<T> | ((opened: AgentOpen) => Promise<AgentOps<T>>);
	/** How long box 1 gets to send its first line. */
	openTimeoutMs?: number;
	/** A control session that hears nothing from box 1 for this long ends (box 1 pings every 15 s). */
	idleMs?: number;
	/** One line of diagnostics: never a request, an argument or an error message. */
	log?(line: string): void;
}

export interface AgentSessionEnd {
	/** 0 for an ordinary end, 2 when box 1 broke the protocol, 1 for anything else. */
	code: number;
	reason: string;
}

export const AGENT_IDLE_MS = 120_000;
/** How long an aborted call that must clean up (`settle`) may take before the session leaves anyway. */
const SETTLE_MS = 10_000;

const TIMEOUT = Symbol("timeout");

function after(ms: number): {
	promise: Promise<typeof TIMEOUT>;
	cancel(): void;
} {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const promise = new Promise<typeof TIMEOUT>((resolve) => {
		timer = setTimeout(() => resolve(TIMEOUT), ms);
	});
	return { promise, cancel: () => clearTimeout(timer) };
}

const errorLine = (code: AgentError["code"], message: string) => ({
	ok: false as const,
	error: { code, message },
});

export async function runAgentSession<T extends AgentOpTable>(
	o: AgentSessionOptions<T>,
): Promise<AgentSessionEnd> {
	const log = o.log ?? (() => {});
	const { input, output } = o;
	const gone = new AbortController();
	let outputClosed = false;
	const outputGone = new Promise<void>((resolve) => {
		const closed = (): void => {
			outputClosed = true;
			gone.abort();
			resolve();
		};
		output.on("close", closed);
		output.on("error", closed);
	});

	/** One JSON line. Returns false when it was not sent (output gone, or the line is over the limit). */
	const send = (value: unknown): boolean => {
		if (outputClosed) return false;
		const line = `${JSON.stringify(value)}\n`;
		if (Buffer.byteLength(line) > AGENT_MAX_LINE_BYTES + 1) return false;
		output.write(line);
		return true;
	};
	const fatal = (message: string): AgentSessionEnd => {
		send({ fatal: { code: "INVALID", message } });
		log(`session ended: ${message}`);
		return { code: 2, reason: message };
	};
	const failure = (op: string, error: unknown): AgentError => {
		if (error instanceof NeoError)
			return { code: error.code, message: error.message.slice(0, 500) };
		// the name of the error and the operation, never the message: it may hold a path or a secret
		log(`${op} failed (${error instanceof Error ? error.name : typeof error})`);
		return { code: "INTERNAL", message: "The operation failed" };
	};
	/** The answer of an operation: its result cut to the schema, or the error that says why not. */
	const answerOf = (
		op: string,
		def: AgentOpDef,
		result: unknown,
	): { ok: true; result: unknown } | ReturnType<typeof errorLine> => {
		// An operation that returns nothing answers `null`: JSON drops an `undefined` property, and box 1 requires the `result` key.
		const parsed = def.result.safeParse(result ?? null);
		if (!parsed.success) {
			log(`${op} produced a result that does not fit its schema`);
			return errorLine("INTERNAL", "The agent produced an invalid result");
		}
		return { ok: true, result: parsed.data ?? null };
	};

	send(o.hello);
	const reader = new LineReader(input, AGENT_MAX_LINE_BYTES);

	// the first line says what this session is for
	const wait = after(o.openTimeoutMs ?? AGENT_OPEN_TIMEOUT_MS);
	let first: string | null | typeof TIMEOUT;
	try {
		first = await Promise.race([reader.readLine(), wait.promise]);
	} catch (error) {
		return fatal(error instanceof LineError ? error.message : "unreadable");
	} finally {
		wait.cancel();
	}
	if (first === TIMEOUT) return fatal("no first line in time");
	if (first === null) return { code: 0, reason: "closed" };
	const open = parseWireLine(first, AgentOpen);
	if (!open.ok) return fatal(open.reason);

	const opened = open.value;
	const ops = typeof o.ops === "function" ? await o.ops(opened) : o.ops;
	const defs: AgentOpTable = ops.defs;
	const handlers = ops.handlers as unknown as Record<
		string,
		(args: unknown, ctx: unknown) => Promise<unknown>
	>;
	if (opened.kind === "control") return await control();
	const def = Object.hasOwn(defs, opened.op) ? defs[opened.op] : undefined;
	const handler = Object.hasOwn(handlers, opened.op)
		? handlers[opened.op]
		: undefined;
	if (!def || !handler || (def.mode ?? "request") !== opened.kind)
		return fatal("unknown operation");
	const args = def.args.safeParse(opened.args);
	if (!args.success) {
		send(errorLine("INVALID", "Invalid arguments"));
		return { code: 0, reason: "invalid arguments" };
	}
	return opened.kind === "call"
		? await call(opened.op, def, handler, args.data)
		: await stream(opened.op, def, handler, args.data);

	async function control(): Promise<AgentSessionEnd> {
		const open = new Map<number, AbortController>();
		const idleMs = o.idleMs ?? AGENT_IDLE_MS;
		// events the agent pushes on its own (the machines of this box): checked against the line schema and the size limit like any line
		let unsubscribe: (() => void) | undefined;
		try {
			unsubscribe = ops.events?.subscribe((topic, data) => {
				if (topic.length === 0 || topic.length > 64) return;
				const event = { event: { topic, data: data ?? null } };
				if (AgentControlOut.safeParse(event).success) send(event);
			});
		} catch {
			log("the events could not be started");
		}
		try {
			return await controlLoop(open, idleMs);
		} finally {
			unsubscribe?.();
		}
	}

	async function controlLoop(
		open: Map<number, AbortController>,
		idleMs: number,
	): Promise<AgentSessionEnd> {
		const abortAll = (): void => {
			for (const controller of open.values()) controller.abort();
		};
		for (;;) {
			const idle = after(idleMs);
			let line: string | null | typeof TIMEOUT;
			try {
				line = await Promise.race([
					reader.readLine(),
					idle.promise,
					outputGone.then(() => null),
				]);
			} catch (error) {
				abortAll();
				return fatal(error instanceof LineError ? error.message : "unreadable");
			} finally {
				idle.cancel();
			}
			if (line === TIMEOUT) {
				abortAll();
				return { code: 0, reason: "idle" };
			}
			if (line === null) {
				abortAll();
				return { code: 0, reason: "closed" };
			}
			const parsed = parseWireLine(line, AgentRequest);
			if (!parsed.ok) {
				abortAll();
				return fatal(parsed.reason);
			}
			const request = parsed.value;
			const def = Object.hasOwn(defs, request.op)
				? defs[request.op]
				: undefined;
			const handler = Object.hasOwn(handlers, request.op)
				? handlers[request.op]
				: undefined;
			if (!def || !handler || (def.mode ?? "request") !== "request") {
				abortAll();
				return fatal("unknown operation");
			}
			if (open.size >= AGENT_MAX_OPEN_REQUESTS) {
				abortAll();
				return fatal("too many open requests");
			}
			if (open.has(request.id)) {
				abortAll();
				return fatal("request id in use");
			}
			const args = def.args.safeParse(request.args);
			if (!args.success) {
				send({ id: request.id, ...errorLine("INVALID", "Invalid arguments") });
				continue;
			}
			const controller = new AbortController();
			open.set(request.id, controller);
			let settled = false;
			const settle = (answer: object): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				open.delete(request.id);
				if (!send({ id: request.id, ...answer }))
					send({
						id: request.id,
						...errorLine("INTERNAL", "The answer is too large"),
					});
			};
			const timer = setTimeout(() => {
				controller.abort();
				settle(errorLine("UNAVAILABLE", "The operation took too long"));
			}, def.timeoutMs ?? AGENT_DEFAULT_TIMEOUT_MS);
			const context: AgentContext = {
				signal: controller.signal,
				progress: () => {},
				event: (topic, data) => {
					if (settled) return;
					const event = { event: { topic, data: data ?? null } };
					if (AgentControlOut.safeParse(event).success) send(event);
				},
			};
			const opName = request.op;
			Promise.resolve()
				.then(() => handler(args.data, context))
				.then(
					(result) => settle(answerOf(opName, def, result)),
					(error: unknown) =>
						settle({ ok: false, error: failure(opName, error) }),
				);
		}
	}

	async function call(
		op: string,
		def: AgentOpDef,
		handler: (args: unknown, ctx: unknown) => Promise<unknown>,
		args: unknown,
	): Promise<AgentSessionEnd> {
		const controller = new AbortController();
		gone.signal.addEventListener("abort", () => controller.abort());
		let over = false;
		const context: AgentContext = {
			signal: controller.signal,
			progress: (value) => {
				if (over || !def.progress) return;
				const parsed = def.progress.safeParse(value);
				if (parsed.success) send({ progress: parsed.data ?? null });
			},
			event: () => {},
		};
		// box 1 sends nothing more: the end of the input, or any other line, stops the operation
		const watch = reader.readLine().then(
			(line) => ({ kind: "input" as const, line }),
			() => ({ kind: "input" as const, line: "unreadable" as string | null }),
		);
		const limit = after(def.timeoutMs ?? AGENT_DEFAULT_TIMEOUT_MS);
		const run = Promise.resolve()
			.then(() => handler(args, context))
			.then(
				(value) => ({ kind: "result" as const, value }),
				(error: unknown) => ({ kind: "error" as const, error }),
			);
		const outcome = await Promise.race([
			run,
			watch,
			limit.promise.then(() => ({ kind: "timeout" as const })),
			outputGone.then(() => ({ kind: "gone" as const })),
		]);
		limit.cancel();
		over = true;
		if (outcome.kind === "result") {
			const answer = answerOf(op, def, outcome.value);
			if (!send(answer)) send(errorLine("INTERNAL", "The answer is too large"));
			return { code: 0, reason: "done" };
		}
		controller.abort();
		// the process leaves right after this returns: a handler with something to remove gets the time to remove it
		if (def.settle && outcome.kind !== "error") {
			const grace = after(SETTLE_MS);
			await Promise.race([run, grace.promise]);
			grace.cancel();
		}
		if (outcome.kind === "error") {
			send({ ok: false, error: failure(op, outcome.error) });
			return { code: 0, reason: "failed" };
		}
		if (outcome.kind === "timeout") {
			send(errorLine("UNAVAILABLE", "The operation took too long"));
			return { code: 0, reason: "timeout" };
		}
		if (outcome.kind === "input" && outcome.line !== null)
			return fatal("unexpected line");
		return { code: 0, reason: "closed" };
	}

	async function stream(
		op: string,
		def: AgentOpDef,
		handler: (args: unknown, ctx: unknown) => Promise<unknown>,
		args: unknown,
	): Promise<AgentSessionEnd> {
		let started: StreamStart;
		try {
			started = (await handler(args, { signal: gone.signal })) as StreamStart;
		} catch (error) {
			send({ ok: false, error: failure(op, error) });
			return { code: 0, reason: "failed" };
		}
		const answer = answerOf(op, def, started.result);
		if (!answer.ok || !send(answer)) {
			if (answer.ok) send(errorLine("INTERNAL", "The answer is too large"));
			else send(answer);
			return { code: 0, reason: "failed" };
		}
		const bytes = reader.takeover();
		const finished = Promise.resolve()
			.then(() => started.run({ input: bytes, output, signal: gone.signal }))
			.then(
				() => ({ failed: false as const }),
				(error: unknown) => {
					log(
						`${op} failed (${error instanceof Error ? error.name : typeof error})`,
					);
					return { failed: true as const };
				},
			);
		const result = await Promise.race([
			finished,
			outputGone.then(() => ({ failed: true as const, gone: true })),
		]);
		return result.failed
			? { code: 1, reason: "stream failed" }
			: { code: 0, reason: "done" };
	}
}
