import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { execFileResult, spawnStream } from "./exec.js";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("execFileResult", () => {
	// R-12: the /dev/stdin wrapper is `sh -c 'cat | "$@"'`; the timeout used to stop only the shell and leave the
	// program (virsh) running, so a `define` that timed out could still land afterwards.
	test("a program run through the /dev/stdin wrapper does not outlive its timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-exec-"));
		const pidFile = join(dir, "pid");
		try {
			await expect(
				execFileResult(
					"sh",
					["-c", 'echo $$ > "$1"; exec sleep 30', "sh", pidFile, "/dev/stdin"],
					{ input: "x", timeoutMs: 500 },
				),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			expect(pid).toBeGreaterThan(1);
			for (let i = 0; i < 50 && alive(pid); i++)
				await new Promise((done) => setTimeout(done, 100));
			expect(alive(pid)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	test("a character split over two chunks of output is not mangled (M-11)", async () => {
		// "é" is the bytes c3 a9; the second half comes later, in another chunk
		const r = await execFileResult(
			"sh",
			[
				"-c",
				'printf "\\303"; sleep 0.2; printf "\\251 ok"',
				"sh",
				"/dev/stdin",
			],
			{ input: "" },
		);
		expect(r.stdout).toBe("é ok");
	});

	test("returns stdout and passes the input to stdin", async () => {
		const r = await execFileResult(
			process.execPath,
			["-e", "process.stdin.pipe(process.stdout)"],
			{ input: "hello $(x) `y`\n" },
		);
		expect(r).toEqual({ code: 0, stdout: "hello $(x) `y`\n", stderr: "" });
	});

	// Node hands a child a socket as stdin, and opening /dev/stdin on a socket fails (ENXIO on Linux): virsh --file
	// /dev/stdin failed that way in a real unit, while every other test went through docker exec, which gives a pipe.
	test("a program that opens /dev/stdin by name reads the input (stdin is a real pipe for it)", async () => {
		const r = await execFileResult("cat", ["/dev/stdin"], {
			input: "<domain>hello $(x) `y`</domain>\n",
		});
		expect(r).toEqual({
			code: 0,
			stdout: "<domain>hello $(x) `y`</domain>\n",
			stderr: "",
		});
	});

	test("with /dev/stdin among hostile arguments, they still reach the program as they are", async () => {
		const hostile = "a b'$(touch x)`y`;|&";
		const r = await execFileResult(
			process.execPath,
			[
				"-e",
				"process.stdout.write(process.argv.slice(1).join('|'))",
				hostile,
				"/dev/stdin",
			],
			{ input: "ignored" },
		);
		expect(r.stdout).toBe(`${hostile}|/dev/stdin`);
		expect(r.code).toBe(0);
	});

	test("the exit code of the program is the result when /dev/stdin is used", async () => {
		const r = await execFileResult(
			process.execPath,
			["-e", "process.stderr.write('no'); process.exit(4)", "/dev/stdin"],
			{ input: "x" },
		);
		expect(r).toMatchObject({ code: 4, stderr: "no" });
	});

	test("a non-zero exit is a result, not a throw", async () => {
		const r = await execFileResult(process.execPath, [
			"-e",
			"console.error('bad'); process.exit(3)",
		]);
		expect(r).toMatchObject({ code: 3, stderr: "bad\n" });
	});

	test("arguments reach the program as they are", async () => {
		const hostile = "a b'$(touch x)`y`\n;|&";
		const r = await execFileResult(process.execPath, [
			"-e",
			"process.stdout.write(process.argv[1])",
			hostile,
		]);
		expect(r.stdout).toBe(hostile);
	});

	test("a missing program is UNAVAILABLE", async () => {
		await expect(
			execFileResult("/nonexistent/program", []),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("env is the whole environment of the child, nothing is inherited", async () => {
		process.env.NEO_T_LEAK = "leaked";
		try {
			const r = await execFileResult(
				process.execPath,
				["-e", "process.stdout.write(JSON.stringify(process.env))"],
				{ env: { ONLY: "this" } },
			);
			// macOS adds __CF_USER_TEXT_ENCODING to every child it starts
			const seen = Object.keys(JSON.parse(r.stdout)).filter(
				(k) => k !== "__CF_USER_TEXT_ENCODING",
			);
			expect(seen).toEqual(["ONLY"]);
			const inherited = await execFileResult(process.execPath, [
				"-e",
				"process.stdout.write(process.env.NEO_T_LEAK ?? '')",
			]);
			expect(inherited.stdout).toBe("leaked");
		} finally {
			delete process.env.NEO_T_LEAK;
		}
	});

	test("an abort signal stops the program and is UNAVAILABLE", async () => {
		const controller = new AbortController();
		const pending = execFileResult(
			process.execPath,
			["-e", "setTimeout(() => {}, 20000)"],
			{ signal: controller.signal, timeoutMs: 30_000 },
		);
		setTimeout(() => controller.abort(), 100);
		await expect(pending).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("cancelled"),
		});
	});

	test("a program that does not finish in time is UNAVAILABLE", async () => {
		await expect(
			execFileResult(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
				timeoutMs: 100,
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("spawnStream", () => {
	test("streams stdout, reports the exit and can be killed", async () => {
		const child = spawnStream(process.execPath, [
			"-e",
			"console.log('one'); setInterval(() => {}, 1000)",
		]);
		let out = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		const exited = new Promise<number | null>((resolve) =>
			child.onExit(resolve),
		);
		const deadline = Date.now() + 10_000;
		while (out === "" && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 25));
		expect(out).toBe("one\n");
		child.kill();
		expect(await exited).toBeNull();
	});

	test("with stderr and env the child gets exactly that environment and its stderr is a second stream", async () => {
		const child = spawnStream(
			process.execPath,
			[
				"-e",
				"console.log(Object.keys(process.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').join(',')); console.error('oops')",
			],
			{ env: { ONLY: "this" }, stderr: true },
		);
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr?.on("data", (d) => {
			err += d;
		});
		const code = await new Promise<number | null>((resolve) =>
			child.onExit(resolve),
		);
		await new Promise((done) => setTimeout(done, 50));
		expect(code).toBe(0);
		expect(out).toBe("ONLY\n");
		expect(err).toBe("oops\n");
	});

	test("without the stderr option there is no stderr stream", () => {
		const child = spawnStream(process.execPath, ["-e", "0"]);
		expect(child.stderr).toBeUndefined();
	});

	test("a program that cannot start reports an exit", async () => {
		const child = spawnStream("/nonexistent/program", []);
		const code = await new Promise<number | null>((resolve) =>
			child.onExit(resolve),
		);
		expect(code).toBeNull();
	});
});
