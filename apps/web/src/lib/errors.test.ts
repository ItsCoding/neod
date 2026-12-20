import { CONFIRM_MESSAGE, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	confirmRequiredError,
	transportRefusedError,
	trpcError,
} from "@/test/errors";
import {
	errorText,
	isConfirmCancelled,
	isConfirmRequired,
	isTransportRefused,
	shouldRetry,
} from "./errors";

describe("refusal checks", () => {
	it("recognise the two shared FORBIDDEN messages", () => {
		expect(isConfirmRequired(confirmRequiredError())).toBe(true);
		expect(isTransportRefused(transportRefusedError())).toBe(true);
	});

	it("tell the two refusals apart", () => {
		expect(isTransportRefused(confirmRequiredError())).toBe(false);
		expect(isConfirmRequired(transportRefusedError())).toBe(false);
	});

	it("need the exact message, not a message that only mentions the same words", () => {
		expect(
			isConfirmRequired(trpcError(`${CONFIRM_MESSAGE}.`, "FORBIDDEN")),
		).toBe(false);
		expect(
			isTransportRefused(
				trpcError(`${TRANSPORT_REFUSED_MESSAGE} now`, "FORBIDDEN"),
			),
		).toBe(false);
		expect(
			isTransportRefused(trpcError("Use https or tailscale", "FORBIDDEN")),
		).toBe(false);
	});

	it("need FORBIDDEN as the server's code", () => {
		expect(
			isConfirmRequired(trpcError(CONFIRM_MESSAGE, "UNAUTHENTICATED")),
		).toBe(false);
	});
});

describe("errorText", () => {
	it("is the message of an error, else the fallback", () => {
		expect(errorText(new Error("The disk is full."))).toBe("The disk is full.");
		expect(errorText(new Error(""), "Could not save.")).toBe("Could not save.");
		expect(errorText("boom")).toBe("Something went wrong.");
		expect(errorText(undefined, "Try again.")).toBe("Try again.");
	});
});

describe("shouldRetry (the query retry function, rule 4)", () => {
	it.each([
		"UNAUTHORIZED",
		"FORBIDDEN",
		"NOT_FOUND",
		"BAD_REQUEST",
		"SERVICE_UNAVAILABLE",
	])("never retries a %s answer", (code) => {
		const error = trpcError("No.", "X", code);
		expect(shouldRetry(0, error)).toBe(false);
	});

	it("never retries an error that carries a 4xx HTTP status (a REST helper)", () => {
		for (const status of [403, 404]) {
			const error = Object.assign(new Error("No."), { status });
			expect(shouldRetry(0, error)).toBe(false);
		}
		const server = Object.assign(new Error("Boom"), { status: 502 });
		expect(shouldRetry(0, server)).toBe(true);
	});

	it("retries a network error once", () => {
		const network = new TypeError("Failed to fetch");
		expect(shouldRetry(0, network)).toBe(true);
		expect(shouldRetry(1, network)).toBe(false);
	});

	it("retries a server error without a client code once", () => {
		const error = trpcError("Boom", "X", "INTERNAL_SERVER_ERROR");
		expect(shouldRetry(0, error)).toBe(true);
		expect(shouldRetry(1, error)).toBe(false);
	});
});

describe("isConfirmCancelled", () => {
	it("matches the cancelled password confirmation by name", () => {
		const cancelled = Object.assign(new Error("cancelled"), {
			name: "ConfirmCancelledError",
		});
		expect(isConfirmCancelled(cancelled)).toBe(true);
		expect(isConfirmCancelled(new Error("cancelled"))).toBe(false);
	});
});
