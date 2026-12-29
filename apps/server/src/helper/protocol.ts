import { createHash } from "node:crypto";
import type { Server, Socket } from "node:net";
import { createServer } from "node:net";
import {
	type HelperOp,
	HelperRequest,
	type HelperResponse,
	helperOpTimeoutMs,
	helperProgressSchema,
	helperRequestMaxBytes,
	isHelperOp,
	NeoError,
	type NeoErrorCode,
} from "@neo/shared";
import { redact } from "../jobs/redact.js";
import { LIMITS, type Limits } from "./limits.js";
import { runOp } from "./ops.js";

type Handlers = Parameters<typeof runOp>[0];

/**
 * What the journal learns about an unexpected error: the kind, the errno code and syscall of a failed file operation
 * (`EROFS`, `EACCES`: not secret, and what tells a read-only sandbox path from a bug) and a short message with quoted
 * paths and everything unprintable taken out. The caller gets none of it.
 */
export function describeError(error: unknown): string {
	if (!(error instanceof Error)) return "error=?";
	const { code, syscall } = error as NodeJS.ErrnoException;
	const parts = [`error=${error.name.replace(/[^\w.]/g, "?").slice(0, 40)}`];
	if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,30}$/.test(code))
		parts.push(`errno=${code}`);
	if (typeof syscall === "string" && /^[a-z0-9_]{1,30}$/i.test(syscall))
		parts.push(`syscall=${syscall}`);
	const message = error.message
		.replace(/'[^']*'/g, "'...'")
		.replace(/[^\x20-\x7e]/g, "?")
		.slice(0, 120);
	if (message !== "") parts.push(`detail="${message.replace(/"/g, "'")}"`);
	return parts.join(" ");
}

export interface ProtocolDeps {
	handlers: Handlers;
	/** One journal line per request. */
	audit: (line: string) => void;
	limits?: Limits;
	clock?: () => number;
	/**
	 * The kill timer of an operation, in ms (default: its `timeoutMs` in `HELPER_OPS`). Undefined means `limits.requestTimeoutMs`.
	 * Reading the request line is always bounded by `limits.requestTimeoutMs`.
	 */
	timeoutFor?: (op: HelperOp) => number | undefined;
	/**
	 * Rewrites the arguments of an operation before they are put in the journal line (an operation whose arguments carry a
	 * secret hides it here). A hook that throws leaves no arguments in the line. Strings that look like secrets are masked
	 * after the hook, whatever it does.
	 */
	redactArgs?: (op: HelperOp, args: unknown) => unknown;
}

/** A value from a request as it may appear in the journal: no control characters, short. */
export function sanitise(value: unknown, max: number): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	const flat = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, " ");
	const text = (() => {
		try {
			return JSON.stringify(value, (_key, v: unknown) =>
				typeof v === "string" && v.length > max ? `${v.slice(0, max)}...` : v,
			);
		} catch {
			return "?";
		}
	})();
	const out = flat(text ?? "-");
	return out.length > max * 2 ? `${out.slice(0, max * 2)}...` : out;
}

const idOf = (value: unknown): string => {
	const id = (value as { id?: unknown } | null)?.id;
	return typeof id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : "-";
};

/**
 * The UEFI and TPM state a `vm.firmware.write` stage carries is a secret (TPM keys): the journal gets its size, never its first bytes
 * (the cut to `auditValueChars` alone would keep them).
 */
function withoutFirmwareBytes(op: HelperOp, args: unknown): unknown {
	if (op !== "vm.firmware.write" || typeof args !== "object" || args === null)
		return args;
	const { nvram, tpm, ...rest } = args as {
		nvram?: unknown;
		tpm?: unknown;
	} & Record<string, unknown>;
	return {
		...rest,
		...(typeof nvram === "string" ? { nvram: `${nvram.length} chars` } : {}),
		...(Array.isArray(tpm)
			? {
					tpm: tpm.map((file) => ({
						name: (file as { name?: unknown } | null)?.name,
						data: `${String((file as { data?: unknown } | null)?.data ?? "").length} chars`,
					})),
				}
			: {}),
	};
}

/** Which sockets `proc.sockets` asks about says what other programs are connected: the journal gets how many. */
function withoutSocketNumbers(op: HelperOp, args: unknown): unknown {
	if (op !== "proc.sockets") return args;
	const inodes = (args as { inodes?: unknown } | null)?.inodes;
	return { inodes: Array.isArray(inodes) ? inodes.length : "?" };
}

/**
 * The id of a drive without a WWN holds its serial number (`disk.drives`): the journal of a `drive.*` operation gets a short
 * hash of it instead. Only the fields named here go beside it: a refused request can carry an id under any other name.
 */
function withoutDriveSerial(op: HelperOp, args: unknown): unknown {
	if (!op.startsWith("drive.")) return args;
	const { driveId, partition, target, fs, label, table, parts, expect } =
		(args ?? {}) as Record<string, unknown>;
	return {
		drive: createHash("sha256")
			.update(String(driveId))
			.digest("hex")
			.slice(0, 12),
		partition,
		target,
		fs,
		label,
		table,
		parts,
		expect,
	};
}

/** What is searched for in the log is nobody's business, and would be found by the same search the next time. */
function withoutSearch(op: HelperOp, args: unknown): unknown {
	if (!READS_THE_LOG.has(op)) return args;
	return { source: (args as { source?: unknown } | null)?.source };
}

/** The journal text of an operation's arguments: through the hook, secrets masked in every string, cut short. */
function auditArgs(
	deps: ProtocolDeps,
	limits: Limits,
	op: HelperOp,
	args: unknown,
): string {
	try {
		const bare = withoutDriveSerial(
			op,
			withoutSocketNumbers(
				op,
				withoutFirmwareBytes(op, withoutSearch(op, args)),
			),
		);
		const shown = deps.redactArgs ? deps.redactArgs(op, bare) : bare;
		const text = JSON.stringify(shown, (_key, v: unknown) =>
			typeof v === "string" ? redact(v) : v,
		);
		return sanitise(
			text === undefined ? undefined : JSON.parse(text),
			limits.auditValueChars,
		);
	} catch {
		return "?";
	}
}

/**
 * Operations the server runs on every sampling round (every 30 s, every 5 s with a page open): a successful call writes no
 * journal line, or the audit trail of the privileged operations drowns in telemetry. Failures and refusals are always journaled.
 */
const QUIET_WHEN_OK: ReadonlySet<string> = new Set([
	"power.read",
	// The Drives page asks every 5 s while it is open.
	"disk.drives",
	// The process overview looks every 10 s, always; at the open files every 6 s while it is watched.
	"proc.sample",
	"proc.files",
	// and which process holds a socket, after a look in which an unknown one moved data.
	"proc.sockets",
	"journal.read",
	"journal.boots",
]);

/**
 * These read the journal this process writes to: a page that follows it asks every two seconds, and a line about each refusal would
 * be what the next answer shows. So a refusal writes none either, and a bug one line a minute.
 */
const READS_THE_LOG: ReadonlySet<string> = new Set([
	"journal.read",
	"journal.boots",
]);
const LOG_BUG_EVERY_MS = 60_000;
const lastLogBug = new WeakMap<ProtocolDeps, number>();

/** The whole of a chunk sent after the request that asks the operation to stop: `stop` and a line end, nothing else. */
const STOP_LINE = /^stop\r?\n$/;

const HEAD = /^\{"v":1,"id":"[A-Za-z0-9-]{1,64}","op":"([a-z.]{1,40})"/;

/**
 * How large a request may grow once it passed the common limit: only an operation that declares `requestMaxBytes` and is
 * named in the first bytes (`{"v":1,"id":"..","op":".."`, the order our client writes) gets more; anything else keeps the limit.
 */
export function largeCapOf(head: Buffer, limits: Limits): number {
	const match = HEAD.exec(head.subarray(0, 200).toString("latin1"));
	const op = match?.[1];
	if (!op || !isHelperOp(op)) return limits.maxRequestBytes;
	return Math.max(limits.maxRequestBytes, helperRequestMaxBytes(op));
}

/** Reads one request from a connection, answers it, closes. Never throws. */
export function serve(socket: Socket, deps: ProtocolDeps): Promise<void> {
	const limits = deps.limits ?? LIMITS;
	const clock = deps.clock ?? Date.now;
	return new Promise((done) => {
		const started = clock();
		const chunks: Buffer[] = [];
		let size = 0;
		let finished = false;
		let handling = false;
		let cap: number | undefined;

		const finish = (
			response: HelperResponse,
			auditLine: string,
			quiet = false,
		) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			if (!quiet) deps.audit(`${auditLine} ms=${clock() - started}`);
			let text = `${JSON.stringify(response)}\n`;
			if (Buffer.byteLength(text) > limits.maxResponseBytes)
				text = `${JSON.stringify({
					v: 1,
					id: response.id,
					ok: false,
					error: { code: "INTERNAL", message: "The answer is too large" },
				})}\n`;
			socket.end(text, () => done());
			// A client that keeps its side open after the answer does not keep the connection (or the process) alive.
			setTimeout(() => socket.destroy(), 2000).unref();
		};
		const fail = (
			id: string,
			code: NeoErrorCode,
			message: string,
			auditLine: string,
		) => {
			let quiet = false;
			if (readsLog) {
				const last = lastLogBug.get(deps);
				quiet =
					code !== "INTERNAL" ||
					(last !== undefined && clock() - last < LOG_BUG_EVERY_MS);
				if (!quiet) lastLogBug.set(deps, clock());
			}
			finish(
				{
					v: 1,
					id,
					ok: false,
					error: { code, message: message.slice(0, 500) },
				},
				`${auditLine} ok=false code=${code}`,
				quiet,
			);
		};

		// The operation, once it is known, for the journal line of a request that ran out of time.
		let head = "neo-helper op=?";
		let requestId = "-";
		let readsLog = false;
		let timer: ReturnType<typeof setTimeout>;
		// Ends a long operation: a `stop` line from the client, a connection that closed, the operation's timer running out.
		const stopper = new AbortController();
		const arm = (ms: number) => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				stopper.abort();
				fail(requestId, "UNAVAILABLE", "The request took too long", head);
			}, ms);
		};
		arm(limits.requestTimeoutMs);
		socket.on("error", () => {
			finished = true;
			clearTimeout(timer);
			stopper.abort();
			done();
		});
		socket.on("close", () => {
			clearTimeout(timer);
			stopper.abort();
			done();
		});

		const handle = async (line: string) => {
			let json: unknown;
			try {
				json = JSON.parse(line);
			} catch {
				return fail(
					"-",
					"INVALID",
					"The request is not JSON",
					"neo-helper op=?",
				);
			}
			const parsed = HelperRequest.safeParse(json);
			if (!parsed.success)
				return fail(
					idOf(json),
					"INVALID",
					`Bad request: ${parsed.error.issues
						.map((i) => `${i.path.join(".") || "request"}: ${i.message}`)
						.join("; ")}`.slice(0, limits.errorMessageChars),
					"neo-helper op=?",
				);
			const { id, op, args } = parsed.data;
			const opText = sanitise(op, 40).replace(/^"|"$/g, "");
			if (!isHelperOp(op))
				return fail(
					id,
					"INVALID",
					"Unknown operation",
					`neo-helper op=${opText}`,
				);
			// The first bytes said which operation may be large; the parsed one has the last word.
			if (
				Buffer.byteLength(line) >
				Math.max(limits.maxRequestBytes, helperRequestMaxBytes(op))
			)
				return fail(
					id,
					"INVALID",
					"The request is too large",
					`neo-helper op=${opText}`,
				);
			requestId = id;
			readsLog = READS_THE_LOG.has(op);
			head = `neo-helper op=${op} args=${auditArgs(deps, limits, op, args)}`;
			// An operation with a timer of its own is held to that one, shorter or longer than the default.
			const own = (deps.timeoutFor ?? helperOpTimeoutMs)(op);
			if (own !== undefined) arm(Math.max(1, own - (clock() - started)));
			// A long operation that reports progress gets a function for it: checked against the operation's schema, rate limited and
			// bounded in size, and never while earlier lines still wait to be read. What does not pass is dropped, never an error.
			const progressSchema = helperProgressSchema(op);
			let lastProgress: number | null = null;
			const progress = progressSchema
				? (value: unknown) => {
						if (finished || socket.destroyed || !socket.writable) return;
						const at = clock();
						if (
							lastProgress !== null &&
							at - lastProgress < limits.progressMinIntervalMs
						)
							return;
						if (socket.writableLength > limits.maxProgressBacklogBytes) return;
						const checked = progressSchema.safeParse(value);
						if (!checked.success) return;
						const text = `${JSON.stringify({ v: 1, id, progress: checked.data })}\n`;
						if (Buffer.byteLength(text) > limits.maxProgressBytes) return;
						lastProgress = at;
						socket.write(text);
					}
				: undefined;
			try {
				const { result } = await runOp(deps.handlers, op, args, {
					signal: stopper.signal,
					progress,
				});
				finish(
					{ v: 1, id, ok: true, result },
					`${head} ok=true`,
					QUIET_WHEN_OK.has(op),
				);
			} catch (error) {
				if (error instanceof NeoError)
					return fail(id, error.code, error.message, head);
				// A bug: the journal gets the kind of error, the caller gets nothing it could learn from.
				fail(
					id,
					"INTERNAL",
					"The helper failed",
					`${head} ${describeError(error)}`,
				);
			}
		};

		socket.on("data", (chunk: Buffer) => {
			if (finished) return;
			if (handling) {
				// After the request the only thing a client may say is `stop` (a long operation wraps up and still answers);
				// everything else is dropped unread.
				if (STOP_LINE.test(chunk.subarray(0, 16).toString("latin1")))
					stopper.abort();
				return;
			}
			size += chunk.length;
			// Over the limit before a newline arrived: refuse without looking at the bytes, except for the operations that
			// declare a larger request (firmware state) and say so in the first bytes, where our client puts the operation.
			if (size > limits.maxRequestBytes) {
				cap ??= largeCapOf(Buffer.concat([...chunks, chunk]), limits);
				if (size > cap) {
					chunks.length = 0;
					fail("-", "INVALID", "The request is too large", "neo-helper op=?");
					return;
				}
			}
			chunks.push(chunk);
			const all = Buffer.concat(chunks);
			const newline = all.indexOf(0x0a);
			if (newline === -1) return;
			handling = true;
			// A client that was told to stop while it set the call up sends `stop` right behind the request, and both can arrive in
			// one chunk: look at what follows the request's newline too, or that stop would be lost.
			if (
				STOP_LINE.test(
					all.subarray(newline + 1, newline + 17).toString("latin1"),
				)
			)
				stopper.abort();
			void handle(all.subarray(0, newline).toString("utf8"));
		});
		socket.on("end", () => {
			if (!finished && !handling)
				fail("-", "INVALID", "The request is incomplete", "neo-helper op=?");
		});
	});
}

export interface HelperServer {
	server: Server;
	/** Open connections right now. */
	active(): number;
	/** Epoch ms of the last connection that opened or closed. */
	lastActivity(): number;
}

/** The server: at most `maxConnections` at a time; one more is told it is busy and closed. */
export function createHelperServer(deps: ProtocolDeps): HelperServer {
	const limits = deps.limits ?? LIMITS;
	const clock = deps.clock ?? Date.now;
	let active = 0;
	let last = clock();
	const server = createServer((socket) => {
		last = clock();
		if (active >= limits.maxConnections) {
			socket.end(
				`${JSON.stringify({ v: 1, id: "-", ok: false, error: { code: "UNAVAILABLE", message: "neo-helper is busy" } })}\n`,
			);
			socket.on("error", () => {});
			return;
		}
		active += 1;
		void serve(socket, deps).finally(() => {
			active -= 1;
			last = clock();
		});
	});
	return { server, active: () => active, lastActivity: () => last };
}
