import { randomBytes } from "node:crypto";
import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import {
	HELPER_MAX_PROGRESS_BYTES,
	HELPER_MAX_RESPONSE_BYTES,
	HELPER_OPS,
	HELPER_PROGRESS_MIN_INTERVAL_MS,
	HELPER_SOCKET,
	type HelperArgs,
	type HelperOp,
	type HelperProgress,
	HelperResponse,
	type HelperResult,
	helperClientTimeoutMs,
	helperProgressSchema,
	helperRequestMaxBytes,
	NeoError,
	withoutRecoveryKey,
} from "@neo/shared";
import type {
	HelperCallOptions,
	HelperClient,
	RealHelperOptions,
} from "./ports.js";

/** How long the helper gets to wrap up a walk after it was told to stop (its own grace time is 30 s). */
const STOP_GRACE_MS = 45_000;

const UNAVAILABLE_TEXT =
	"neo-helper is not running (sudo systemctl status neo-helper.socket)";

/**
 * The client of neo-helper (4.1m): one connection per call, one JSON line each way. The answer is read up to
 * `HELPER_MAX_RESPONSE_BYTES`, must be a `HelperResponse` for the request's id, and its result is parsed by the
 * operation's own schema before anybody sees it. A helper that is down is UNAVAILABLE, never a crash.
 */
export function createRealHelper(opts: RealHelperOptions = {}): HelperClient {
	const socket = opts.socket ?? HELPER_SOCKET;
	const connect: () => Duplex = opts.connect ?? (() => netConnect(socket));

	async function call<O extends HelperOp>(
		op: O,
		args: HelperArgs<O>,
		callOpts: HelperCallOptions<O> = {},
	): Promise<HelperResult<O>> {
		const schemas = HELPER_OPS[op];
		const progressSchema = helperProgressSchema(op);
		const parsedArgs = schemas.args.safeParse(args);
		if (!parsedArgs.success)
			throw new NeoError("INVALID", "Invalid helper arguments");
		const id = randomBytes(12).toString("hex");
		const request = `${JSON.stringify({ v: 1, id, op, args: parsedArgs.data })}\n`;
		if (Buffer.byteLength(request) > helperRequestMaxBytes(op))
			throw new NeoError("INVALID", "The helper request is too large");

		const line = await new Promise<string>((resolve, reject) => {
			const stream = connect();
			let settled = false;
			const settle = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearTimeout(stopTimer);
				callOpts.signal?.removeEventListener("abort", stop);
				stream.destroy();
				fn();
			};
			const timer = setTimeout(
				() =>
					settle(() =>
						reject(
							new NeoError("UNAVAILABLE", "neo-helper did not answer in time"),
						),
					),
				opts.timeoutMs ?? helperClientTimeoutMs(op),
			);
			// A stop: one `stop` line after the request. The operation wraps up and still answers; if it does not within the
			// grace time, the call is given up.
			let stopTimer: ReturnType<typeof setTimeout> | undefined;
			let stopped = false;
			const stop = () => {
				if (stopped || settled) return;
				stopped = true;
				stream.write("stop\n");
				stopTimer = setTimeout(
					() =>
						settle(() =>
							reject(
								new NeoError("UNAVAILABLE", "neo-helper did not stop in time"),
							),
						),
					opts.stopGraceMs ?? STOP_GRACE_MS,
				);
			};
			stream.on("error", () =>
				settle(() => reject(new NeoError("UNAVAILABLE", UNAVAILABLE_TEXT))),
			);
			stream.on("close", () =>
				settle(() => reject(new NeoError("UNAVAILABLE", UNAVAILABLE_TEXT))),
			);
			// The answer is the first line that is not a progress line. Progress lines (an operation that reports them) are at most
			// `HELPER_MAX_PROGRESS_BYTES` each and are forwarded at most once per interval; a longer one is not recognised as one and
			// fails as an unreadable answer. They do not count against the answer's size limit, but have a limit of their own.
			let pending: Buffer = Buffer.alloc(0);
			let progressBytes = 0;
			let lastForwarded: number | null = null;
			const tooLarge = () =>
				settle(() =>
					reject(
						new NeoError("UNAVAILABLE", "neo-helper's answer is too large"),
					),
				);
			const progressOf = (line: Buffer): unknown => {
				if (line.length > HELPER_MAX_PROGRESS_BYTES) return undefined;
				try {
					const json = JSON.parse(line.toString("utf8")) as Record<
						string,
						unknown
					>;
					if (json === null || typeof json !== "object") return undefined;
					if ("ok" in json || !("progress" in json)) return undefined;
					return json;
				} catch {
					return undefined;
				}
			};
			const forward = (json: Record<string, unknown>) => {
				if (!callOpts.onProgress || json.id !== id) return;
				const at = (opts.now ?? Date.now)();
				if (
					lastForwarded !== null &&
					// the helper already keeps its own interval; pipe jitter must not drop a line it sent in time, so the
					// reader keeps four fifths of it (a burst is still thinned)
					at - lastForwarded <
						(opts.progressMinIntervalMs ?? HELPER_PROGRESS_MIN_INTERVAL_MS) *
							0.8
				)
					return;
				const checked = progressSchema?.safeParse(json.progress);
				if (!checked?.success) return;
				lastForwarded = at;
				try {
					callOpts.onProgress(checked.data as HelperProgress<O>);
				} catch {
					// whoever listens never fails the call
				}
			};
			stream.on("data", (chunk: Buffer) => {
				if (settled) return;
				pending = Buffer.concat([pending, chunk]);
				for (;;) {
					const newline = pending.indexOf(0x0a);
					if (newline === -1) {
						if (pending.length > HELPER_MAX_RESPONSE_BYTES) tooLarge();
						return;
					}
					const line = pending.subarray(0, newline);
					pending = pending.subarray(newline + 1);
					const progress = progressOf(line);
					if (progress === undefined) {
						if (line.length > HELPER_MAX_RESPONSE_BYTES) tooLarge();
						else settle(() => resolve(line.toString("utf8")));
						return;
					}
					progressBytes += line.length + 1;
					if (progressBytes > HELPER_MAX_RESPONSE_BYTES) {
						tooLarge();
						return;
					}
					forward(progress as Record<string, unknown>);
				}
			});
			stream.write(request);
			const signal = callOpts.signal;
			if (signal?.aborted) stop();
			else signal?.addEventListener("abort", stop, { once: true });
		});

		let json: unknown;
		try {
			json = JSON.parse(line);
		} catch {
			throw new NeoError("UNAVAILABLE", "neo-helper gave an unreadable answer");
		}
		const response = HelperResponse.safeParse(json);
		if (
			!response.success ||
			(response.data.id !== id && response.data.id !== "-")
		)
			throw new NeoError("UNAVAILABLE", "neo-helper gave an unreadable answer");
		if (!response.data.ok)
			// root's side never says a key; a program it ran might, and this text goes to the server's log
			throw new NeoError(
				response.data.error.code,
				withoutRecoveryKey(response.data.error.message),
			);
		const result = schemas.result.safeParse(response.data.result);
		if (!result.success)
			throw new NeoError("UNAVAILABLE", "neo-helper gave an unreadable answer");
		return result.data as HelperResult<O>;
	}

	return {
		call,
		async available() {
			try {
				await call("helper.ping", {});
				return true;
			} catch {
				return false;
			}
		},
	};
}
