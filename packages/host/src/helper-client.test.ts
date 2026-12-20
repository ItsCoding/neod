import { Duplex } from "node:stream";
import { describe, expect, test } from "vitest";
import { createRealHelper } from "./helper-client.js";

/** A transport whose "helper" is a function from the request line to the bytes it answers with. */
function transport(
	answer: (request: { id: string; op: string; args: unknown }) => string | null,
) {
	const seen: string[] = [];
	const connect = () =>
		new Duplex({
			read() {},
			write(chunk: Buffer, _enc, done) {
				seen.push(chunk.toString());
				const request = JSON.parse(chunk.toString());
				const reply = answer(request);
				if (reply !== null) this.push(reply);
				done();
			},
		});
	return { connect, seen };
}

const ok = (id: string, result: unknown) =>
	`${JSON.stringify({ v: 1, id, ok: true, result })}\n`;

describe("createRealHelper", () => {
	test("sends one v1 request line and returns the parsed result", async () => {
		const t = transport((r) => ok(r.id, { version: "1.0" }));
		const helper = createRealHelper({ connect: t.connect });
		expect(await helper.call("helper.ping", {})).toEqual({ version: "1.0" });
		expect(t.seen).toHaveLength(1);
		const sent = JSON.parse(t.seen[0] ?? "");
		expect(sent).toMatchObject({ v: 1, op: "helper.ping", args: {} });
		expect(sent.id).toMatch(/^[a-f0-9]{24}$/);
		expect(t.seen[0]?.endsWith("\n")).toBe(true);
	});

	test("an error answer becomes a NeoError with the helper's code", async () => {
		const t = transport(
			(r) =>
				`${JSON.stringify({ v: 1, id: r.id, ok: false, error: { code: "NOT_FOUND", message: "Nothing there to read" } })}\n`,
		);
		await expect(
			createRealHelper({ connect: t.connect }).call("qemu.log.tail", {
				domain: "x",
				lines: 1,
			}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Nothing there to read",
		});
	});

	test("hostile arguments never reach the socket", async () => {
		const t = transport((r) => ok(r.id, {}));
		const helper = createRealHelper({ connect: t.connect });
		await expect(
			helper.call("qemu.log.tail", { domain: "../etc", lines: 5 }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			helper.call("qemu-img.info", { pool: "neo-vms", volume: "a/b" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(t.seen).toEqual([]);
	});

	test.each([
		["bytes that are not JSON", () => "garbage\n"],
		[
			"an answer for another request",
			() => ok("someone-else", { version: "1" }),
		],
		[
			"a result that does not fit the operation",
			(id: string) => ok(id, { version: 5 }),
		],
		["an answer that is not a helper response", () => '{"hello":1}\n'],
	])("%s is UNAVAILABLE", async (_name, make) => {
		const t = transport((r) => make(r.id));
		await expect(
			createRealHelper({ connect: t.connect }).call("helper.ping", {}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("an answer over the size limit is dropped, not collected", async () => {
		const t = transport(() => "x".repeat(17 * 1024 * 1024));
		await expect(
			createRealHelper({ connect: t.connect }).call("helper.ping", {}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("too large"),
		});
	});

	test("no answer is UNAVAILABLE after the timeout; a closed connection at once", async () => {
		const silent = transport(() => null);
		await expect(
			createRealHelper({ connect: silent.connect, timeoutMs: 50 }).call(
				"helper.ping",
				{},
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			createRealHelper({
				connect: () => {
					const d = new Duplex({
						read() {},
						write(_c, _e, done) {
							done();
						},
					});
					queueMicrotask(() => d.destroy());
					return d;
				},
			}).call("helper.ping", {}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	describe("a call that can be stopped (disk.scan)", () => {
		const SCAN = { root: "/srv", maxMs: 60_000, allowedNas: [] };
		const RESULT = {
			root: "/srv",
			fsType: "ext4",
			device: "d",
			total: { disk: 1, size: 1 },
			files: 0,
			dirs: 1,
			unreadable: 0,
			complete: false,
			tree: { name: "/srv", disk: 1, size: 1, dir: true },
		};

		/** A helper that answers a scan only after it hears `stop` (or never, when `answers` is false). */
		function stoppable(answers = true) {
			const lines: string[] = [];
			let id = "";
			let stream!: Duplex;
			const connect = () => {
				stream = new Duplex({
					read() {},
					write(chunk: Buffer, _enc, done) {
						const text = chunk.toString();
						lines.push(text);
						if (text.startsWith("{")) id = JSON.parse(text).id;
						else if (text === "stop\n" && answers) this.push(ok(id, RESULT));
						done();
					},
				});
				return stream;
			};
			return { connect, lines };
		}

		test("an abort writes one `stop` line and the answer that follows is the result", async () => {
			const t = stoppable();
			const controller = new AbortController();
			const call = createRealHelper({ connect: t.connect }).call(
				"disk.scan",
				SCAN,
				{
					signal: controller.signal,
				},
			);
			await new Promise((r) => setTimeout(r, 20));
			expect(t.lines).toHaveLength(1);
			controller.abort();
			controller.abort();
			expect(await call).toMatchObject({ complete: false, root: "/srv" });
			expect(t.lines.slice(1)).toEqual(["stop\n"]);
		});

		test("a signal that is already aborted sends the request and then `stop`", async () => {
			const t = stoppable();
			const controller = new AbortController();
			controller.abort();
			expect(
				await createRealHelper({ connect: t.connect }).call("disk.scan", SCAN, {
					signal: controller.signal,
				}),
			).toMatchObject({ complete: false });
			expect(t.lines).toHaveLength(2);
			expect(t.lines[0]?.startsWith("{")).toBe(true);
			expect(t.lines[1]).toBe("stop\n");
		});

		test("a helper that does not answer a stop is UNAVAILABLE after the stop grace time", async () => {
			const t = stoppable(false);
			const controller = new AbortController();
			const started = Date.now();
			const call = createRealHelper({
				connect: t.connect,
				timeoutMs: 60_000,
				stopGraceMs: 100,
			}).call("disk.scan", SCAN, { signal: controller.signal });
			setTimeout(() => controller.abort(), 20);
			await expect(call).rejects.toMatchObject({ code: "UNAVAILABLE" });
			expect(Date.now() - started).toBeLessThan(3000);
		});

		describe("progress lines before the answer", () => {
			const progress = (id: string, bytes: number) =>
				`${JSON.stringify({ v: 1, id, progress: { bytes, entries: 1, folder: "/srv/a" } })}\n`;

			/** A helper that answers a scan with the given text (a function of the request id) in one write. */
			const answering = (text: (id: string) => string) =>
				transport((r) => text(r.id)).connect;

			test("each one reaches onProgress and the answer after them is the result", async () => {
				const seen: number[] = [];
				const result = await createRealHelper({
					connect: answering(
						(id) => progress(id, 1) + progress(id, 2) + ok(id, RESULT),
					),
					progressMinIntervalMs: 0,
				}).call("disk.scan", SCAN, { onProgress: (p) => seen.push(p.bytes) });
				expect(result).toMatchObject({ root: "/srv" });
				expect(seen).toEqual([1, 2]);
			});

			test("lines that come faster than the interval are dropped (a fake clock)", async () => {
				const seen: number[] = [];
				await createRealHelper({
					connect: answering(
						(id) =>
							progress(id, 1) +
							progress(id, 2) +
							progress(id, 3) +
							ok(id, RESULT),
					),
					now: () => 9_000,
				}).call("disk.scan", SCAN, { onProgress: (p) => seen.push(p.bytes) });
				expect(seen).toEqual([1]);
			});

			test("two lines the helper sent 250 ms apart are both forwarded even when the pipe delivers them 210 ms apart (review round 1, m-1)", async () => {
				const seen: number[] = [];
				let t = 0;
				await createRealHelper({
					connect: answering(
						(id) => progress(id, 1) + progress(id, 2) + ok(id, RESULT),
					),
					now: () => {
						t += 210;
						return t;
					},
				}).call("disk.scan", SCAN, { onProgress: (p) => seen.push(p.bytes) });
				expect(seen).toEqual([1, 2]);
			});

			test("a call that nobody listens to for progress still works, and a bad line is ignored", async () => {
				const bad = `${JSON.stringify({ v: 1, id: "x", progress: { bytes: -1 } })}\n`;
				expect(
					await createRealHelper({
						connect: answering((id) => bad + progress(id, 1) + ok(id, RESULT)),
					}).call("disk.scan", SCAN),
				).toMatchObject({ root: "/srv" });
			});

			test("a progress line that arrives in pieces is put together", async () => {
				const seen: number[] = [];
				let id = "";
				const connect = () =>
					new Duplex({
						read() {},
						write(chunk: Buffer, _enc, done) {
							id = JSON.parse(chunk.toString()).id;
							const line = progress(id, 7);
							this.push(line.slice(0, 10));
							setTimeout(() => {
								this.push(line.slice(10) + ok(id, RESULT));
							}, 10);
							done();
						},
					});
				await createRealHelper({ connect, progressMinIntervalMs: 0 }).call(
					"disk.scan",
					SCAN,
					{ onProgress: (p) => seen.push(p.bytes) },
				);
				expect(seen).toEqual([7]);
			});

			test("a line over the progress limit is not a progress line: the call fails", async () => {
				const huge = `${JSON.stringify({ v: 1, id: "x", progress: { bytes: 1, entries: 1, folder: "y".repeat(2000) } })}\n`;
				await expect(
					createRealHelper({
						connect: answering((id) => huge + ok(id, RESULT)),
					}).call("disk.scan", SCAN, { onProgress: () => {} }),
				).rejects.toMatchObject({ code: "UNAVAILABLE" });
			});

			test("an answer is read as before: the whole of it counts against the size limit, progress lines do not", async () => {
				const many = Array.from({ length: 50 }, (_, i) =>
					progress("x", i),
				).join("");
				expect(
					await createRealHelper({
						connect: answering((id) => many + ok(id, RESULT)),
						progressMinIntervalMs: 0,
					}).call("disk.scan", SCAN, { onProgress: () => {} }),
				).toMatchObject({ root: "/srv" });
			});
		});

		test("a call without a signal never writes a second line", async () => {
			const t = transport((r) => ok(r.id, { version: "1" }));
			await createRealHelper({ connect: t.connect }).call("helper.ping", {});
			expect(t.seen).toHaveLength(1);
		});
	});

	test("a missing socket makes available() false and never throws", async () => {
		const helper = createRealHelper({
			socket: "/nonexistent/neo-helper.sock",
			timeoutMs: 500,
		});
		expect(await helper.available()).toBe(false);
	});
});
