import { describe, expect, test } from "vitest";
import type { ExecSpec } from "../ports.js";
import { mockExec } from "./exec.js";

const run = (command: string, over: Partial<ExecSpec> = {}) =>
	mockExec({
		container: "0123456789ab",
		argv: ["/bin/sh", "-c", command],
		timeoutMs: 60_000,
		maxBytes: 16 * 1024,
		...over,
	});

describe("the mock's docker exec", () => {
	test("echo, exit and the other small commands answer like a shell", () => {
		expect(run("echo hi; exit 3")).toMatchObject({ stdout: "hi\n", code: 3 });
		expect(run("nope")).toMatchObject({ code: 127 });
	});

	test("npm test passes and says so, as an app's tests would", () => {
		const done = run("npm test");
		expect(done.code).toBe(0);
		expect(done.stdout).toContain("Tests  2 passed (2)");
	});

	test("npm install and npm run build succeed; another npm script is missing", () => {
		expect(run("npm install")).toMatchObject({ code: 0 });
		expect(run("npm ci")).toMatchObject({ code: 0 });
		expect(run("npm run build")).toMatchObject({ code: 0 });
		const missing = run("npm run lint");
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain("Missing script");
	});

	test("npm after another statement", () => {
		expect(run("echo a; npm test")).toMatchObject({ code: 0 });
	});
});
