import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { SpawnStream } from "../ports.js";
import { createRealDocker } from "./docker.js";

// `exec` with a fake `docker` child: the argv it builds, the cap per stream, what a refusal and a timeout look like.

const ID = "0123456789ab";

interface Fake {
	out?: string | Buffer;
	err?: string;
	code?: number | null;
	/** The client never ends by itself (only `kill` ends it). */
	hang?: boolean;
	delayMs?: number;
}

function fakeDocker(fake: Fake) {
	const argvs: string[][] = [];
	const kills: number[] = [];
	const spawn: SpawnStream = (_file, args) => {
		argvs.push(args);
		const out = new PassThrough();
		const err = new PassThrough();
		let exit: (code: number | null) => void = () => {};
		const finish = (code: number | null) => {
			if (fake.out !== undefined) out.write(fake.out);
			if (fake.err !== undefined) err.write(fake.err);
			out.end();
			err.end();
			exit(code);
		};
		if (!fake.hang) setTimeout(() => finish(fake.code ?? 0), fake.delayMs ?? 0);
		return {
			stdout: out,
			stderr: err,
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
		argvs,
		kills,
	};
}

const spec = (extra: Record<string, unknown> = {}) => ({
	container: ID,
	argv: ["sh", "-c", "npm test"],
	timeoutMs: 20_000,
	maxBytes: 16 * 1024,
	...extra,
});

afterEach(() => {
	vi.useRealTimers();
});

describe("DockerDriver.exec (real, fake docker)", () => {
	test("builds the argv: workdir, the timeout wrapper in whole seconds, the command after it", async () => {
		const { docker, argvs } = fakeDocker({ out: "ok\n" });
		const r = await docker.exec(spec({ workdir: "/app", timeoutMs: 1500 }));
		expect(r).toEqual({
			code: 0,
			stdout: "ok\n",
			stderr: "",
			truncated: { stdout: false, stderr: false },
			timedOut: false,
		});
		const argv = argvs[0] as string[];
		expect(argv.slice(0, 4)).toEqual(["exec", "--workdir", "/app", ID]);
		expect(argv.slice(4, 6)).toEqual(["sh", "-c"]);
		expect(argv[6]).toContain("timeout -s KILL");
		expect(argv.slice(7)).toEqual(["sh", "2", "sh", "-c", "npm test"]);
	});

	test("each stream keeps its first maxBytes and the rest is counted out", async () => {
		const { docker } = fakeDocker({
			out: "x".repeat(40_000),
			err: "e".repeat(10),
		});
		const r = await docker.exec(spec());
		expect(r.stdout.length).toBe(16 * 1024);
		expect(r.stderr).toBe("e".repeat(10));
		expect(r.truncated).toEqual({ stdout: true, stderr: false });
	});

	test("the exit code of the command is a result, not a failure", async () => {
		const { docker } = fakeDocker({ err: "boom\n", code: 1 });
		const r = await docker.exec(spec());
		expect(r.code).toBe(1);
		expect(r.stderr).toBe("boom\n");
		expect(r.timedOut).toBe(false);
	});

	test("a missing or stopped container, a bad workdir and hostile input are refused", async () => {
		await expect(
			fakeDocker({
				err: `Error response from daemon: No such container: ${ID}\n`,
				code: 1,
			}).docker.exec(spec()),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			fakeDocker({
				err: `Error response from daemon: container ${ID} is not running\n`,
				code: 1,
			}).docker.exec(spec()),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			fakeDocker({
				err: 'OCI runtime exec failed: exec failed: chdir to cwd ("/x") failed\n',
				code: 126,
			}).docker.exec(spec({ workdir: "/x" })),
		).rejects.toMatchObject({ code: "INVALID" });
		const { docker, argvs } = fakeDocker({});
		for (const bad of [
			spec({ container: "-rf" }),
			spec({ argv: [] }),
			spec({ argv: ["a\0b"] }),
			spec({ workdir: "relative" }),
			spec({ workdir: "/a\nb" }),
		])
			await expect(docker.exec(bad)).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(argvs).toEqual([]);
	});

	test("a command that the timeout wrapper killed (137 after the timeout) is timedOut", async () => {
		vi.useFakeTimers();
		const { docker } = fakeDocker({
			out: "before\n",
			code: 137,
			delayMs: 2000,
		});
		const run = docker.exec(spec({ timeoutMs: 1500 }));
		await vi.advanceTimersByTimeAsync(2000);
		await vi.advanceTimersByTimeAsync(1000);
		const r = await run;
		expect(r).toMatchObject({ code: 137, timedOut: true, stdout: "before\n" });
	});

	test("an image without timeout: the client is killed 3 s after the timeout, the output so far stays", async () => {
		vi.useFakeTimers();
		const { docker, kills } = fakeDocker({ out: "so far\n", hang: true });
		const run = docker.exec(spec({ timeoutMs: 1500 }));
		await vi.advanceTimersByTimeAsync(4400);
		expect(kills).toEqual([]);
		await vi.advanceTimersByTimeAsync(200);
		await vi.advanceTimersByTimeAsync(1000);
		const r = await run;
		expect(kills.length).toBe(1);
		expect(r).toMatchObject({
			code: null,
			timedOut: true,
			stdout: "so far\n",
		});
	});
});
