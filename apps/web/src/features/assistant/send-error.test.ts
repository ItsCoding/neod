import { describe, expect, it } from "vitest";
import { describeSendError } from "./send-error";

// The AI SDK's transport throws an error whose message is the response body, verbatim. The owner must never read raw JSON: each
// refusal of the send route has a sentence of its own.

const refusal = (status: number, code: string, message = "server words") => {
	const body = JSON.stringify({ error: { code, message } });
	return Object.assign(new Error(body), {
		statusCode: status,
		responseBody: body,
	});
};

describe("a refused send", () => {
	it("explains every code of the send route in its own words, never as JSON", () => {
		const cases: [number, string, RegExp][] = [
			[412, "no_key", /API key.*settings/i],
			[409, "slot_busy", /another chat is running/i],
			[409, "chat_busy", /already answering/i],
			[409, "run_stopping", /still stopping/i],
			[400, "bad_attachment", /file/i],
			[400, "invalid", /not accept/i],
			[401, "unauthorized", /sign in/i],
			[403, "csrf", /reload/i],
			[403, "forbidden", /refused/i],
			[404, "not_enabled", /not turned on/i],
			[404, "not_found", /no longer exists/i],
			[409, "conflict", /cannot take a message/i],
			[502, "could_not_start", /could not start/i],
			[413, "request-too-large", /too many screenshots/i],
		];
		for (const [status, code, pattern] of cases) {
			const text = describeSendError(refusal(status, code, "server words"));
			expect(text, code).toMatch(pattern);
			expect(text, code).not.toContain("{");
			expect(text, code).not.toContain('"code"');
		}
	});

	it("says the too-large sentence exactly", () => {
		expect(describeSendError(refusal(413, "request-too-large"))).toBe(
			"This chat has too many screenshots or files to continue. Start a new chat.",
		);
		// the same sentence as a plain stream error
		expect(
			describeSendError(
				new Error(
					"This chat has too many screenshots or files to continue. Start a new chat.",
				),
			),
		).toBe(
			"This chat has too many screenshots or files to continue. Start a new chat.",
		);
	});

	it("keeps the server's reason for an invalid body and a conflict, as plain words", () => {
		expect(
			describeSendError(refusal(400, "invalid", "Too many files: at most 5.")),
		).toContain("Too many files: at most 5.");
		expect(
			describeSendError(refusal(409, "conflict", "The chat is being deleted.")),
		).toContain("The chat is being deleted.");
	});

	it("reads an error whose body is only in the message", () => {
		const body = JSON.stringify({ error: { code: "no_key", message: "x" } });
		expect(describeSendError(new Error(body))).toMatch(/API key/i);
	});

	it("maps the plain-string refusals of the layers before the route", () => {
		const plain = (status: number, text: string) =>
			Object.assign(new Error(JSON.stringify({ error: text })), {
				statusCode: status,
				responseBody: JSON.stringify({ error: text }),
			});
		expect(describeSendError(plain(403, "Forbidden"))).toMatch(/refused/i);
		expect(describeSendError(plain(421, "Misdirected request"))).toMatch(
			/address/i,
		);
	});

	it("says the connection was lost for a network failure, and gives a fallback for an unknown body", () => {
		expect(describeSendError(new TypeError("Failed to fetch"))).toMatch(
			/connection/i,
		);
		expect(
			describeSendError(new Error("<html>Bad gateway</html>")),
		).not.toMatch(/html/i);
		expect(
			describeSendError(
				Object.assign(new Error("<html>"), {
					statusCode: 502,
					responseBody: "<html>",
				}),
			),
		).toMatch(/502/);
		expect(describeSendError(undefined)).toMatch(/not sent/i);
		expect(
			describeSendError(new Error(JSON.stringify({ unexpected: true }))),
		).toMatch(/not sent/i);
	});
});
