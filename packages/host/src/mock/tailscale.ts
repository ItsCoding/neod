import type { TailscaleStatus } from "@neo/shared";
import type { TailscaleDriver } from "../ports.js";

/** What the mock reports: a running node in the tailnet of the click dummy. */
export const MOCK_TAILSCALE: TailscaleStatus = {
	installed: true,
	backend: "running",
	ipv4: "100.64.0.7",
	ipv6: "fd7a:115c:a1e0::7",
	dnsName: "neo.example-tailnet.ts.net",
	tailnet: "example-tailnet.ts.net",
	authUrl: null,
	health: [],
	version: "1.78.1",
	// The click dummy shows the owner's usual case: a peer advertises the VMs' subnet and the host does not accept it yet.
	acceptRoutes: false,
	advertisedByPeers: [
		{
			peer: "reverse-proxy",
			routes: [{ cidr: "10.10.0.0/24", overlaps: [] }],
		},
	],
	advertised: [],
	advertisedKnown: true,
	advertisedOther: [],
	advertisedExitNode: false,
	lanCidr: null,
	peers: [
		{ name: "reverse-proxy.example-tailnet.ts.net", ips: ["100.101.102.103"] },
		{
			name: "phone.example-tailnet.ts.net",
			ips: ["100.101.102.104", "fd7a:115c:a1e0::4"],
		},
	],
};

/**
 * The routes the mock NUC advertises. The mock helper writes them (`tailscale.routes.set`), the mock Tailscale reports
 * them: one store, shared by the two in the mock host.
 */
export interface MockAdvertisedRoutes {
	get(): string[];
	set(routes: string[]): void;
}

export function createMockAdvertisedRoutes(
	initial: string[] = [],
): MockAdvertisedRoutes {
	let routes = [...initial];
	return {
		get: () => [...routes],
		set(next) {
			routes = [...next];
		},
	};
}

export function createMockTailscale(
	opts: {
		status?: Partial<TailscaleStatus>;
		routes?: MockAdvertisedRoutes;
	} = {},
): TailscaleDriver {
	return {
		async status() {
			const base = { ...MOCK_TAILSCALE, ...opts.status };
			if (opts.routes === undefined || opts.status?.advertised !== undefined)
				return base;
			// Every route is approved, except the /28 ones: the click dummy shows both states.
			return {
				...base,
				advertised: opts.routes.get().map((cidr) => ({
					cidr,
					approved: !cidr.endsWith("/28"),
					problem: null,
				})),
			};
		},
	};
}
