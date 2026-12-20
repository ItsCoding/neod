import type { ConnectivityStatus, TargetStatus } from "@neo/shared";

const none = { h24: null, d7: null, d30: null };

export const target = (
	over: Partial<TargetStatus> & { id: string },
): TargetStatus => ({
	name: over.id,
	kind: "icmp",
	group: "internet",
	builtin: null,
	enabled: true,
	state: "up",
	since: 1_000,
	latencyMs: 9,
	via: null,
	detail: null,
	checkedAt: 2_000,
	failures: 0,
	uptime: { h24: 1, d7: 0.9993, d30: 0.998 },
	p50Ms: 9,
	p95Ms: 15,
	...over,
});

/** A healthy host: three internet checks up, the router up, the tunnel and Tailscale up, no NAS share. */
export function status(
	over: Partial<ConnectivityStatus> = {},
): ConnectivityStatus {
	return {
		internet: {
			state: "up",
			since: 1_000,
			quorum: 2,
			up: 3,
			total: 3,
			uptime: { h24: 1, d7: 0.9993, d30: 0.998 },
		},
		targets: [
			target({ id: "default-cloudflare", name: "Cloudflare 1.1.1.1" }),
			target({ id: "default-google", name: "Google 8.8.8.8", latencyMs: 12 }),
			target({ id: "default-quad9", name: "Quad9 9.9.9.9", latencyMs: 15 }),
			target({
				id: "default-gateway",
				name: "Router",
				kind: "builtin",
				group: "network",
				builtin: "gateway",
				latencyMs: 1.2,
			}),
			target({
				id: "default-tunnel",
				name: "Cloudflare tunnel",
				kind: "builtin",
				group: "service",
				builtin: "tunnel",
				latencyMs: null,
			}),
			target({
				id: "default-tailscale",
				name: "Tailscale",
				kind: "builtin",
				group: "service",
				builtin: "tailscale",
				latencyMs: null,
			}),
			target({
				id: "default-nas",
				name: "NAS",
				kind: "builtin",
				group: "service",
				builtin: "nas",
				state: "off",
				latencyMs: null,
				detail: "No NAS share is set up",
				uptime: none,
				p50Ms: null,
				p95Ms: null,
			}),
		],
		checkedAt: 2_000,
		...over,
	};
}

/** The stored targets that go with `status()`. */
export const stored = [
	["default-cloudflare", "Cloudflare 1.1.1.1", "icmp", "internet", "1.1.1.1"],
	["default-google", "Google 8.8.8.8", "icmp", "internet", "8.8.8.8"],
	["default-quad9", "Quad9 9.9.9.9", "icmp", "internet", "9.9.9.9"],
].map(([id, name, kind, group, host], position) => ({
	id: id as string,
	position,
	name: name as string,
	kind: kind as "icmp",
	group: group as "internet",
	host: host as string,
	port: null,
	url: null,
	expectStatus: null,
	query: null,
	builtin: null,
	intervalSec: 30,
	timeoutMs: 3000,
	threshold: 3,
	enabled: true,
	isDefault: true,
}));
