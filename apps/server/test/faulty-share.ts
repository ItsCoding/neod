import type { FileHandle } from "node:fs/promises";
import { vi } from "vitest";

// A share with faults, for the Notes backup. Every file call goes through `share.fault`, which may hold it back for good,
// let it come back late or fail it; a call it says nothing about runs for real. In a test file:
//
//   vi.mock("node:fs/promises", async (original) =>
//       (await import("../../test/faulty-share.js")).faulty(await original()));
//
// The deadlines are fake timers (`toFake: ["setTimeout", "clearTimeout"]`); `drive` lets one pass only when no real file
// call is on its way, so a slow machine never cuts a real call off.

export interface ShareCall {
	/** `lstat`, `open`, `rename`, ... and `handle.sync`, `handle.close`, ... */
	op: string;
	path: string;
	/** For `rename`: where to. */
	to?: string;
	/** Does the call for real. */
	run: () => Promise<unknown>;
}

export const share = {
	fault: null as null | ((call: ShareCall) => Promise<unknown> | undefined),
	/** Real file calls that are on their way. */
	busy: 0,
	/** Handles opened through here, closed by `closeAll`. */
	handles: [] as { close: () => Promise<void> }[],
};

export function resetShare() {
	share.fault = null;
}

export async function closeAll() {
	for (const h of share.handles.splice(0)) await h.close().catch(() => {});
}

export const failure = (code: string) =>
	Object.assign(new Error(`${code}: the share failed`), { code });

/** A call that never answers. */
export const never = () => new Promise<never>(() => {});

/** A call that answers only when `release` is called (and then does what it was asked to). */
export function held(call: ShareCall): {
	promise: Promise<unknown>;
	release: () => Promise<void>;
} {
	let resolve!: (value: unknown) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return {
		promise,
		release: () =>
			call.run().then(
				(value) => resolve(value),
				(error) => reject(error),
			),
	};
}

function through(
	op: string,
	path: string,
	real: () => Promise<unknown>,
	to?: string,
): Promise<unknown> {
	const run = () => {
		share.busy++;
		return real().finally(() => {
			share.busy--;
		});
	};
	return (
		share.fault?.({ op, path, run, ...(to === undefined ? {} : { to }) }) ??
		run()
	);
}

type Fn = (...args: unknown[]) => Promise<unknown>;

export function faulty<T extends object>(module: T): T {
	const real = module as unknown as Record<string, Fn>;
	const wrapped = Object.fromEntries(
		["lstat", "mkdir", "readdir", "readFile", "rmdir", "statfs", "unlink"].map(
			(op) => [
				op,
				(path: string, ...rest: unknown[]) =>
					through(op, path, () => (real[op] as Fn)(path, ...rest)),
			],
		),
	);
	return {
		...module,
		...wrapped,
		rename: (from: string, to: string) =>
			through("rename", from, () => (real.rename as Fn)(from, to), to),
		open: (path: string, ...rest: unknown[]) =>
			through("open", path, async () => {
				const handle = (await (real.open as Fn)(path, ...rest)) as FileHandle;
				const methods = handle as unknown as Record<string, Fn>;
				share.handles.push({ close: handle.close.bind(handle) });
				for (const name of [
					"close",
					"read",
					"readFile",
					"stat",
					"sync",
					"write",
					"writeFile",
				]) {
					const method = (methods[name] as Fn).bind(handle);
					methods[name] = (...args: unknown[]) =>
						through(`handle.${name}`, path, () => method(...args));
				}
				return handle;
			}),
	};
}

/** Runs `work` to its end; whenever nothing real is on its way any more, the deadline of what hangs passes. */
export async function drive<T>(work: Promise<T>, deadlineMs: number) {
	let done = false;
	const end = () => {
		done = true;
	};
	work.then(end, end);
	let idle = 0;
	// ends a test that could never finish (Date is not faked)
	const giveUp = Date.now() + 20_000;
	while (!done) {
		await new Promise((resolve) => setImmediate(resolve));
		idle = share.busy === 0 ? idle + 1 : 0;
		if (!done && idle > 3) {
			if (Date.now() > giveUp) throw new Error("the work did not end");
			idle = 0;
			await vi.advanceTimersByTimeAsync(deadlineMs + 1);
		}
	}
	return work;
}
