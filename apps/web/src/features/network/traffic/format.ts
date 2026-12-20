// Numbers and times of the Network tab, in the style of the mock: counts as 1.2k.
import { formatBytes, formatTime } from "@/lib/format";

/** `1.2 GB`, `54 MB`, `0 B`: the one byte formatter (`lib/format`, decimal units). */
export const fmtBytes = formatBytes;

/** `950`, `1.2k`, `12k`. */
export function fmtCount(n: number): string {
	if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(Math.round(n));
}

/** `now`, `5 min ago`, `3 h ago`, `2 d ago`, `4 mo ago`. */
export function fmtAgo(ts: number, now: number): string {
	const minutes = Math.max(0, (now - ts) / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${Math.round(minutes)} min ago`;
	if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
	if (minutes < 43_200) return `${Math.round(minutes / 1440)} d ago`;
	return `${Math.round(minutes / 43_200)} mo ago`;
}

/** `14:03:12` in the browser's time zone, written the way its locale writes a time (`lib/format`). */
export const fmtClock = (ts: number): string => formatTime(ts, undefined, true);

/** `14:03` in the browser's time zone, written the way its locale writes a time (`lib/format`). */
export const fmtMinute = (ts: number): string => formatTime(ts);

/** `14:02–14:03` for a lossy window. */
export function fmtWindow(from: number, to: number): string {
	return `${fmtMinute(from)}–${fmtMinute(to)}`;
}

/** The text of a name source chip: `DNS`, `TLS`, `rDNS`, `Tailscale`, `neo`, `IP`. */
export const SOURCE_LABEL = {
	dns: "DNS",
	tls: "TLS",
	rdns: "rDNS",
	tailscale: "Tailscale",
	local: "neod",
	ip: "IP",
} as const;

/** What the name source means, for the expanded row (the mock's "why this name"). */
export const SOURCE_WHY = {
	dns: "DNS: neod saw the lookup that came right before the connection.",
	tls: "TLS: read from the server name the client sent in its handshake.",
	rdns: "rDNS: a reverse lookup of the IP. It can name the host company, not the service.",
	tailscale: "Tailscale peer, named exactly as in your tailnet.",
	local:
		"neod's own knowledge: a container, a route of the gateway or a service of this host.",
	ip: "No name known for this IP. Nothing resolved it, and its reverse lookup is empty.",
} as const;

/** The two-letter country code as a name, in the browser's language (`DE` becomes Germany); the code itself when unknown. */
export function countryName(code: string | null | undefined): string {
	if (!code) return "";
	try {
		return (
			new Intl.DisplayNames(undefined, { type: "region" }).of(code) ?? code
		);
	} catch {
		return code;
	}
}
