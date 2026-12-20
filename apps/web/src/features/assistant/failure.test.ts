import { describe, expect, it } from "vitest";
import { failureNotice, lastFailure } from "./failure";

describe("the stored failure of a run", () => {
	it("draws the fixed message, never the cause text", () => {
		const notice = failureNotice({
			type: "error",
			reason: "model-error",
			message:
				"The model call failed. Try again; if it keeps failing, check the API key in the settings.",
			text: "401 invalid x-api-key sk-ant-SECRET",
		});
		expect(notice).toBe(
			"The model call failed. Try again; if it keeps failing, check the API key in the settings.",
		);
		expect(notice).not.toContain("SECRET");
	});

	it("draws the server's fixed sentence for a request that grew too large, not the cause text", () => {
		const message =
			"This chat has too many screenshots or files to continue. Start a new chat.";
		expect(
			failureNotice({
				type: "error",
				reason: "request-too-large",
				message,
				text: "request body of 41 MB over the bound",
			}),
		).toBe(message);
	});

	it("falls back to one sentence when there is no message, and never to the text", () => {
		expect(
			failureNotice({ type: "error", reason: "step-limit", text: "secret" }),
		).toBe("The run failed.");
		expect(failureNotice({ type: "error", message: "  " })).toBe(
			"The run failed.",
		);
	});

	it("draws the sentence of a refused run like any other reason: the page reads `message`, not the reason", () => {
		const message =
			"The model declined to continue. Rephrase your request or start a new chat.";
		expect(
			failureNotice({ type: "error", reason: "model-refused", message }),
		).toBe(message);
		expect(
			lastFailure([
				{
					parts: [
						{ type: "text", text: "" },
						{ type: "error", reason: "model-refused", message, text: "" },
					],
				},
			]),
		).toBe(message);
	});

	it("is nothing for any other part", () => {
		expect(failureNotice({ type: "text", text: "hi" })).toBeNull();
		expect(failureNotice({ type: "data-step-limit", data: {} })).toBeNull();
	});

	it("finds the failure of the last message only, so an old failure is not shown after the chat moved on", () => {
		const failed = {
			parts: [
				{ type: "text", text: "" },
				{ type: "error", reason: "output-limit", message: "Cut off." },
			],
		};
		expect(lastFailure([{ parts: [] }, failed])).toBe("Cut off.");
		expect(
			lastFailure([failed, { parts: [{ type: "text", text: "x" }] }]),
		).toBe(null);
		expect(lastFailure([])).toBeNull();
	});
});
