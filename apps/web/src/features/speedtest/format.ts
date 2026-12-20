// Number and time words of the Speed tab: plain sentences, numbers with units ("143 Mbps", "37.7 ms"), a dash for no value.
import { formatBytes, formatShortDateTime, formatTime } from "@/lib/format";

const DASH = "—";

/** One decimal, without a trailing ".0". */
const trimmed = (n: number, decimals = 1): string => {
	const f = 10 ** decimals;
	return String(Math.round(n * f) / f);
};

/** "143 Mbps", "24.5 Mbps", "0.8 Mbps"; a dash without a value. Three digits are enough above 100. */
export function formatMbps(bps: number | null | undefined): string {
	if (bps === null || bps === undefined || !Number.isFinite(bps)) return DASH;
	const mbps = bps / 1e6;
	return mbps >= 99.95 ? `${Math.round(mbps)} Mbps` : `${trimmed(mbps)} Mbps`;
}

/** "37.7 ms", "209 ms"; a dash without a value. */
export function formatMs(ms: number | null | undefined): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return DASH;
	return ms >= 99.95 ? `${Math.round(ms)} ms` : `${trimmed(ms)} ms`;
}

/** Packet loss of 0..1 as "0 %", "1.5 %"; a dash without a value. */
export function formatLoss(loss: number | null | undefined): string {
	if (loss === null || loss === undefined || !Number.isFinite(loss))
		return DASH;
	return `${trimmed(loss * 100)} %`;
}

/** "200 MB", "24 GB", "1.5 GB" (decimal units, like the line speeds); a dash without a value. */
export { formatBytes };

const plural = (n: number, one: string, many: string) =>
	n === 1 ? one : `${n} ${many}`;

/** "every 6 hours", "every 15 minutes", "every 2 days", "every hour"; "Off" for null. */
export function formatInterval(minutes: number | null | undefined): string {
	if (minutes === null || minutes === undefined) return "Off";
	if (minutes % 1440 === 0)
		return `every ${plural(minutes / 1440, "day", "days")}`;
	if (minutes % 60 === 0)
		return `every ${plural(minutes / 60, "hour", "hours")}`;
	return `every ${plural(minutes, "minute", "minutes")}`;
}

/** Great-circle distance in km between two points (haversine), rounded. */
export function distanceKm(
	a: { lat: number; lon: number },
	b: { lat: number; lon: number },
): number {
	const rad = Math.PI / 180;
	const dLat = (b.lat - a.lat) * rad;
	const dLon = (b.lon - a.lon) * rad;
	const h =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
	return Math.round(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h))));
}

/** The value at `p` percent (0 to 100) by linear interpolation; null for an empty list. */
export function percentile(xs: readonly number[], p: number): number | null {
	const sorted = xs.filter(Number.isFinite).sort((a, b) => a - b);
	if (sorted.length === 0) return null;
	const idx = ((sorted.length - 1) * p) / 100;
	const lo = Math.floor(idx);
	const hi = Math.ceil(idx);
	const a = sorted[lo] as number;
	const b = sorted[hi] as number;
	return lo === hi ? a : a + (b - a) * (idx - lo);
}

/** "14:00" today, "28 Nov 14:00" on another day. */
export function clockText(at: number, now: number = Date.now()): string {
	return new Date(at).toDateString() === new Date(now).toDateString()
		? formatTime(at)
		: formatShortDateTime(at);
}

/** "AS64500" for "64500" and for "AS64500"; null stays null. */
export function asnText(asn: string | null): string | null {
	if (!asn) return null;
	return /^as/i.test(asn) ? `AS${asn.slice(2)}` : `AS${asn}`;
}
