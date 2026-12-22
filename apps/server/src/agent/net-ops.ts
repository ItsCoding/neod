import { randomBytes } from "node:crypto";
import type { NetTestArgs, NetTestCount } from "@neo/shared";
import type { StreamIo, StreamStart } from "./session.js";

// The two byte streams of the network part of the hardware check. Box 1 measures the speed to a box through the agent session
// (the ssh connection), so what is measured is what that connection can carry, and the result says so. The bytes are random, are
// counted and thrown away: nothing is stored, nothing is read from a disk and no argument reaches a shell.

/** The longest a stream may run beyond its asked time before it is cut (a client that never stops sending). */
const GRACE_MS = 5000;
const CHUNK = 64 * 1024;

export interface NetOpsDeps {
	now?: () => number;
}

export function createNetOps(deps: NetOpsDeps = {}) {
	const now = deps.now ?? Date.now;

	return {
		/** Box 1 sends; this side counts the bytes until box 1 ends its side, and says what it counted. */
		async sink(
			args: NetTestArgs,
			ctx: { signal: AbortSignal },
		): Promise<StreamStart> {
			return {
				result: { ready: true },
				run: async (io: StreamIo) => {
					let bytes = 0;
					let first: number | null = null;
					let last = now();
					const stop = AbortSignal.any([
						ctx.signal,
						io.signal,
						AbortSignal.timeout(args.seconds * 1000 + GRACE_MS),
					]);
					const chunks = io.input[Symbol.asyncIterator]();
					while (!stop.aborted) {
						const next = await Promise.race([
							chunks.next(),
							new Promise<{ done: true; value: undefined }>((resolve) =>
								stop.addEventListener(
									"abort",
									() => resolve({ done: true, value: undefined }),
									{ once: true },
								),
							),
						]);
						if (next.done) break;
						first ??= now();
						bytes += (next.value as Uint8Array).length;
						last = now();
					}
					const count: NetTestCount = {
						bytes,
						ms: first === null ? 0 : Math.max(0, last - first),
					};
					io.output.write(`${JSON.stringify(count)}\n`);
				},
			};
		},

		/** This side sends random bytes for `seconds` seconds and ends; box 1 counts. */
		async source(
			args: NetTestArgs,
			ctx: { signal: AbortSignal },
		): Promise<StreamStart> {
			return {
				result: { ready: true },
				run: async (io: StreamIo) => {
					const chunk = randomBytes(CHUNK);
					const end = now() + args.seconds * 1000;
					while (now() < end && !ctx.signal.aborted && !io.signal.aborted) {
						if (!io.output.write(chunk))
							await new Promise<void>((resolve) => {
								const done = () => {
									io.output.off("drain", done);
									io.output.off("close", done);
									resolve();
								};
								io.output.once("drain", done);
								io.output.once("close", done);
							});
						if (io.output.destroyed) break;
					}
				},
			};
		},
	};
}
