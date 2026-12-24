import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { JobKind } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { LAYER_KIND } from "../agent/layer-files.js";
import { execute, installRedaction, unitImpls } from "./entry.js";
import { readProgress, readStatus, writeParams } from "./files.js";
import { enabledJobKinds } from "./kinds/index.js";
import { defineJob, type JobImpl } from "./service.js";

const ID = "abcdef012345";
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-entry-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const host = createHost({ NEO_HOST: "mock" });

test("the unit of a second box's backup layer is a kind the entry runs", () => {
	expect(unitImpls().map((impl) => impl.kind)).toContain(LAYER_KIND);
});

const impl = (run: JobImpl<{ n: number }>["run"]): JobImpl<unknown> =>
	defineJob({
		kind: "disk.export",
		params: z.object({ n: z.number() }),
		steps: () => ["One", "Two"],
		target: () => null,
		run,
	}) as JobImpl<unknown>;

function exec(
	impls: JobImpl<unknown>[],
	kind = "disk.export",
	signal = new AbortController().signal,
) {
	const lines: string[] = [];
	return execute({
		kind,
		id: ID,
		root,
		host,
		impls,
		signal,
		log: (line) => lines.push(line),
	}).then((code) => ({ code, lines }));
}

describe("execute", () => {
	test("a successful job writes progress and a succeeded status with its result", async () => {
		writeParams(root, ID, { n: 3 });
		const { code, lines } = await exec([
			impl(async (ctx) => {
				ctx.step(0, "running");
				ctx.progress(50, "half");
				ctx.log(`n is ${ctx.params.n}`);
				ctx.step(0, "done");
				return { doubled: ctx.params.n * 2 };
			}),
		]);
		expect(code).toBe(0);
		expect(lines).toEqual(["n is 3"]);
		expect(readStatus(root, ID)).toEqual({
			state: "succeeded",
			message: "half",
			result: { doubled: 6 },
		});
		expect(readProgress(root, ID)).toEqual({
			progress: 50,
			message: "half",
			steps: [
				{ label: "One", state: "done" },
				{ label: "Two", state: "pending" },
			],
		});
	});

	test("a failing job writes failed with the message only", async () => {
		writeParams(root, ID, { n: 1 });
		const { code } = await exec([
			impl(async () => {
				throw new Error("it broke, password=hunter2hunter2");
			}),
		]);
		expect(code).toBe(1);
		expect(readStatus(root, ID)).toEqual({
			state: "failed",
			message: "it broke, password=[redacted]",
			result: null,
		});
	});

	test("an aborted job is reported as cancelled", async () => {
		writeParams(root, ID, { n: 1 });
		const controller = new AbortController();
		const { code } = await exec(
			[
				impl(async (ctx) => {
					controller.abort();
					if (ctx.signal.aborted) throw new Error("stopped");
				}),
			],
			"disk.export",
			controller.signal,
		);
		expect(code).toBe(1);
		expect(readStatus(root, ID)?.message).toBe("cancelled");
	});

	test("an unknown kind and bad parameters fail without running anything", async () => {
		writeParams(root, ID, { n: "three" });
		let ran = false;
		const job = impl(async () => {
			ran = true;
		});
		expect((await exec([job], "iso.upload")).code).toBe(1);
		expect(readStatus(root, ID)?.message).toBe("unknown job kind: iso.upload");
		rmSync(join(root, ID, "status"));
		expect((await exec([job])).code).toBe(1);
		expect(readStatus(root, ID)?.message).toBe("invalid job parameters");
		expect(ran).toBe(false);
	});

	test("missing parameters fail cleanly", async () => {
		expect((await exec([impl(async () => {})])).code).toBe(1);
		expect(readStatus(root, ID)?.message).toBe(
			"the job parameters could not be read",
		);
	});

	test("the first status wins: a cancel that came first is kept", async () => {
		writeParams(root, ID, { n: 1 });
		const { writeStatus } = await import("./files.js");
		writeStatus(root, ID, {
			state: "failed",
			message: "cancelled",
			result: null,
		});
		await exec([impl(async () => ({ late: true }))]);
		expect(readStatus(root, ID)?.message).toBe("cancelled");
	});
});

describe("installRedaction", () => {
	function fakeStream() {
		const written: string[] = [];
		const stream = {
			write(chunk: string | Uint8Array, ...rest: unknown[]) {
				written.push(
					typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(),
				);
				const cb = rest.find((x) => typeof x === "function") as
					| (() => void)
					| undefined;
				cb?.();
				return true;
			},
		};
		return { stream, written };
	}

	test("a PEM block in output is redacted before it reaches the stream, split or not", () => {
		const { stream, written } = fakeStream();
		const flush = installRedaction(stream as never);
		const pem =
			"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n";
		const text = `before\n${pem}after\n`;
		for (let i = 0; i < text.length; i += 5) stream.write(text.slice(i, i + 5));
		flush();
		const out = written.join("");
		expect(out).toBe("before\n[redacted]\nafter\n");
	});

	test("bytes and callbacks work, and multi-byte characters survive a split", () => {
		const { stream, written } = fakeStream();
		const flush = installRedaction(stream as never);
		const bytes = Buffer.from("grüße\n", "utf8");
		let called = false;
		stream.write(bytes.subarray(0, 3));
		stream.write(bytes.subarray(3), () => {
			called = true;
		});
		flush();
		expect(written.join("")).toBe("grüße\n");
		expect(called).toBe(true);
	});

	test("an unterminated last line is flushed redacted", () => {
		const { stream, written } = fakeStream();
		const flush = installRedaction(stream as never);
		stream.write("progress 50%\rtoken=abcd1234efgh");
		flush();
		expect(written.join("")).toBe("progress 50%\rtoken=[redacted]");
	});
});

describe("job kinds", () => {
	test("test.sleep is only registered with NEO_TEST_JOBS=1", () => {
		const kinds = (env: Record<string, string>) =>
			enabledJobKinds(env).map((k) => k.kind as string);
		expect(kinds({})).not.toContain("test.sleep");
		expect(kinds({ NEO_TEST_JOBS: "0" })).not.toContain("test.sleep");
		expect(kinds({ NEO_TEST_JOBS: "1" })).toContain("test.sleep");
		expect(kinds({})).toContain("iso.upload");
	});

	test("every Google Photos kind has an implementation in the job process (a job unit finds its kind there, not in the server)", () => {
		const kinds = enabledJobKinds({}).map((k) => k.kind as string);
		// `takeout.move` is `inProcess` and registered by `TakeoutMover` in the server, so it is not a job-process kind.
		for (const kind of JobKind.options.filter(
			(k) => k.startsWith("takeout.") && k !== "takeout.move",
		))
			expect(kinds, kind).toContain(kind);
	});

	test("test.sleep sleeps, logs its output, can fail and can be cancelled", async () => {
		const sleep = enabledJobKinds({ NEO_TEST_JOBS: "1" }).find(
			(k) => (k.kind as string) === "test.sleep",
		);
		writeParams(root, ID, { ms: 120, output: "hello" });
		const ok = await exec([sleep as JobImpl<unknown>], "test.sleep");
		expect(ok.code).toBe(0);
		expect(ok.lines).toEqual(["hello"]);
		expect(readStatus(root, ID)?.result).toEqual({ sleptMs: 120 });

		rmSync(join(root, ID), { recursive: true });
		writeParams(root, ID, { ms: 10, fail: true });
		expect((await exec([sleep as JobImpl<unknown>], "test.sleep")).code).toBe(
			1,
		);

		rmSync(join(root, ID), { recursive: true });
		writeParams(root, ID, { ms: 5000 });
		const controller = new AbortController();
		const running = exec(
			[sleep as JobImpl<unknown>],
			"test.sleep",
			controller.signal,
		);
		setTimeout(() => controller.abort(), 150);
		expect((await running).code).toBe(1);
		expect(readStatus(root, ID)?.message).toBe("cancelled");
	});
});
