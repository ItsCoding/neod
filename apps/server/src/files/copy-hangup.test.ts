import { PassThrough, Readable, Writable } from "node:stream";
import { describe, expect, test } from "vitest";
import type { FilesExecutor } from "./executor.js";
import { FilesService } from "./service.js";

// Found on a real host: the helper of a copy answers and hangs up at once, so the connection (the call's `stdin`) is closed
// when the service lets go of it. Writing to it must not raise an 'error' event nobody listens to (it ended neo).

function executorThatHangsUp(): FilesExecutor {
	return {
		async start() {
			const stdin = new Writable({
				write: (_chunk, _encoding, done) => done(),
				// what the socket executor does when the helper has hung up: ending the connection fails
				final: (done) =>
					done(new Error("Cannot call end after a stream was destroyed")),
			});
			const body = new PassThrough();
			return {
				header: Promise.resolve({
					ok: true as const,
					result: {
						entries: 3,
						bytes: 10,
						skipped: { links: 0, special: 0, mounts: 0, unreadable: 0 },
					},
				}),
				body: Readable.from([]),
				stdin,
				abort: () => {
					stdin.destroy();
					body.destroy();
				},
				exited: Promise.resolve(0),
			};
		},
	};
}

describe("a copy whose helper hangs up as soon as it has answered", () => {
	test("is a success, and the closed connection raises no uncaught error", async () => {
		const uncaught: unknown[] = [];
		const onError = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onError);
		try {
			const service = new FilesService({
				user: "tester",
				maxUploadBytes: 1024,
				executor: executorThatHangsUp(),
			});
			const result = await service.copy("/a", "/b");
			expect(result).toMatchObject({ entries: 3, bytes: 10 });
			// give a late 'error' event the time it needs
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(uncaught).toEqual([]);
		} finally {
			process.off("uncaughtException", onError);
		}
	});
});
