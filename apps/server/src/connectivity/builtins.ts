import type { BuiltinKey } from "@neo/shared";
import { fail, off, ok, type ProbeResult, type Prober } from "./probes.js";

// The built-in checks: things neo knows about itself and does not need a probe address for. Each one answers `off` when the
// thing is not set up on this host (no tunnel, no Tailscale, no NAS share), which is neither up nor an outage.

/** The NFS port of a NAS: a TCP connect to it is the "NFS latency" of the spec without touching a share's files. */
export const NFS_PORT = 2049;

export interface BuiltinDeps {
	/** The default route's gateway, null when there is none. */
	router: () => Promise<string | null>;
	/** cloudflared's state; null when no tunnel is set up on this host. */
	tunnel: () => Promise<{ active: boolean; ready: boolean } | null>;
	tailscale: () => Promise<{ installed: boolean; backend: string }>;
	/** The servers of the configured NAS shares and the names of the shares whose mount is stalled. */
	nas: () => Promise<{ servers: string[]; stalled: string[] }>;
	prober: Pick<Prober, "icmp" | "tcpReach">;
}

export async function builtinProbe(
	key: BuiltinKey,
	timeoutMs: number,
	d: BuiltinDeps,
): Promise<ProbeResult> {
	switch (key) {
		case "gateway": {
			const router = await d.router();
			if (!router) return fail("unreachable", "This host has no default route");
			return d.prober.icmp(router, timeoutMs);
		}
		case "tunnel": {
			const state = await d.tunnel();
			if (!state) return off("No Cloudflare tunnel is set up");
			if (!state.active)
				return fail("unreachable", "The tunnel service is stopped");
			return state.ready
				? ok(null)
				: fail("unreachable", "cloudflared is running but not connected");
		}
		case "tailscale": {
			const status = await d.tailscale();
			if (!status.installed) return off("Tailscale is not installed");
			switch (status.backend) {
				case "running":
					return ok(null);
				case "needs-login":
					return fail("unreachable", "Tailscale needs a login");
				case "stopped":
					return fail("unreachable", "Tailscale is stopped");
				case "starting":
					return fail("unreachable", "Tailscale is starting");
				default:
					return fail("unreachable", "The Tailscale daemon is not answering");
			}
		}
		case "nas": {
			const { servers, stalled } = await d.nas();
			if (servers.length === 0) return off("No NAS share is set up");
			const unique = [...new Set(servers)];
			const reached = await Promise.all(
				unique.map((server) => d.prober.tcpReach(server, NFS_PORT, timeoutMs)),
			);
			const firstDown = reached.findIndex((r) => r.outcome !== "ok");
			if (firstDown !== -1)
				return fail(
					reached[firstDown]?.error ?? "unreachable",
					unique.length === 1
						? "The NAS does not answer"
						: `${unique[firstDown]} does not answer`,
				);
			if (stalled.length > 0)
				return fail(
					"timeout",
					stalled.length === 1
						? `The share ${stalled[0]} is stalled`
						: `${stalled.length} shares are stalled`,
				);
			return ok(Math.max(...reached.map((r) => r.latencyMs ?? 0)));
		}
	}
}
