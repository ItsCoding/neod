import { afterEach, describe, expect, test } from "vitest";
import { runSsh } from "./run-ssh.js";

// The one way neod runs a program that ends by itself (every `ssh` without a terminal or a pipe). `sh` stands in for it.

const shell = process.env.SHELL;
afterEach(() => {
	process.env.SHELL = shell;
});

// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template
const print = ["-c", 'printf "%s|%s" "${SHELL-unset}" "${HOME-unset}"'];

describe("runSsh", () => {
	test("the service account's shell is not handed on: ssh would run a jump host through it", async () => {
		// the login shell of `User=neo`, should the environment of the service name it
		process.env.SHELL = "/usr/sbin/nologin";
		const result = await runSsh("/bin/sh", print);
		// the shell itself may set SHELL again, to a shell that runs commands
		expect(result.stdout).not.toContain("nologin");
		expect(result.stdout).toContain(`|${process.env.HOME}`);
	});

	test("an environment of its own is exactly that", async () => {
		const result = await runSsh("/usr/bin/env", [], {
			env: { PATH: "/usr/bin:/bin", ONLY: "this" },
		});
		expect(result.stdout.trim().split("\n").sort()).toEqual([
			"ONLY=this",
			"PATH=/usr/bin:/bin",
		]);
	});

	test("the process is told as soon as it is there, and can be ended", async () => {
		let pid: number | undefined;
		const result = await runSsh("/bin/sh", ["-c", "sleep 30"], {
			started: (started, kill) => {
				pid = started;
				kill();
			},
		});
		expect(pid).toBeGreaterThan(1);
		expect(result.code).toBe(-1);
	});

	test("output beyond the limit a caller sets ends the program and is refused", async () => {
		const more = ["-c", "head -c 4096 /dev/zero"];
		await expect(runSsh("/bin/sh", more, { maxBytes: 1024 })).rejects.toThrow();
		await expect(
			runSsh("/bin/sh", more, { maxBytes: 1024, started: () => {} }),
		).rejects.toThrow();
		await expect(runSsh("/bin/sh", more)).resolves.toMatchObject({ code: 0 });
	});

	// an ssh that is in its session catches the signal of the time limit and exits 255, as for a failure of its own
	test("a program that ends with a code of its own at the time limit is told as stopped", async () => {
		const traps = ["-c", "trap 'exit 255' TERM; while :; do sleep 0.02; done"];
		await expect(
			runSsh("/bin/sh", traps, { timeoutMs: 500 }),
		).resolves.toMatchObject({ code: 255, stopped: true });
		const own = await runSsh("/bin/sh", ["-c", "exit 255"]);
		expect(own.stopped).toBeUndefined();
	});

	test("an exit code is a result; a program that is not there, or runs too long, throws for a caller that did not ask", async () => {
		await expect(runSsh("/bin/sh", ["-c", "exit 255"])).resolves.toMatchObject({
			code: 255,
		});
		await expect(runSsh("/no/such/ssh", [])).rejects.toThrow();
		await expect(
			runSsh("/bin/sh", ["-c", "sleep 30"], { timeoutMs: 50 }),
		).rejects.toThrow();
	});

	// a sign-in with a saved password has its own limit: the call's starts once it is in
	test("with `after`, the time limit counts from when that has resolved", async () => {
		await expect(
			runSsh("/bin/sh", ["-c", "sleep 0.5"], {
				timeoutMs: 100,
				after: new Promise(() => {}),
			}),
		).resolves.toMatchObject({ code: 0 });
		const signedIn = new Promise<void>((resolve) => setTimeout(resolve, 300));
		const started = Date.now();
		await expect(
			runSsh("/bin/sh", ["-c", "exec sleep 30"], {
				timeoutMs: 200,
				after: signedIn,
				started: () => {},
			}),
		).resolves.toMatchObject({ code: -1 });
		expect(Date.now() - started).toBeGreaterThanOrEqual(450);
	});

	// the ssh of a jump host holds the pipes of the one above it
	test("a process that is ended is not waited for while a child of it holds its pipes", async () => {
		const started = Date.now();
		await runSsh("/bin/sh", ["-c", "sleep 4 & wait"], {
			started: (_pid, kill) => setTimeout(kill, 200),
		});
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});
