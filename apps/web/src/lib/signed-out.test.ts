import { TRPCClientError } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { describe, expect, it, vi } from "vitest";
import { onSignedOut, signedOutLink } from "./signed-out";

const failure = (neoCode: string, message = "no") =>
	new TRPCClientError(message, {
		result: { error: { message, code: -32001, data: { neoCode } } },
	} as never);

/** Sends one call that fails with `error` through the link; resolves with what the caller sees. */
function call(path: string, error: unknown) {
	const link = signedOutLink({} as never);
	return new Promise((resolve) => {
		link({
			op: { path, type: "query", context: {} } as never,
			next: () =>
				observable((observer) => {
					observer.error(error as never);
				}),
		}).subscribe({ error: resolve });
	});
}

describe("signedOutLink", () => {
	it("tells the listeners when a call answers 401, and still fails the call", async () => {
		const heard = vi.fn();
		const stop = onSignedOut(heard);
		const error = failure(
			"UNAUTHENTICATED",
			"Sign in again: you are on LAN now.",
		);
		expect(await call("files.list", error)).toBe(error);
		expect(heard).toHaveBeenCalledWith("Sign in again: you are on LAN now.");
		stop();
	});

	it("also hears the heartbeat", async () => {
		const heard = vi.fn();
		const stop = onSignedOut(heard);
		await call("auth.ping", failure("UNAUTHENTICATED"));
		expect(heard).toHaveBeenCalledTimes(1);
		stop();
	});

	it("is quiet for the sign-in calls (a wrong challenge is not a session that ended)", async () => {
		const heard = vi.fn();
		const stop = onSignedOut(heard);
		for (const path of [
			"auth.login",
			"auth.loginTotp",
			"auth.passkeyOptions",
			"auth.loginPasskey",
			"auth.approval",
		])
			await call(path, failure("UNAUTHENTICATED"));
		expect(heard).not.toHaveBeenCalled();
		stop();
	});

	it("is quiet for any other failure", async () => {
		const heard = vi.fn();
		const stop = onSignedOut(heard);
		await call("files.list", failure("FORBIDDEN"));
		await call("files.list", new Error("down"));
		expect(heard).not.toHaveBeenCalled();
		stop();
	});

	it("stops talking to a listener that took itself down", async () => {
		const heard = vi.fn();
		onSignedOut(heard)();
		await call("files.list", failure("UNAUTHENTICATED"));
		expect(heard).not.toHaveBeenCalled();
	});
});
