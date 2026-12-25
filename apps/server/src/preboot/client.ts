import { connect } from "node:net";
import type { OpenerClient } from "./console.js";
import type {
	OpenAnswer,
	OpenerMode,
	OpenResult,
	OpenState,
} from "./opener.js";
import { PB_OPEN_SOCKET } from "./paths.js";

// The client of the opener's socket for the console prompt and the ssh menu: one connection and one JSON line per call.

const TIMEOUT_MS = 180_000;

function exchange(path: string, request: object): Promise<unknown> {
	return new Promise((resolve) => {
		const socket = connect(path);
		let got = "";
		const end = (value: unknown) => {
			socket.destroy();
			resolve(value);
		};
		socket.setEncoding("utf8");
		socket.setTimeout(TIMEOUT_MS, () => end(null));
		socket.on("error", () => end(null));
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (d: string) => {
			got += d;
			const nl = got.indexOf("\n");
			if (nl < 0) return;
			try {
				end(JSON.parse(got.slice(0, nl)));
			} catch {
				end(null);
			}
		});
		socket.on("close", () => end(null));
	});
}

const RESULTS: readonly OpenResult[] = [
	"opened",
	"wrong",
	"busy",
	"already-open",
	"rate-limited",
	"error",
];

export function connectOpener(path: string = PB_OPEN_SOCKET): OpenerClient {
	return {
		async open(secret, source) {
			const a = (await exchange(path, {
				op: "open",
				secret,
				source,
			})) as OpenAnswer | null;
			if (!a || !RESULTS.includes(a.result)) return { result: "error" };
			return {
				result: a.result,
				...(typeof a.retryAfterS === "number" && {
					retryAfterS: a.retryAfterS,
				}),
			};
		},
		async setPassword(secret, source, code) {
			const a = (await exchange(path, {
				op: "set-password",
				secret,
				source,
				...(code !== undefined && { code }),
			})) as OpenAnswer | null;
			if (!a || !RESULTS.includes(a.result)) return { result: "error" };
			return {
				result: a.result,
				...(typeof a.reason === "string" && { reason: a.reason }),
				...(a.restart === true && { restart: true as const }),
				...(typeof a.retryAfterS === "number" && {
					retryAfterS: a.retryAfterS,
				}),
			};
		},
		async mode() {
			const a = (await exchange(path, { op: "status" })) as {
				mode?: OpenerMode;
			} | null;
			return a?.mode === "set-password" ? "set-password" : "unlock";
		},
		async status() {
			const a = (await exchange(path, { op: "status" })) as {
				state?: OpenState;
			} | null;
			return a?.state === "opened" || a?.state === "opening"
				? a.state
				: "locked";
		},
	};
}
