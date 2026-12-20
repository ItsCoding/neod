import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { LIMITS, probeMount, runChild } from "./limits.js";

// The child runner and the mount probe are exported from limits.ts so later operations (mounts, block devices) reuse
// them instead of writing their own spawn code.

const node = process.execPath;

describe("runChild", () => {
	test("a program that hangs is killed after its own limit", async () => {
		const started = Date.now();
		await expect(
			runChild({
				file: node,
				args: ["-e", "setTimeout(()=>{}, 60000)"],
				timeoutMs: 200,
				maxOutputBytes: 1024,
				label: "sleeper",
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "sleeper did not finish in time",
		});
		expect(Date.now() - started).toBeLessThan(5000);
	});

	test("too much output stops the program", async () => {
		await expect(
			runChild({
				file: node,
				args: [
					"-e",
					"setInterval(()=>process.stdout.write('x'.repeat(4096)),1)",
				],
				timeoutMs: 10_000,
				maxOutputBytes: 8192,
				label: "chatty",
			}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "chatty printed too much",
		});
	});

	test("returns the exit code and the output, with no shell and a minimal environment", async () => {
		process.env.NEO_CHILD_SECRET = "must-not-leak";
		const out = await runChild({
			file: node,
			args: [
				"-e",
				"process.stdout.write(JSON.stringify([process.argv[1], Object.keys(process.env).sort()])); process.exit(3)",
				"a b;$(id)",
			],
			timeoutMs: 10_000,
			maxOutputBytes: 4096,
			label: "env",
		});
		delete process.env.NEO_CHILD_SECRET;
		expect(out.code).toBe(3);
		const [arg, env] = JSON.parse(out.stdout) as [string, string[]];
		expect(arg).toBe("a b;$(id)");
		expect(env).not.toContain("NEO_CHILD_SECRET");
		// Only what runChild sets (macOS adds a __CF_ variable of its own to every process).
		expect(env.filter((k) => !k.startsWith("__"))).toEqual(["LC_ALL", "PATH"]);
	});

	test("stderr is dropped unless the call asks for stderrBytes, and then cut to that size", async () => {
		const call = {
			file: node,
			args: [
				"-e",
				"process.stderr.write('x'.repeat(5000)); process.stdout.write('out')",
			],
			timeoutMs: 10_000,
			maxOutputBytes: 4096,
			label: "noisy",
		};
		const dropped = await runChild(call);
		expect(dropped.stderr).toBeUndefined();
		const kept = await runChild({ ...call, stderrBytes: 64 });
		expect(kept.stdout).toBe("out");
		expect(kept.stderr).toBe("x".repeat(64));
	});

	test("a character cut in half at the stderr limit is left out, not shown as U+FFFD", async () => {
		// "é" is two bytes: 5 x "é" is 10 bytes, a limit of 9 cuts the fifth in half. The limit also falls between two chunks.
		const call = {
			file: node,
			args: [
				"-e",
				"process.stderr.write('é'.repeat(5)); process.stdout.write('out')",
			],
			timeoutMs: 10_000,
			maxOutputBytes: 4096,
			label: "utf8",
		};
		const cut = await runChild({ ...call, stderrBytes: 9 });
		expect(cut.stderr).toBe("é".repeat(4));
		expect(cut.stderr).not.toContain("�");
		const whole = await runChild({ ...call, stderrBytes: 10 });
		expect(whole.stderr).toBe("é".repeat(5));
		const roomy = await runChild({ ...call, stderrBytes: 64 });
		expect(roomy.stderr).toBe("é".repeat(5));
	});

	test("a program that cannot be started is UNAVAILABLE", async () => {
		await expect(
			runChild({
				file: "/nonexistent/program",
				args: [],
				timeoutMs: 1000,
				maxOutputBytes: 1024,
				label: "ghost",
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "ghost could not be started",
		});
	});
});

describe("probeMount", () => {
	test("reads the file system type and the sizes from stat -f", async () => {
		const seen: string[][] = [];
		const out = await probeMount("/mnt/nas", {
			run: async (call) => {
				seen.push([call.file, ...call.args]);
				return { code: 0, stdout: "nfs 4096 1000 400\n" };
			},
		});
		expect(out).toEqual({
			type: "nfs",
			sizeBytes: 4096 * 1000,
			freeBytes: 4096 * 400,
		});
		expect(seen[0]).toEqual([
			"/usr/bin/stat",
			"-f",
			"-c",
			"%T %S %b %a",
			"--",
			"/mnt/nas",
		]);
	});

	test("is killed after 5 s: a hung mount is UNAVAILABLE, not a hung helper", async () => {
		expect(LIMITS.probeTimeoutMs).toBe(5000);
		let limit = 0;
		await expect(
			probeMount("/mnt/hung", {
				run: async (call) => {
					limit = call.timeoutMs;
					throw new NeoError("UNAVAILABLE", "stat did not finish in time");
				},
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The mount did not answer in time",
		});
		expect(limit).toBe(5000);
	});

	test.each([
		["a relative path", "mnt/nas"],
		["a NUL", "/mnt/\0x"],
		["a newline", "/mnt/a\nb"],
		["an empty path", ""],
	])("%s never reaches stat", async (_name, path) => {
		let called = false;
		await expect(
			probeMount(path, {
				run: async () => {
					called = true;
					return { code: 0, stdout: "" };
				},
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(called).toBe(false);
	});

	test("an answer that is not what stat prints is INVALID", async () => {
		await expect(
			probeMount("/mnt/x", {
				run: async () => ({ code: 0, stdout: "garbage" }),
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			probeMount("/mnt/x", {
				run: async () => ({ code: 1, stdout: "" }),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test.skipIf(process.platform !== "linux")(
		"the real stat answers for /",
		async () => {
			const out = await probeMount("/");
			expect(out.type.length).toBeGreaterThan(0);
			expect(out.sizeBytes).toBeGreaterThan(0);
		},
	);
});
