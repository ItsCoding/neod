import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex, sha256Plain } from "./sha256";
import { resumeDropUpload, UploadError, uploadToDrop } from "./upload-client";

const hex = (data: string) => createHash("sha256").update(data).digest("hex");

describe("sha256", () => {
	it("matches the known vectors, with the plain implementation too", async () => {
		const vectors = [
			"",
			"abc",
			"a".repeat(55),
			"a".repeat(56),
			"a".repeat(64),
			"x".repeat(1000),
		];
		for (const text of vectors) {
			const bytes = new TextEncoder().encode(text);
			expect(sha256Plain(bytes)).toBe(hex(text));
			expect(await sha256Hex(bytes.buffer as ArrayBuffer)).toBe(hex(text));
		}
		expect(sha256Plain(new Uint8Array())).toBe(
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		);
	});
});

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
const ITEM = { id: "i1", kind: "file", name: "a.bin" };

/** A scripted server: `chunks` answers each PUT in turn, the rest answers as it should. */
function server(chunks: (() => Response | Promise<Response>)[]) {
	const calls: {
		url: string;
		method: string;
		headers: Record<string, string>;
	}[] = [];
	const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
		const u = String(url);
		const method = init?.method ?? "GET";
		calls.push({
			url: u,
			method,
			headers: init?.headers as Record<string, string>,
		});
		if (u.endsWith("/begin")) return json({ id: "u1", chunkBytes: 50_000_000 });
		if (method === "PUT") {
			const next = chunks.shift();
			if (!next) throw new Error("unexpected chunk");
			return next();
		}
		if (u.endsWith("/commit")) return json(ITEM);
		return json({});
	});
	return { calls, fetchFn: fetchFn as unknown as typeof fetch };
}

const base = (fetchFn: typeof fetch) => ({
	fetch: fetchFn,
	csrf: () => "csrf",
	sleep: async () => {},
	chunkBytes: 4,
});
const source = (size: number) => ({
	kind: "file" as const,
	name: "a.bin",
	blob: new Blob([new Uint8Array(size).fill(7)]),
});

describe("uploadToDrop", () => {
	it("sends the chunks with their offset, checksum and the csrf header, then commits", async () => {
		const { calls, fetchFn } = server([
			() => json({ received: 4 }),
			() => json({ received: 8 }),
			() => json({ received: 10 }),
		]);
		const progress: number[] = [];
		const item = await uploadToDrop(source(10), {
			...base(fetchFn),
			onProgress: (sent) => progress.push(sent),
		});
		expect(item).toMatchObject({ id: "i1" });
		const puts = calls.filter((c) => c.method === "PUT");
		expect(puts.map((c) => c.url)).toEqual([
			"/api/drop/upload/u1?offset=0",
			"/api/drop/upload/u1?offset=4",
			"/api/drop/upload/u1?offset=8",
		]);
		expect(puts[0]?.headers["x-neo-sha256"]).toBe(
			createHash("sha256").update(new Uint8Array(4).fill(7)).digest("hex"),
		);
		expect(puts[0]?.headers["x-neo-csrf"]).toBe("csrf");
		expect(progress).toEqual([0, 4, 8, 10]);
		expect(calls.at(-1)?.url).toBe("/api/drop/upload/u1/commit");
	});

	it("commits into a room when it is given one (and asks for its status without it)", async () => {
		const { calls, fetchFn } = server([() => json({ received: 4 })]);
		await uploadToDrop(source(4), { ...base(fetchFn), roomId: "R-1_x" });
		expect(calls.find((c) => c.url.includes("/commit"))?.url).toBe(
			"/api/drop/upload/u1/commit?room=R-1_x",
		);
		// no room, no query
		const plain = server([() => json({ received: 4 })]);
		await uploadToDrop(source(4), base(plain.fetchFn));
		expect(plain.calls.find((c) => c.url.includes("/commit"))?.url).toBe(
			"/api/drop/upload/u1/commit",
		);
	});

	it("resumes from the offset the server reports after a 409", async () => {
		const { calls, fetchFn } = server([
			() => json({ received: 4 }),
			// the server already has 8 bytes (an earlier try of this chunk arrived after all)
			() => json({ error: "offset", reason: "offset", received: 8 }, 409),
			() => json({ received: 10 }),
		]);
		await uploadToDrop(source(10), base(fetchFn));
		expect(calls.filter((c) => c.method === "PUT").map((c) => c.url)).toEqual([
			"/api/drop/upload/u1?offset=0",
			"/api/drop/upload/u1?offset=4",
			"/api/drop/upload/u1?offset=8",
		]);
	});

	it("sends a chunk again after a network error, a 5xx and a checksum failure", async () => {
		const { calls, fetchFn } = server([
			() => {
				throw new TypeError("network");
			},
			() => json({ error: "down" }, 503),
			() => json({ error: "checksum", reason: "checksum" }, 422),
			() => json({ received: 4 }),
		]);
		await uploadToDrop(source(4), base(fetchFn));
		expect(calls.filter((c) => c.method === "PUT")).toHaveLength(4);
	});

	it("gives up with the server's reason on a refusal, and tells the server to forget the upload", async () => {
		const { calls, fetchFn } = server([
			() => json({ error: "Drop is full", reason: "quota" }, 413),
		]);
		const error = await uploadToDrop(source(4), base(fetchFn)).catch((e) => e);
		expect(error).toBeInstanceOf(UploadError);
		expect(error).toMatchObject({ status: 413, reason: "quota" });
		expect(
			calls.some(
				(c) => c.method === "DELETE" && c.url === "/api/drop/upload/u1",
			),
		).toBe(true);
	});

	it("sends a folder as one stream of its files, with their paths declared at the start", async () => {
		const begin = vi.fn();
		const fetchFn = vi.fn(
			async (url: RequestInfo | URL, init?: RequestInit) => {
				const u = String(url);
				if (u.endsWith("/begin")) {
					begin(JSON.parse(String(init?.body)));
					return json({ id: "u1", chunkBytes: 50_000_000 });
				}
				if (init?.method === "PUT") return json({ received: 5 });
				return json(ITEM);
			},
		) as unknown as typeof fetch;
		await uploadToDrop(
			{
				kind: "folder",
				name: "pics",
				files: [
					{ path: "a.txt", file: new Blob(["abc"]) },
					{ path: "sub/b.txt", file: new Blob(["de"]) },
				],
			},
			{ ...base(fetchFn), chunkBytes: 100 },
		);
		expect(begin).toHaveBeenCalledWith({
			name: "pics",
			size: 5,
			kind: "folder",
			relPaths: [
				{ path: "a.txt", size: 3 },
				{ path: "sub/b.txt", size: 2 },
			],
		});
	});

	describe("committing onto a NAS (the server answers 202 and copies in the background)", () => {
		/** A server whose commit is a 202 and whose status answers from `statuses`, one per ask. */
		function nasServer(statuses: (() => Response | Promise<Response>)[]) {
			const calls: { url: string; method: string }[] = [];
			const sleeps: number[] = [];
			const fetchFn = vi.fn(
				async (url: RequestInfo | URL, init?: RequestInit) => {
					const u = String(url);
					const method = init?.method ?? "GET";
					calls.push({ url: u, method });
					if (u.endsWith("/begin"))
						return json({ id: "u1", chunkBytes: 50_000_000 });
					if (method === "PUT") return json({ received: 4 });
					if (u.endsWith("/commit")) return json({ state: "committing" }, 202);
					if (u.endsWith("/status")) {
						const next = statuses.shift();
						if (!next) throw new Error("unexpected status ask");
						return next();
					}
					return json({});
				},
			);
			return { calls, sleeps, fetchFn: fetchFn as unknown as typeof fetch };
		}
		const opts = (fetchFn: typeof fetch, sleeps: number[]) => ({
			...base(fetchFn),
			sleep: async (ms: number) => {
				sleeps.push(ms);
			},
		});
		/** Every sleep moves `clock` on, so the time limits can be reached without waiting. */
		const timed = (fetchFn: typeof fetch, clock: { now: number }) => ({
			...base(fetchFn),
			now: () => clock.now,
			sleep: async (ms: number) => {
				clock.now += ms;
			},
		});

		it("asks the status until the item is there", async () => {
			const { calls, sleeps, fetchFn } = nasServer([
				() => json({ state: "committing" }),
				() => json({ state: "committing" }),
				() => json({ state: "done", item: ITEM }),
			]);
			const item = await uploadToDrop(source(4), opts(fetchFn, sleeps));
			expect(item).toMatchObject({ id: "i1" });
			expect(calls.filter((c) => c.url.endsWith("/status"))).toHaveLength(3);
			// one commit only: the page does not start a second copy
			expect(calls.filter((c) => c.url.endsWith("/commit"))).toHaveLength(1);
			expect(sleeps.filter((ms) => ms === 2000)).toHaveLength(3);
		});

		it("throws the server's reason when the copy failed, and keeps the upload for a Retry", async () => {
			const { calls, sleeps, fetchFn } = nasServer([
				() =>
					json({ state: "failed", error: "The NAS share is not answering" }),
			]);
			const error = await uploadToDrop(source(4), opts(fetchFn, sleeps)).catch(
				(e) => e,
			);
			expect(error).toBeInstanceOf(UploadError);
			expect(error).toMatchObject({
				message: "The NAS share is not answering",
				reason: "commit",
				uploadId: "u1",
			});
			expect(calls.some((c) => c.method === "DELETE")).toBe(false);
		});

		it("waits through a status that fails for a moment, and offers Retry when the server stays away", async () => {
			const ok = nasServer([
				() => json({ error: "busy" }, 503),
				() => json({ state: "done", item: ITEM }),
			]);
			expect(
				await uploadToDrop(source(4), opts(ok.fetchFn, ok.sleeps)),
			).toMatchObject({ id: "i1" });
			// a restart that takes a minute is waited through
			const clock = { now: 0 };
			const restart = nasServer([
				...Array.from({ length: 30 }, () => () => {
					throw new TypeError("connection refused");
				}),
				() => json({ state: "done", item: ITEM }),
			]);
			expect(
				await uploadToDrop(source(4), timed(restart.fetchFn, clock)),
			).toMatchObject({ id: "i1" });
			// a server that stays away for longer: the page stops asking, the upload stays for a Retry
			const dead = nasServer(
				Array.from({ length: 1000 }, () => () => json({}, 503)),
			);
			const error = await uploadToDrop(
				source(4),
				timed(dead.fetchFn, { now: 0 }),
			).catch((e) => e);
			expect(error).toMatchObject({
				message: "The server stopped answering",
				uploadId: "u1",
			});
			expect(dead.calls.some((c) => c.method === "DELETE")).toBe(false);
		});

		describe("a status request that is accepted and never answered", () => {
			/** A server whose status calls come from `answers`; a call that gets `"hang"` waits until its signal aborts. */
			function hanging(answers: ("hang" | (() => Response))[]) {
				const signals: AbortSignal[] = [];
				const fetchFn = vi.fn(
					async (url: RequestInfo | URL, init?: RequestInit) => {
						const u = String(url);
						const method = init?.method ?? "GET";
						if (u.endsWith("/begin"))
							return json({ id: "u1", chunkBytes: 50_000_000 });
						if (method === "PUT") return json({ received: 4 });
						if (u.endsWith("/commit"))
							return json({ state: "committing" }, 202);
						if (u.endsWith("/status")) {
							const answer = answers.shift() ?? "hang";
							if (answer !== "hang") return answer();
							const signal = init?.signal as AbortSignal;
							signals.push(signal);
							return new Promise<Response>((_, reject) => {
								signal.addEventListener("abort", () => reject(signal.reason), {
									once: true,
								});
							});
						}
						return json({});
					},
				);
				return { signals, fetchFn: fetchFn as unknown as typeof fetch };
			}

			it("is given up after the limit and the next poll goes on (it counts as no answer, not as an error)", async () => {
				const clock = { now: 0 };
				const { signals, fetchFn } = hanging([
					"hang",
					() => json({ state: "done", item: ITEM }),
				]);
				const item = await uploadToDrop(source(4), {
					...timed(fetchFn, clock),
					statusTimeoutMs: 10,
				});
				expect(item).toMatchObject({ id: "i1" });
				expect(signals).toHaveLength(1);
				expect(signals[0]?.aborted).toBe(true);
			});

			it("a server that never answers ends in the 3 minute error, with the upload kept for a Retry", async () => {
				const clock = { now: 0 };
				const { fetchFn } = hanging([]);
				const error = await uploadToDrop(source(4), {
					...timed(fetchFn, clock),
					statusTimeoutMs: 1,
				}).catch((e) => e);
				expect(error).toBeInstanceOf(UploadError);
				expect(error).toMatchObject({
					message: "The server stopped answering",
					uploadId: "u1",
				});
				// 3 minutes of 2 s polls
				expect(clock.now).toBeGreaterThanOrEqual(180_000);
			});

			it("the limit is 30 s, and the timer is cleared once the answer is in", async () => {
				const set = vi.spyOn(globalThis, "setTimeout");
				const cleared = vi.spyOn(globalThis, "clearTimeout");
				try {
					const { fetchFn } = hanging([
						() => json({ state: "done", item: ITEM }),
					]);
					await uploadToDrop(source(4), base(fetchFn));
					const index = set.mock.calls.findIndex(([, ms]) => ms === 30_000);
					expect(index).toBeGreaterThanOrEqual(0);
					const timer = set.mock.results[index]?.value;
					expect(cleared.mock.calls.some(([t]) => t === timer)).toBe(true);
				} finally {
					set.mockRestore();
					cleared.mockRestore();
				}
			});

			it("cancelling the upload cancels the request and is not taken for a timeout", async () => {
				const controller = new AbortController();
				const { signals, fetchFn } = hanging([]);
				const pending = uploadToDrop(source(4), {
					...base(fetchFn),
					signal: controller.signal,
					statusTimeoutMs: 60_000,
				});
				while (signals.length === 0) await new Promise((r) => setTimeout(r, 1));
				controller.abort();
				await expect(pending).rejects.toMatchObject({ name: "AbortError" });
			});
		});

		it("commits again when the server says open after a commit (neod restarted during the copy)", async () => {
			const { calls, fetchFn } = nasServer([
				() => json({ state: "committing" }),
				// the restart: the job is gone, every byte is still there
				() => json({ state: "open", received: 4 }),
				() => json({ state: "committing" }),
				() => json({ state: "done", item: ITEM }),
			]);
			const item = await uploadToDrop(source(4), timed(fetchFn, { now: 0 }));
			expect(item).toMatchObject({ id: "i1" });
			expect(calls.filter((c) => c.url.endsWith("/commit"))).toHaveLength(2);
		});

		it("commits again at most 3 times, then stops with an error that offers Retry", async () => {
			const { calls, fetchFn } = nasServer(
				Array.from(
					{ length: 20 },
					() => () => json({ state: "open", received: 4 }),
				),
			);
			const error = await uploadToDrop(
				source(4),
				timed(fetchFn, { now: 0 }),
			).catch((e) => e);
			expect(error).toBeInstanceOf(UploadError);
			expect(error).toMatchObject({ reason: "commit", uploadId: "u1" });
			// the first commit and 3 more
			expect(calls.filter((c) => c.url.endsWith("/commit"))).toHaveLength(4);
			expect(calls.some((c) => c.method === "DELETE")).toBe(false);
		});

		it("does not ask for ever: a copy that never ends stops after the time limit, with Retry", async () => {
			const { calls, fetchFn } = nasServer(
				Array.from(
					{ length: 10_000 },
					() => () => json({ state: "committing" }),
				),
			);
			const clock = { now: 0 };
			const error = await uploadToDrop(source(4), timed(fetchFn, clock)).catch(
				(e) => e,
			);
			expect(error).toMatchObject({ reason: "commit", uploadId: "u1" });
			expect(error.message).toMatch(/taking very long/);
			const asks = calls.filter((c) => c.url.endsWith("/status")).length;
			// every 2 s for 3 hours, not more
			expect(asks).toBeLessThanOrEqual((3 * 3600) / 2 + 1);
			expect(clock.now).toBeGreaterThanOrEqual(3 * 3600 * 1000);
		});

		it("stops when the server has lost the upload", async () => {
			const lost = nasServer([() => json({ error: "No such upload" }, 404)]);
			await expect(
				uploadToDrop(source(4), opts(lost.fetchFn, lost.sleeps)),
			).rejects.toMatchObject({ status: 404 });
		});
	});

	describe("Retry (resumeDropUpload)", () => {
		/** A server that holds `received` bytes of upload u1 and answers status with `state`. */
		function held(state: Record<string, unknown>) {
			const calls: { url: string; method: string }[] = [];
			const fetchFn = vi.fn(
				async (url: RequestInfo | URL, init?: RequestInit) => {
					const u = String(url);
					const method = init?.method ?? "GET";
					calls.push({ url: u, method });
					if (u.endsWith("/status")) return json(state);
					if (method === "PUT") {
						const at = Number(
							new URL(u, "http://x").searchParams.get("offset"),
						);
						return json({ received: Math.min(10, at + 4) });
					}
					if (u.endsWith("/commit")) return json(ITEM);
					return json({});
				},
			);
			return { calls, fetchFn: fetchFn as unknown as typeof fetch };
		}

		it("sends only what the server does not have, then commits", async () => {
			const { calls, fetchFn } = held({ state: "open", received: 8 });
			const item = await resumeDropUpload("u1", source(10), base(fetchFn));
			expect(item).toMatchObject({ id: "i1" });
			expect(calls.filter((c) => c.method === "PUT").map((c) => c.url)).toEqual(
				["/api/drop/upload/u1?offset=8"],
			);
			expect(calls.at(-1)?.url).toBe("/api/drop/upload/u1/commit");
		});

		it("a failed copy that has every byte is committed again, nothing is sent", async () => {
			const { calls, fetchFn } = held({ state: "failed", error: "NAS gone" });
			expect(
				await resumeDropUpload("u1", source(10), base(fetchFn)),
			).toMatchObject({ id: "i1" });
			expect(calls.some((c) => c.method === "PUT")).toBe(false);
		});

		it("an upload that was finished meanwhile gives its item at once", async () => {
			const { calls, fetchFn } = held({ state: "done", item: ITEM });
			expect(
				await resumeDropUpload("u1", source(10), base(fetchFn)),
			).toMatchObject({ id: "i1" });
			expect(calls.some((c) => c.url.endsWith("/commit"))).toBe(false);
		});

		it("an upload whose connection kept failing offers Retry, and is not forgotten", async () => {
			const { calls, fetchFn } = server(
				Array.from({ length: 10 }, () => () => {
					throw new TypeError("network");
				}),
			);
			const error = await uploadToDrop(source(4), {
				...base(fetchFn),
				retries: 2,
			}).catch((e) => e);
			expect(error).toMatchObject({
				message: "The upload stopped: the connection kept failing",
				uploadId: "u1",
			});
			expect(calls.some((c) => c.method === "DELETE")).toBe(false);
		});

		it("a commit refused for a moment (a chunk or the clean-up holds the upload) is sent again", async () => {
			let commits = 0;
			const fetchFn = vi.fn(async (url: RequestInfo | URL) => {
				const u = String(url);
				if (u.endsWith("/status")) return json({ state: "open", received: 10 });
				if (u.endsWith("/commit")) {
					commits++;
					return commits === 1
						? json({ error: "busy", reason: "offset", received: 10 }, 409)
						: json(ITEM);
				}
				return json({});
			}) as unknown as typeof fetch;
			expect(
				await resumeDropUpload("u1", source(10), base(fetchFn)),
			).toMatchObject({ id: "i1" });
			expect(commits).toBe(2);
		});
	});
});
