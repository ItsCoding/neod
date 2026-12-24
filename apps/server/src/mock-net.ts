import type { GatewayNames } from "@neo/shared";
import { zoneOf } from "@neo/shared";
import type { UpstreamGet } from "./desktop/icon-resolve.js";
import type { QueryA } from "./dns/resolver.js";
import type { GatewayDeps } from "./gateway/service.js";

// The network seen by the mock host (`NEO_HOST=mock`, the e2e tests and development without a NUC): no TLS handshake, no
// DNS server and no router exist, so the pieces of the gateway and the private DNS that would ask the network get
// answers from here. Never used with the real host.

/** The mock host's LAN address and its router (`createMockAddresses`). */
export const MOCK_LAN = "192.168.1.20";
export const MOCK_ROUTER = "192.168.1.1";

const DAY = 86_400_000;

/**
 * Certificate probe and gateway request of the mock: a certificate "arrives" one second after the first look at a name,
 * issued by a mock CA for the wildcard of the zone.
 */
export function mockGatewayNet(
	clock: () => number,
): Pick<GatewayDeps, "probe" | "gatewayRequest" | "ownCheck"> {
	const firstSeen = new Map<string, number>();
	const wildcardOf = (host: string) =>
		`*.${host.split(".").slice(1).join(".")}`;
	return {
		async probe(_address, servername) {
			const now = clock();
			const first = firstSeen.get(servername) ?? now;
			firstSeen.set(servername, first);
			if (now - first < 1000) return null;
			return {
				issuer: "Mock CA",
				notAfter: now + 89 * DAY,
				sans: [wildcardOf(servername)],
			};
		},
		// the mock host has no gateway to shake hands with
		async ownCheck() {
			return "ok";
		},
		async gatewayRequest(_address, host) {
			return {
				status: 200,
				sans: [wildcardOf(host)],
				notAfter: clock() + 89 * DAY,
			};
		},
	};
}

/**
 * DNS of the mock: the instances answer the zone with their own address, the tailnet's resolver knows nothing of it (so
 * split DNS fails with its steps), the router does not forward the zone, public DNS has no record.
 */
export function mockQueryA(names: () => GatewayNames | null): QueryA {
	return async (server, name) => {
		const current = names();
		const zone = current ? zoneOf(current) : null;
		const inZone =
			zone !== null && (name === zone || name.endsWith(`.${zone}`));
		if (server === "100.64.0.7" || server === MOCK_LAN) {
			if (inZone) return { rcode: "NOERROR", addresses: [server] };
			// The Tailscale instance never forwards; the LAN instance forwards to its upstreams.
			return server === MOCK_LAN
				? { rcode: "NOERROR", addresses: ["93.184.216.34"] }
				: { rcode: "REFUSED", addresses: [] };
		}
		return { rcode: "NXDOMAIN", addresses: [] };
	};
}

/**
 * The apps' own icons in the mock host (milestone AI): no app answers at a mock route's address, so the dial that looks
 * for an icon is answered from here, and the Desktop shows both states. By the port of the route (so a test can choose):
 * port % 3 = 0 links an SVG icon from its page (3000), 1 has only a `/favicon.ico` (also an SVG here, 3001), 2 has none (the
 * globe stays).
 */
export const mockIconGet: UpstreamGet = async (target, path) => {
	let sum = 0;
	for (const ch of `${target.host}:${target.port}`)
		sum = (sum * 31 + ch.charCodeAt(0)) >>> 0;
	const bucket = target.port % 3;
	const hue = sum % 360;
	const icon = Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="hsl(${hue},62%,48%)"/><circle cx="32" cy="32" r="15" fill="none" stroke="#fff" stroke-width="6"/><circle cx="32" cy="32" r="5" fill="#fff"/></svg>`,
	);
	const answer = (status: number, type: string, body: Buffer) => ({
		status,
		headers: { "content-type": type },
		body,
		truncated: false,
	});
	if (path === "/")
		return answer(
			200,
			"text/html",
			Buffer.from(
				bucket === 0
					? '<html><head><link rel="icon" type="image/svg+xml" href="/static/icon.svg"></head></html>'
					: "<html><head><title>app</title></head></html>",
			),
		);
	if (path === "/static/icon.svg" && bucket === 0)
		return answer(200, "image/svg+xml", icon);
	if (path === "/favicon.ico" && bucket === 1)
		return answer(200, "image/x-icon", icon);
	return answer(404, "text/plain", Buffer.from("not found"));
};
