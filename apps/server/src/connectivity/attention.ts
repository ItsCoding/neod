import type { AttentionItem, ConnectivityStatus } from "@neo/shared";

/** The NAS is slow when the typical answer of its last few checks takes longer than this. */
export const NAS_SLOW_MS = 500;
const MINIMUM_SAMPLES = 3;

const median = (values: number[]): number | null => {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2
		? (sorted[mid] as number)
		: ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};

/**
 * What the monitor adds to Home's attention list: no internet (error), the Cloudflare tunnel not connected (warn: the Cloudflare
 * service has its own item from the API's side), a NAS that answers slowly (warn). Everything else the monitor knows is shown in
 * the Connectivity tab only. `recentNasMs` are the latencies of the NAS target's last checks that answered.
 */
export function connectivityAttention(
	status: ConnectivityStatus,
	recentNasMs: number[],
	href: string,
): AttentionItem[] {
	const items: AttentionItem[] = [];
	const { internet } = status;
	if (internet.state === "down") {
		const router = status.targets.find((t) => t.builtin === "gateway");
		const routerWords =
			router?.state === "down"
				? " The router does not answer either: check the router and the cable."
				: router?.state === "up"
					? " The router answers, so the trouble is beyond it."
					: "";
		items.push({
			id: "connectivity-internet-down",
			level: "error",
			title: "No internet connection",
			detail: `${internet.up} of ${internet.total} internet checks answer (${internet.quorum} are needed).${routerWords}`,
			href,
		});
	}
	const tunnel = status.targets.find((t) => t.builtin === "tunnel");
	if (tunnel?.enabled && tunnel.state === "down")
		items.push({
			id: "connectivity-tunnel-down",
			level: "warn",
			title: "The Cloudflare tunnel is not connected",
			detail: `${tunnel.detail ?? "cloudflared does not answer"}. Public names are unreachable meanwhile.`,
			href,
		});
	const nas = status.targets.find((t) => t.builtin === "nas");
	if (
		nas?.enabled &&
		nas.state === "up" &&
		recentNasMs.length >= MINIMUM_SAMPLES
	) {
		const typical = median(recentNasMs);
		if (typical !== null && typical > NAS_SLOW_MS)
			items.push({
				id: "connectivity-nas-slow",
				level: "warn",
				title: "The NAS is slow to answer",
				detail: `Its last ${recentNasMs.length} checks took ${Math.round(typical)} ms typically (under ${NAS_SLOW_MS} ms is normal). Shares may feel slow.`,
				href,
			});
	}
	return items;
}
