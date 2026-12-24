import type { AppRouter } from "@neo/server";
import { CONFIRM_MESSAGE, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { TRPCClientError } from "@trpc/client";

/** The server's error code (`data.neoCode`) of a failed call, if it sent one. */
export function neoCode(error: unknown) {
	return error instanceof TRPCClientError
		? (error as TRPCClientError<AppRouter>).data?.neoCode
		: undefined;
}

/** neod said no by itself, without trying another computer (`data.neodOwn`). */
export function isNeodOwn(error: unknown): boolean {
	return (
		error instanceof TRPCClientError &&
		(error as TRPCClientError<AppRouter>).data?.neodOwn === true
	);
}

const forbiddenMessage = (error: unknown) =>
	neoCode(error) === "FORBIDDEN" && error instanceof Error
		? error.message
		: undefined;

/** The server wants the password (and code) confirmed before it runs a critical call: set up 2FA, save the access policy, create an API token (FORBIDDEN, `CONFIRM_MESSAGE`). */
export function isConfirmRequired(error: unknown) {
	return forbiddenMessage(error) === CONFIRM_MESSAGE;
}

/** The server refused the connection itself: plain HTTP outside loopback and Tailscale (FORBIDDEN, `TRANSPORT_REFUSED_MESSAGE`). */
export function isTransportRefused(error: unknown) {
	return forbiddenMessage(error) === TRANSPORT_REFUSED_MESSAGE;
}

/** The server's message of a failed call, else `fallback`. The one helper behind every error toast and inline error. */
export function errorText(error: unknown, fallback = "Something went wrong.") {
	return error instanceof Error && error.message ? error.message : fallback;
}

/** tRPC codes of a call the server answered itself: asking again gives the same answer. */
const CLIENT_CODES = new Set([
	"UNAUTHORIZED",
	"FORBIDDEN",
	"NOT_FOUND",
	"BAD_REQUEST",
	"CONFLICT",
	"PRECONDITION_FAILED",
	"PAYLOAD_TOO_LARGE",
	"UNPROCESSABLE_CONTENT",
	"SERVICE_UNAVAILABLE",
]);

/** The tRPC error code (`data.code`) of a failed call, if the server answered it. */
export function trpcCode(error: unknown) {
	return error instanceof TRPCClientError
		? ((error as TRPCClientError<AppRouter>).data?.code as string | undefined)
		: undefined;
}

/**
 * The query `retry` function (design rule 4): no retry when the server answered with a client code (including 503, which
 * the neo server uses for "not set up"), one retry for anything else (network errors).
 */
export function shouldRetry(failureCount: number, error: unknown) {
	const code = trpcCode(error);
	if (code && CLIENT_CODES.has(code)) return false;
	// A REST helper's error that carries the HTTP status (a 404 or 403 from the Files API) was answered: asking again changes nothing.
	const status = (error as { status?: unknown } | null)?.status;
	if (typeof status === "number" && status >= 400 && status < 500) return false;
	return failureCount < 1;
}

/**
 * The owner closed the password confirmation (`ConfirmCancelledError` of `features/auth/ConfirmDialog`): their choice, not a failure.
 * Matched by name so that the shared components need not import the auth feature.
 */
export function isConfirmCancelled(error: unknown) {
	return error instanceof Error && error.name === "ConfirmCancelledError";
}
