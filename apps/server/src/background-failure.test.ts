import { describe, expect, test } from "vitest";
import { logBackgroundFailure } from "./background-failure.js";

function capture() {
	const calls: { fields: Record<string, unknown>; message: string }[] = [];
	return {
		calls,
		log: {
			error: (fields: Record<string, unknown>, message: string) =>
				void calls.push({ fields, message }),
		},
	};
}

describe("logBackgroundFailure", () => {
	test("logs the class and the message of an error", () => {
		const { log, calls } = capture();
		logBackgroundFailure(log, "git poll failed", new TypeError("fetch failed"));
		expect(calls).toEqual([
			{
				fields: { name: "TypeError", message: "fetch failed" },
				message: "git poll failed",
			},
		]);
	});

	test("redacts a secret in the message, cuts it short and leaves out the stack", () => {
		const { log, calls } = capture();
		const error = new Error(
			`clone https://user:hunter2@git.example/x.git failed, token=abcd1234efgh ${"x".repeat(900)}`,
		);
		logBackgroundFailure(log, "reconcile failed", error);
		const logged = JSON.stringify(calls);
		expect(logged).not.toContain("hunter2");
		expect(logged).not.toContain("abcd1234efgh");
		expect(logged).not.toContain("stack");
		expect(String(calls[0]?.fields.message).length).toBeLessThanOrEqual(500);
		expect(calls[0]?.fields.message).toContain("git.example");
	});

	test("a compound key name and a token as the whole userinfo are redacted too", () => {
		const { log, calls } = capture();
		logBackgroundFailure(
			log,
			"poll failed",
			new Error(
				"GET https://ghp_abcdef123456@github.com/x.git failed: access_token=abcd1234efgh client_secret=s3cr3tvalue",
			),
		);
		const logged = JSON.stringify(calls);
		for (const secret of ["ghp_abcdef123456", "abcd1234efgh", "s3cr3tvalue"])
			expect(logged).not.toContain(secret);
		expect(logged).toContain("github.com");
	});

	test("something that is not an error is logged as unknown, without a message", () => {
		const { log, calls } = capture();
		logBackgroundFailure(
			log,
			"sample failed",
			"just a string password=abc12345",
		);
		expect(calls[0]?.fields).toEqual({ name: "unknown" });
	});
});
