import { CONFIRM_MESSAGE, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { TRPCClientError } from "@trpc/client";

/** A failed tRPC call carrying the server's `neoCode`, as the browser client sees it. */
export function trpcError(message: string, neoCode: string, code?: string) {
	return new TRPCClientError(message, {
		result: { error: { message, code: -32600, data: { neoCode, code } } },
	} as unknown as ConstructorParameters<typeof TRPCClientError>[1]);
}

/** What the server says to a critical call that has not been confirmed (FORBIDDEN, `CONFIRM_MESSAGE`). */
export const confirmRequiredError = () =>
	trpcError(CONFIRM_MESSAGE, "FORBIDDEN");

/** What the server says to a terminal call over a refused transport (plain HTTP outside loopback and Tailscale). */
export const transportRefusedError = () =>
	trpcError(TRANSPORT_REFUSED_MESSAGE, "FORBIDDEN");
