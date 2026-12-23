import { z } from "zod";
import { NeoErrorCode } from "./errors.js";

// The protocol of one session between box 1 and the agent on a second box (./boxes.ts has the operations). A file of its own,
// so that the agent process of a log stream or a shell loads this and not the schemas of every operation.

/** The wire protocol number. The format of the core operations never changes without a new one. */
export const AGENT_PROTOCOL = 1;
/** A line is at most this many bytes, in both directions (the newline not counted). */
export const AGENT_MAX_LINE_BYTES = 1024 * 1024;
/** At most this many requests are open on one control session. */
export const AGENT_MAX_OPEN_REQUESTS = 64;
/** A request ends after this long unless its operation says otherwise. */
export const AGENT_DEFAULT_TIMEOUT_MS = 30_000;
/** The agent leaves a session whose first line does not come within this time. */
export const AGENT_OPEN_TIMEOUT_MS = 10_000;

/** What the agent says first on every session. */
export const AgentHello = z.strictObject({
	v: z.literal(AGENT_PROTOCOL),
	/** The release the agent runs (`<release>/VERSION`). */
	release: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}$/),
	/** A hash of the machine id (never the machine id itself): the same machine, the same value. */
	machineId: z.string().regex(/^[0-9a-f]{32}$/),
	role: z.literal("worker"),
});
export type AgentHello = z.infer<typeof AgentHello>;

/** The name of an operation: dotted lower case words, `box.info`. */
export const AgentOpName = z
	.string()
	.regex(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/)
	.max(64);

/** The first line from box 1: what this session is for. */
export const AgentOpen = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("control") }),
	/** One long operation, with progress; closing the session aborts it. */
	z.strictObject({
		kind: z.literal("call"),
		op: AgentOpName,
		args: z.unknown(),
	}),
	/** One JSON line of answer, then raw bytes. */
	z.strictObject({
		kind: z.literal("stream"),
		op: AgentOpName,
		args: z.unknown(),
	}),
]);
export type AgentOpen = z.infer<typeof AgentOpen>;

/** A request on the control session. */
export const AgentRequest = z.strictObject({
	id: z
		.number()
		.int()
		.min(0)
		.max(2 ** 31 - 1),
	op: AgentOpName,
	args: z.unknown(),
});
export type AgentRequest = z.infer<typeof AgentRequest>;

/** An error as it crosses the wire. The message is meant for the owner and never holds a secret. */
export const AgentError = z.strictObject({
	code: NeoErrorCode,
	message: z.string().max(500),
});
export type AgentError = z.infer<typeof AgentError>;

const Fatal = z.strictObject({ fatal: AgentError });
const Reply = z.union([
	z.strictObject({
		id: AgentRequest.shape.id,
		ok: z.literal(true),
		result: z.unknown(),
	}),
	z.strictObject({
		id: AgentRequest.shape.id,
		ok: z.literal(false),
		error: AgentError,
	}),
]);

/** A line from the agent on the control session: an answer, an event the agent pushes, or the reason it ends the session. */
export const AgentControlOut = z.union([
	Reply,
	z.strictObject({
		event: z.strictObject({
			topic: z.string().min(1).max(64),
			data: z.unknown(),
		}),
	}),
	Fatal,
]);
export type AgentControlOut = z.infer<typeof AgentControlOut>;

/** A line from the agent on a call session: progress, then the one final answer (or the reason it ends the session). */
export const AgentCallOut = z.union([
	z.strictObject({ progress: z.unknown() }),
	z.strictObject({ ok: z.literal(true), result: z.unknown() }),
	z.strictObject({ ok: z.literal(false), error: AgentError }),
	Fatal,
]);
export type AgentCallOut = z.infer<typeof AgentCallOut>;

/** The first line from the agent on a stream session; raw bytes follow an `ok`. */
export const AgentStreamOut = z.union([
	z.strictObject({ ok: z.literal(true), result: z.unknown() }),
	z.strictObject({ ok: z.literal(false), error: AgentError }),
	Fatal,
]);
export type AgentStreamOut = z.infer<typeof AgentStreamOut>;

export type WireParse<T> =
	{ ok: true; value: T } | { ok: false; reason: string };

/**
 * One line, size checked in bytes, parsed as JSON and checked against `schema`. The reason is a fixed phrase: it is shown to the
 * owner and written to logs, so it never holds any of the line.
 */
export function parseWireLine<T>(
	line: string,
	schema: z.ZodType<T>,
): WireParse<T> {
	if (
		line.length > AGENT_MAX_LINE_BYTES ||
		new TextEncoder().encode(line).length > AGENT_MAX_LINE_BYTES
	)
		return { ok: false, reason: "line too long" };
	let json: unknown;
	try {
		json = JSON.parse(line);
	} catch {
		return { ok: false, reason: "not JSON" };
	}
	const parsed = schema.safeParse(json);
	return parsed.success
		? { ok: true, value: parsed.data }
		: { ok: false, reason: "unexpected message" };
}

/** How an operation is called: one answer on the control session, a long call with progress, or a byte stream. */
export type AgentMode = "request" | "call" | "stream";

export interface AgentOpDef {
	args: z.ZodType;
	result: z.ZodType;
	/** Checks `progress` lines of a call. Without it a call has none. */
	progress?: z.ZodType;
	/** Default `request`. A call or stream operation is refused on the control session and the other way round. */
	mode?: AgentMode;
	/** Still works when the two boxes run different releases. Their wire format never changes without a new protocol number. */
	core?: true;
	/**
	 * A call whose handler has something to remove when it is cut off: after an abort the agent waits (bounded) for the handler to
	 * end before the session, and with it the process, leaves.
	 */
	settle?: true;
	/** Default `AGENT_DEFAULT_TIMEOUT_MS`. A stream has none. */
	timeoutMs?: number;
}

export type AgentOpTable = Readonly<Record<string, AgentOpDef>>;
