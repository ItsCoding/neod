import { describe, expect, test } from "vitest";
import { EXIT } from "../cli/exit.js";
import { readApproveResult, readSelfCheck } from "./approve.js";

// What neo-power makes of the exit code of `neo device approve --button` and of the start-up `neo device list`: "nobody was waiting" is
// told apart from a command that failed (review M-12, M-11).

const failed = (code: number | string) =>
	Object.assign(new Error("x"), { code });

describe("readApproveResult", () => {
	test("exit 0 is an approval, with what the CLI printed", () => {
		expect(
			readApproveResult(null, "Approved Safari on macOS (lan).\n"),
		).toEqual({
			ok: true,
			line: "single press: approved the waiting sign-in Approved Safari on macOS (lan).",
		});
	});

	test("the CLI's own 'nothing waiting' code is a normal answer", () => {
		expect(
			readApproveResult(failed(EXIT.nothing), "Nothing is waiting."),
		).toEqual({ ok: true, line: "single press: no sign-in was waiting" });
	});

	test("exit 1 (a failed command: a busy database, a migration error, EPERM in the sandbox) is a failure, not 'nothing waiting'", () => {
		const reading = readApproveResult(
			failed(EXIT.failed),
			"Error: SQLITE_BUSY: database is locked",
		);
		expect(reading.ok).toBe(false);
		expect(reading.line).toContain("ERROR");
		expect(reading.line).toContain("FAILED (1)");
		expect(reading.line).toContain("SQLITE_BUSY");
		expect(reading.line).not.toContain("no sign-in was waiting");
	});

	test("every other code, a signal, a timeout and a missing program are failures too", () => {
		for (const error of [
			failed(2),
			failed(126),
			failed(127),
			failed("ENOENT"),
			failed("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"),
			new Error("killed"),
		])
			expect(readApproveResult(error, "").ok).toBe(false);
	});
});

describe("readSelfCheck", () => {
	test("a CLI that lists its devices is fine", () => {
		expect(readSelfCheck(null, "")).toEqual({
			ok: true,
			line: "self-check: neo device list works",
		});
	});

	test("any non-zero exit is logged as a failure that says what it breaks", () => {
		for (const code of [1, 3, 126, "EPERM"]) {
			const reading = readSelfCheck(failed(code), "runuser: failed to execute");
			expect(reading.ok).toBe(false);
			expect(reading.line).toContain("ERROR self-check FAILED");
			expect(reading.line).toContain(`exited ${code}`);
			expect(reading.line).toContain("will not approve anything");
			expect(reading.line).toContain("runuser: failed to execute");
		}
	});
});
