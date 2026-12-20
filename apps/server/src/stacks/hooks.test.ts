import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { hookEnv, runHook } from "./hooks.js";

let dir: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-hook-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = async (
	script: string,
	extra: { signal?: AbortSignal; timeoutMs?: number } = {},
) => {
	const lines: string[] = [];
	const result = await runHook(script, {
		cwd: dir,
		stack: "demo",
		revision: 7,
		onLine: (line) => lines.push(line),
		...extra,
	});
	return { ...result, lines };
};

describe("runHook", () => {
	test("runs in the project folder and streams stdout and stderr by line", async () => {
		const out = await run("pwd; echo to-stderr >&2; echo last");
		expect(out.code).toBe(0);
		expect(out.lines).toContain(dir);
		expect(out.lines).toContain("to-stderr");
		expect(out.lines).toContain("last");
	});

	test("the environment is the D2 allow-list plus the stack and the revision, nothing of neod's own", async () => {
		process.env.NEO_SECRET_KEY = "/var/lib/neo/secret.key";
		process.env.NEO_DB = "/var/lib/neo/neo.db";
		try {
			const out = await run("env");
			const names = out.lines
				.map((l) => l.split("=")[0])
				.filter((n) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(n ?? ""))
				.sort();
			expect(names).toEqual([
				"BUILDX_GIT_INFO",
				"BUILDX_GIT_LABELS",
				"DOCKER_CONFIG",
				"GIT_CONFIG_GLOBAL",
				"GIT_CONFIG_NOSYSTEM",
				// G1-7 C-7: a `git` in a hook never reads a `.git` a container planted in the project folder
				"GIT_DIR",
				"HOME",
				"LANG",
				"NEO_REVISION",
				"NEO_STACK",
				"PATH",
			]);
			expect(out.lines).toContain("NEO_STACK=demo");
			expect(out.lines).toContain("NEO_REVISION=7");
			expect(hookEnv("demo", 7)).toMatchObject({ NEO_STACK: "demo" });
		} finally {
			delete process.env.NEO_SECRET_KEY;
			delete process.env.NEO_DB;
		}
	});

	test("a non-zero exit is reported and -e stops the script at the first failure", async () => {
		const out = await run("echo before; false; echo after");
		expect(out.code).toBe(1);
		expect(out.lines).toEqual(["before"]);
	});

	test("a hook that runs too long is killed with its children", async () => {
		const out = await run("sleep 30 & wait", { timeoutMs: 200 });
		expect(out.timedOut).toBe(true);
		expect(out.code).toBeNull();
	}, 15_000);

	test("cancelling the job stops the hook", async () => {
		const controller = new AbortController();
		const pending = run("sleep 30", { signal: controller.signal });
		setTimeout(() => controller.abort(), 100);
		const out = await pending;
		expect(out.aborted).toBe(true);
		expect(out.code).toBeNull();
	}, 15_000);

	test("an unterminated last line is delivered", async () => {
		const out = await run("printf partial");
		expect(out.lines).toEqual(["partial"]);
	});
});
