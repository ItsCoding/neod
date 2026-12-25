import type { Socket } from "node:net";
import type { NewPasswordProblem } from "./new-password.js";
import type { OpenAnswer, OpenResult, OpenState } from "./opener.js";

// The page child's way to the opener: the already connected socket pair that the opener's process gave it at spawn (fd 3). One JSON line per
// request, answers matched by `id`. Node built-ins only.

const RESULTS: readonly OpenResult[] = [
	"opened",
	"wrong",
	"busy",
	"already-open",
	"rate-limited",
	"error",
];

export interface PairClient {
	forward(req: {
		op: "open";
		secret: string;
		source: string;
	}): Promise<{ result: OpenResult; retryAfterS?: number }>;
	/** set-password mode: the new password of the in-place encryption (the opener accepts one request per boot). */
	setPassword(req: { secret: string; source: string; code?: string }): Promise<{
		result: OpenResult;
		reason?: NewPasswordProblem;
		restart?: true;
		retryAfterS?: number;
	}>;
	status(): Promise<OpenState>;
	close(): void;
}

export function createPairClient(
	socket: Socket,
	timeoutMs = 180_000,
): PairClient {
	let nextId = 1;
	let buffer = "";
	let closed = false;
	const waiting = new Map<
		number,
		{
			resolve: (v: unknown) => void;
			reject: (e: Error) => void;
			timer: NodeJS.Timeout;
		}
	>();

	const failAll = () => {
		closed = true;
		for (const w of waiting.values()) {
			clearTimeout(w.timer);
			w.reject(new Error("the opener is gone"));
		}
		waiting.clear();
	};
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const nl = buffer.indexOf("\n");
			if (nl < 0) break;
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			let v: { id?: number } | null = null;
			try {
				v = JSON.parse(line);
			} catch {
				// not an answer: every waiting call ends by its timeout
				continue;
			}
			const id = typeof v?.id === "number" ? v.id : -1;
			const w = waiting.get(id);
			if (!w) continue;
			waiting.delete(id);
			clearTimeout(w.timer);
			w.resolve(v);
		}
	});
	socket.on("close", failAll);
	socket.on("error", failAll);

	const call = (request: object): Promise<unknown> =>
		new Promise((resolve, reject) => {
			if (closed) return reject(new Error("the opener is gone"));
			const id = nextId++;
			const timer = setTimeout(() => {
				waiting.delete(id);
				reject(new Error("the opener did not answer"));
			}, timeoutMs);
			waiting.set(id, { resolve, reject, timer });
			socket.write(`${JSON.stringify({ ...request, id })}\n`, (e) => {
				if (e) {
					waiting.delete(id);
					clearTimeout(timer);
					reject(new Error("the opener is gone"));
				}
			});
		});

	return {
		async forward(req) {
			const a = (await call(req)) as OpenAnswer;
			if (!RESULTS.includes(a.result)) throw new Error("bad answer");
			return {
				result: a.result,
				...(typeof a.retryAfterS === "number" && {
					retryAfterS: a.retryAfterS,
				}),
			};
		},
		async setPassword(req) {
			const a = (await call({ op: "set-password", ...req })) as OpenAnswer;
			if (!RESULTS.includes(a.result)) throw new Error("bad answer");
			return {
				result: a.result,
				...(typeof a.reason === "string" && { reason: a.reason }),
				...(a.restart === true && { restart: true as const }),
				...(typeof a.retryAfterS === "number" && {
					retryAfterS: a.retryAfterS,
				}),
			};
		},
		async status() {
			const a = (await call({ op: "status" })) as { state?: OpenState };
			if (a.state !== "locked" && a.state !== "opening" && a.state !== "opened")
				throw new Error("bad answer");
			return a.state;
		},
		close: () => {
			failAll();
			socket.destroy();
		},
	};
}
