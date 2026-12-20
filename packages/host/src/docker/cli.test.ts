import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import type { HostExec, SpawnStream } from "../ports.js";
import { createDockerCli, DOCKER_TIMEOUTS, lineSplitter } from "./cli.js";
import { dockerEnv } from "./env.js";

interface Call {
	file: string;
	args: string[];
	env?: Record<string, string>;
}

function fakeExec(result = { code: 0, stdout: "", stderr: "" }) {
	const calls: Call[] = [];
	const exec: HostExec = async (file, args, opts) => {
		calls.push({ file, args, ...(opts?.env ? { env: opts.env } : {}) });
		return result;
	};
	return { exec, calls };
}

const noSpawn: SpawnStream = () => {
	throw new Error("unexpected spawn");
};

describe("the child environment (D2)", () => {
	test("the child env is exactly the D2 allow-list", async () => {
		process.env.NEO_SECRET = "s3cret";
		process.env.PATH = "/somewhere/else";
		try {
			const { exec, calls } = fakeExec();
			const cli = createDockerCli(exec, noSpawn);
			await cli.run(["ps"]);
			expect(calls[0]?.env).toEqual({
				PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
				HOME: "/var/lib/neo",
				DOCKER_CONFIG: "/var/lib/neo/docker",
				LANG: "C.UTF-8",
				// G1-7 C-7: no build provenance, and no git repository or config for any git a child runs
				BUILDX_GIT_INFO: "0",
				BUILDX_GIT_LABELS: "0",
				GIT_DIR: "/dev/null/neo-no-git",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			});
		} finally {
			delete process.env.NEO_SECRET;
		}
	});

	test("the directory of DOCKER_CONFIG and HOME can be set per driver", async () => {
		const { exec, calls } = fakeExec();
		const cli = createDockerCli(exec, noSpawn, {
			dockerConfigDir: "/x/docker",
			home: "/x",
		});
		await cli.run(["ps"]);
		expect(calls[0]?.env?.DOCKER_CONFIG).toBe("/x/docker");
		expect(calls[0]?.env?.HOME).toBe("/x");
	});

	test("per-call keys are added; NEO_ keys and the four fixed keys are refused", () => {
		expect(dockerEnv({ RESTIC_PASSWORD: "x" }).RESTIC_PASSWORD).toBe("x");
		expect(() => dockerEnv({ NEO_PORT: "1" })).toThrow(/NEO_/);
		for (const key of [
			"PATH",
			"HOME",
			"DOCKER_CONFIG",
			"LANG",
			"BUILDX_GIT_INFO",
			"GIT_DIR",
		])
			expect(() => dockerEnv({ [key]: "x" })).toThrow(/set by neo/);
		expect(() => dockerEnv({ "A B": "x" })).toThrow();
		expect(() => dockerEnv({ A: "x\0y" })).toThrow();
	});

	test("a per-call config directory replaces only DOCKER_CONFIG", () => {
		const env = dockerEnv({}, { configDir: "/tmp/one" });
		expect(env.DOCKER_CONFIG).toBe("/tmp/one");
		expect(env.HOME).toBe("/var/lib/neo");
	});
});

describe("arguments", () => {
	test("each argument reaches exec as its own element, without a shell", async () => {
		const { exec, calls } = fakeExec();
		const cli = createDockerCli(exec, noSpawn);
		await cli.run(["rm", "--", "a b'$(x)`y`;|&"]);
		expect(calls[0]).toMatchObject({
			file: "docker",
			args: ["rm", "--", "a b'$(x)`y`;|&"],
		});
	});

	test("a NUL in an argument is refused before exec", async () => {
		const { exec, calls } = fakeExec();
		const cli = createDockerCli(exec, noSpawn);
		await expect(cli.run(["rm", "a\0b"])).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toEqual([]);
	});

	test("a non-zero exit is the mapped error", async () => {
		const { exec } = fakeExec({
			code: 1,
			stdout: "",
			stderr: "Error response from daemon: No such container: abc",
		});
		const cli = createDockerCli(exec, noSpawn);
		await expect(cli.run(["inspect", "abc"])).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("lineSplitter", () => {
	test("splits on LF, CR LF and lone CR, joins chunks, keeps a character split over two chunks", () => {
		const out: string[] = [];
		const split = lineSplitter((l) => out.push(l));
		const bytes = Buffer.from("one\r\ntwo\rthrée\nfour");
		split.push(bytes.subarray(0, 12));
		split.push(bytes.subarray(12));
		split.end();
		expect(out).toEqual(["one", "two", "thrée", "four"]);
	});
});

describe("stream", () => {
	function fakeSpawn() {
		const out = new PassThrough();
		const err = new PassThrough();
		let exit: ((code: number | null) => void) | null = null;
		let killed = false;
		const spawn: SpawnStream = () => ({
			stdout: out,
			stderr: err,
			kill() {
				killed = true;
				exit?.(null);
			},
			onExit(cb) {
				exit = cb;
			},
		});
		return {
			spawn,
			out,
			err,
			finish(code: number) {
				out.end();
				err.end();
				exit?.(code);
			},
			wasKilled: () => killed,
		};
	}

	test("hands the lines of both streams to onLine and resolves the exit code and the tail", async () => {
		const f = fakeSpawn();
		const cli = createDockerCli(fakeExec().exec, f.spawn);
		const lines: string[] = [];
		const done = cli.stream(["compose", "up"], {
			onLine: (l) => lines.push(l),
		});
		f.out.write("pulling\n");
		f.err.write("Error: boom\n");
		f.finish(1);
		expect(await done).toEqual({ code: 1, tail: "pulling\nError: boom\n" });
		expect(lines).toEqual(["pulling", "Error: boom"]);
	});

	test("an abort signal kills the child and rejects", async () => {
		const f = fakeSpawn();
		const cli = createDockerCli(fakeExec().exec, f.spawn);
		const controller = new AbortController();
		const done = cli.stream(["pull", "x"], {
			onLine: () => {},
			signal: controller.signal,
		});
		controller.abort();
		await expect(done).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(f.wasKilled()).toBe(true);
	});

	test("a timeout kills the child and rejects", async () => {
		const f = fakeSpawn();
		const cli = createDockerCli(fakeExec().exec, f.spawn);
		const done = cli.stream(["pull", "x"], { onLine: () => {}, timeoutMs: 30 });
		await expect(done).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("in time"),
		});
		expect(f.wasKilled()).toBe(true);
	});

	test("the named timeouts are the Global Constraints' and long work has no wall timeout", () => {
		expect(DOCKER_TIMEOUTS).toMatchObject({
			read: 30_000,
			config: 60_000,
			action: 120_000,
			long: 0,
			run: 0,
		});
	});

	test("a stream with timeoutMs 0 is not killed by a timer, only by its signal", async () => {
		const f = fakeSpawn();
		const cli = createDockerCli(fakeExec().exec, f.spawn);
		const controller = new AbortController();
		const done = cli.stream(["run", "x"], {
			onLine: () => {},
			timeoutMs: 0,
			signal: controller.signal,
		});
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(f.wasKilled()).toBe(false);
		controller.abort();
		await expect(done).rejects.toMatchObject({
			message: "docker was cancelled",
		});
	});

	test("the child gets the allow-list environment", async () => {
		let seen: Record<string, string> | undefined;
		const f = fakeSpawn();
		const spawn: SpawnStream = (file, args, opts) => {
			seen = opts?.env;
			return f.spawn(file, args, opts);
		};
		const cli = createDockerCli(fakeExec().exec, spawn);
		const done = cli.stream(["compose", "up"], { onLine: () => {} });
		f.finish(0);
		await done;
		expect(Object.keys(seen ?? {}).sort()).toEqual([
			"BUILDX_GIT_INFO",
			"BUILDX_GIT_LABELS",
			"DOCKER_CONFIG",
			"GIT_CONFIG_GLOBAL",
			"GIT_CONFIG_NOSYSTEM",
			"GIT_DIR",
			"HOME",
			"LANG",
			"PATH",
		]);
	});
});
