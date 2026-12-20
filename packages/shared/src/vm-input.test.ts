import { describe, expect, test } from "vitest";
import { GuestExecRequest, GuestExecResult, InputEvent } from "./vm-input.js";

describe("InputEvent", () => {
	test("parses a key, with or without the down flag", () => {
		expect(InputEvent.parse({ type: "key", key: "Return" })).toEqual({
			type: "key",
			key: "Return",
		});
		expect(
			InputEvent.parse({ type: "key", key: "ctrl+alt+del", down: true }),
		).toEqual({ type: "key", key: "ctrl+alt+del", down: true });
	});

	test("parses text, a pointer and a scroll", () => {
		expect(InputEvent.parse({ type: "text", text: "hello" })).toEqual({
			type: "text",
			text: "hello",
		});
		expect(
			InputEvent.parse({ type: "pointer", x: 10, y: 20, buttons: 1 }),
		).toEqual({ type: "pointer", x: 10, y: 20, buttons: 1 });
		expect(
			InputEvent.parse({ type: "scroll", x: 5, y: 6, dx: 0, dy: -3 }),
		).toEqual({ type: "scroll", x: 5, y: 6, dx: 0, dy: -3 });
	});

	test("refuses an unknown type", () => {
		expect(InputEvent.safeParse({ type: "click", x: 1, y: 2 }).success).toBe(
			false,
		);
	});

	test("refuses a key without a name, and empty text", () => {
		expect(InputEvent.safeParse({ type: "key", key: "" }).success).toBe(false);
		expect(InputEvent.safeParse({ type: "text", text: "" }).success).toBe(
			false,
		);
	});

	test("refuses a pointer outside the screen (negative or fractional)", () => {
		expect(
			InputEvent.safeParse({ type: "pointer", x: -1, y: 2, buttons: 0 })
				.success,
		).toBe(false);
		expect(
			InputEvent.safeParse({ type: "pointer", x: 1.5, y: 2, buttons: 0 })
				.success,
		).toBe(false);
	});

	test("refuses a pointer without its buttons", () => {
		expect(InputEvent.safeParse({ type: "pointer", x: 1, y: 2 }).success).toBe(
			false,
		);
	});
});

describe("GuestExecRequest", () => {
	test("parses the required fields, and the optional ones when given", () => {
		const minimal = {
			path: "/usr/bin/uname",
			args: ["-a"],
			timeoutMs: 5000,
			maxOutputBytes: 65536,
		};
		expect(GuestExecRequest.parse(minimal)).toEqual(minimal);
		const full = { ...minimal, env: { LANG: "C" }, stdin: "x" };
		expect(GuestExecRequest.parse(full)).toEqual(full);
	});

	test("refuses an empty path, a zero timeout and a fractional output cap", () => {
		const base = {
			path: "/bin/true",
			args: [],
			timeoutMs: 1000,
			maxOutputBytes: 1024,
		};
		expect(GuestExecRequest.safeParse({ ...base, path: "" }).success).toBe(
			false,
		);
		expect(GuestExecRequest.safeParse({ ...base, timeoutMs: 0 }).success).toBe(
			false,
		);
		expect(
			GuestExecRequest.safeParse({ ...base, maxOutputBytes: 10.5 }).success,
		).toBe(false);
	});

	test("refuses a request without arguments", () => {
		expect(
			GuestExecRequest.safeParse({
				path: "/bin/true",
				timeoutMs: 1000,
				maxOutputBytes: 1024,
			}).success,
		).toBe(false);
	});
});

describe("GuestExecResult", () => {
	test("parses a result", () => {
		const result = {
			exitCode: 0,
			stdout: "ok\n",
			stderr: "",
			truncated: false,
		};
		expect(GuestExecResult.parse(result)).toEqual(result);
	});

	test("refuses a result without the truncated flag", () => {
		expect(
			GuestExecResult.safeParse({ exitCode: 0, stdout: "", stderr: "" })
				.success,
		).toBe(false);
	});
});
