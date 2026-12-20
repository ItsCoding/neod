import { NeoError } from "@neo/shared";
import type { Context } from "../context.js";
import { sessionActive } from "../trpc.js";

/**
 * Bytes a socket may have waiting to be sent before `changes` stops draining. tRPC sends every yielded value at once and never
 * waits for the socket, so without this a slow phone would pile output up in the ws buffer and the viewer's own bounded queue
 * (the service's `maxQueued`) would never fill. Two messages' worth: past it the queue grows, and past its limit the viewer gets
 * one fresh snapshot instead of everything it missed.
 */
export const BACKLOG_BYTES = 1024 * 1024;
const BACKLOG_POLL_MS = 50;

/** Waits until the socket has sent most of what it was given (no wait for a context without a socket); false when `signal` fired. */
async function relieved(
	ctx: Context,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	while ((ctx.backlog?.() ?? 0) > BACKLOG_BYTES) {
		if (signal?.aborted) return false;
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, BACKLOG_POLL_MS);
			signal?.addEventListener("abort", done);
		});
	}
	return !signal?.aborted;
}

/** Yields `read()` now and again every time `signal` fires, until the client leaves; the session is re-checked on each. */
export async function* changes<T>(
	ctx: Context,
	signal: AbortSignal | undefined,
	subscribe: (notify: () => void) => () => void,
	read: () => T[],
): AsyncGenerator<T> {
	let dirty = true;
	let wake = () => {};
	const unsubscribe = subscribe(() => {
		dirty = true;
		wake();
	});
	signal?.addEventListener("abort", () => wake());
	try {
		while (!signal?.aborted) {
			if (dirty) {
				if (!(await relieved(ctx, signal))) break;
				dirty = false;
				// The context was built when the socket opened: a revoked or expired session must not keep receiving.
				if (!ctx.session || !sessionActive(ctx, ctx.session)) {
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				}
				for (const message of read()) {
					if (!(await relieved(ctx, signal))) return;
					yield message;
				}
				continue;
			}
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}
	} finally {
		unsubscribe();
	}
}
