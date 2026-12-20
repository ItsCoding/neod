import type { Network } from "./network.js";

/**
 * The request header the e2e specs use to move a browser between networks on the mock host. Only a server started with
 * `NEO_HOST=mock` and `NEO_MOCK_NETWORK_HEADER=1` reads it (`AppConfig.mockNetworkHeader`); the real server never does, and no
 * installed host sets that variable.
 */
export const MOCK_NETWORK_HEADER = "x-neo-mock-network";

/** The network the header names, or undefined for anything that is not exactly one of the three. */
export function mockNetworkOf(
	value: string | string[] | undefined,
): Network | undefined {
	return value === "lan" || value === "tailscale" || value === "internet"
		? value
		: undefined;
}
