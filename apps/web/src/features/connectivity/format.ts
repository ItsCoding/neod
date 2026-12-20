import type {
	ConnectivityTarget,
	TargetGroup,
	TargetKind,
	TargetStatus,
} from "@neo/shared";
import type { StatusKind } from "@/components/ui/status-dot";

/** "12 ms", "1.4 s"; a dash when there is no number. */
export function latencyText(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) return "-";
	if (ms < 10) return `${Math.round(ms * 10) / 10} ms`;
	if (ms < 1000) return `${Math.round(ms)} ms`;
	return `${Math.round(ms / 100) / 10} s`;
}

/** "99.93 %"; exactly 100 only when nothing was lost; a dash without data. */
export function uptimeText(ratio: number | null | undefined): string {
	if (ratio === null || ratio === undefined) return "-";
	if (ratio >= 1) return "100 %";
	// rounded down: 99.999 must not read as 100
	return `${(Math.floor(ratio * 10_000) / 100).toFixed(2)} %`;
}

/** "42 s", "5 min", "2 h 10 min", "3 d 4 h". */
export function durationText(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		const rest = minutes % 60;
		return rest ? `${hours} h ${rest} min` : `${hours} h`;
	}
	const days = Math.floor(hours / 24);
	const rest = hours % 24;
	return rest ? `${days} d ${rest} h` : `${days} d`;
}

export const KIND_LABEL: Record<TargetKind, string> = {
	icmp: "Ping",
	tcp: "TCP port",
	https: "Web address",
	dns: "DNS lookup",
	builtin: "Built in",
};

export const GROUP_LABEL: Record<TargetGroup, string> = {
	internet: "Internet",
	network: "Network",
	service: "Services",
};

export function stateKind(t: Pick<TargetStatus, "state">): StatusKind {
	switch (t.state) {
		case "up":
			return "running";
		case "down":
			return "error";
		case "unknown":
			return "neutral";
		case "off":
			return "stopped";
	}
}

export function stateText(
	t: Pick<TargetStatus, "state" | "enabled" | "failures">,
): string {
	switch (t.state) {
		case "up":
			return "Up";
		case "down":
			return "Down";
		case "off":
			return t.enabled ? "Not set up here" : "Switched off";
		case "unknown":
			return t.failures > 0 ? "Not answering" : "Checking";
	}
}

/** What a target reaches, in a few words, for a list row. */
export function targetWhat(
	t: Pick<
		ConnectivityTarget,
		"kind" | "host" | "port" | "url" | "query" | "builtin"
	>,
): string {
	switch (t.kind) {
		case "icmp":
			return t.host ?? "";
		case "tcp":
			return `${t.host}:${t.port}`;
		case "https":
			return (t.url ?? "").replace(/^https:\/\//, "");
		case "dns":
			return t.host
				? `${t.query} asked at ${t.host}`
				: `${t.query} (this host's resolver)`;
		case "builtin":
			return (
				{
					gateway: "The router (default route)",
					tunnel: "The Cloudflare tunnel",
					tailscale: "Tailscale",
					nas: "The NAS (NFS port)",
				} as const
			)[t.builtin ?? "gateway"];
	}
}
