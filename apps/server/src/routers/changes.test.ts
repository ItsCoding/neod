import { describe, expect, it } from "vitest";
import type { Context } from "../context.js";
import { BACKLOG_BYTES, changes } from "./changes.js";

// A fake context: a live session and a socket whose unsent bytes the test sets.
function fakeCtx(backlog?: () => number): Context {
	return {
		session: { id: "s1" },
		deps: { auth: { isActive: () => true } },
		services: {},
		backlog,
	} as unknown as Context;
}

const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

describe("changes", () => {
	it("yields what is read each time it is notified", async () => {
		const stop = new AbortController();
		let notify = () => {};
		const queue: number[] = [1];
		const it = changes(
			fakeCtx(),
			stop.signal,
			(n) => {
				notify = n;
				return () => {};
			},
			() => queue.splice(0),
		);
		expect((await it.next()).value).toBe(1);
		queue.push(2, 3);
		notify();
		expect((await it.next()).value).toBe(2);
		expect((await it.next()).value).toBe(3);
		stop.abort();
		await it.return(undefined);
	});

	it("does not drain while the socket has a backlog, so the viewer's own queue is what grows", async () => {
		const stop = new AbortController();
		let unsent = BACKLOG_BYTES + 1;
		let reads = 0;
		let notify = () => {};
		const it = changes(
			fakeCtx(() => unsent),
			stop.signal,
			(n) => {
				notify = n;
				return () => {};
			},
			() => {
				reads += 1;
				return [reads];
			},
		);
		const first = it.next();
		await tick();
		expect(reads).toBe(0);
		notify();
		await tick();
		expect(reads).toBe(0);
		unsent = 0;
		expect((await first).value).toBe(1);
		stop.abort();
		await it.return(undefined);
	});

	it("leaves at once when the client leaves while it waits for the socket", async () => {
		const stop = new AbortController();
		const it = changes(
			fakeCtx(() => BACKLOG_BYTES * 10),
			stop.signal,
			() => () => {},
			() => [1],
		);
		const next = it.next();
		await tick(20);
		stop.abort();
		await expect(next).resolves.toMatchObject({ done: true });
	});
});
