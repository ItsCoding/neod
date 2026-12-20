import { PassThrough, Readable, Writable } from "node:stream";
import { describe, expect, test } from "vitest";
import type { SpawnStream } from "../ports.js";
import { createRealDocker } from "../real/docker.js";

// `execStream` with a fake `docker` child: the argv it builds, the streams it wires, what a refusal and an abort look like.

const ID = "0123456789ab";

interface Fake {
	out?: string;
	err?: string;
	code?: number | null;
	hang?: boolean;
}

function fakeDocker(fake: Fake) {
	const calls: { args: string[]; stdin: boolean | undefined }[] = [];
	const received: string[] = [];
	const kills: number[] = [];
	const spawn: SpawnStream = (_file, args, opts) => {
		calls.push({ args, stdin: opts?.stdin });
		const out = new PassThrough();
		const err = new PassThrough();
		const stdin = new Writable({
			write(chunk, _enc, done) {
				received.push(String(chunk));
				done();
			},
		});
		let exit: (code: number | null) => void = () => {};
		const finish = (code: number | null) => {
			if (fake.out !== undefined) out.write(fake.out);
			if (fake.err !== undefined) err.write(fake.err);
			out.end();
			err.end();
			exit(code);
		};
		if (!fake.hang) setTimeout(() => finish(fake.code ?? 0), 0);
		return {
			stdout: out,
			stderr: err,
			...(opts?.stdin ? { stdin } : {}),
			kill() {
				kills.push(1);
				finish(null);
			},
			onExit(cb) {
				exit = cb;
			},
		};
	};
	return {
		docker: createRealDocker({
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
			spawn,
		}),
		calls,
		received,
		kills,
	};
}

const sink = () => {
	const chunks: string[] = [];
	const stream = new Writable({
		write(chunk, _enc, done) {
			chunks.push(String(chunk));
			done();
		},
	});
	return { stream, text: () => chunks.join("") };
};

describe("execStream", () => {
	test("runs docker exec with the argv as given and no -i without input", async () => {
		const { docker, calls } = fakeDocker({ out: "hello" });
		const out = sink();
		const done = await docker.execStream({
			container: ID,
			argv: ["sh", "-c", "echo $X"],
			stdout: out.stream,
		});
		expect(calls[0]?.args).toEqual(["exec", ID, "sh", "-c", "echo $X"]);
		expect(calls[0]?.stdin).toBeFalsy();
		expect(done).toEqual({ code: 0, stderr: "" });
		expect(out.text()).toBe("hello");
	});

	test("pipes the input in and asks for -i", async () => {
		const { docker, calls, received } = fakeDocker({});
		await docker.execStream({
			container: ID,
			argv: ["psql"],
			stdin: Readable.from(["select 1;\n"]),
		});
		expect(calls[0]?.args).toEqual(["exec", "-i", ID, "psql"]);
		expect(received.join("")).toBe("select 1;\n");
	});

	test("returns the exit code and the tail of standard error, capped", async () => {
		const { docker } = fakeDocker({ code: 3, err: `${"x".repeat(100)}END` });
		const done = await docker.execStream({
			container: ID,
			argv: ["false"],
			stderrMaxBytes: 10,
		});
		expect(done.code).toBe(3);
		expect(done.stderr).toBe("xxxxxxxEND");
	});

	test("refuses a container name and an argument with a NUL before anything runs", async () => {
		const { docker, calls } = fakeDocker({});
		await expect(
			docker.execStream({ container: "web", argv: ["ls"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.execStream({ container: ID, argv: ["a\0b"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.execStream({ container: ID, argv: [] }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toHaveLength(0);
	});

	test("maps the daemon's refusal of a container that is not running", async () => {
		const { docker } = fakeDocker({
			code: 1,
			err: "Error response from daemon: container 0123456789ab is not running\n",
		});
		await expect(
			docker.execStream({ container: ID, argv: ["ls"] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("an abort stops the client and answers with no code", async () => {
		const { docker, kills } = fakeDocker({ hang: true });
		const controller = new AbortController();
		const pending = docker.execStream({
			container: ID,
			argv: ["sleep", "100"],
			signal: controller.signal,
		});
		controller.abort();
		expect(await pending).toMatchObject({ code: null });
		expect(kills).toHaveLength(1);
	});
});
