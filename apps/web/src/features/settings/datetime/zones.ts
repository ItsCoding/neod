// Time zones in the browser: what it calls them, their offset, and the time there. The host's list is the truth; a browser
// may know the same zone by an older name (Asia/Calcutta for Asia/Kolkata).

import {
	canonicalZone,
	deviceTimeZone,
	formatZoneClock,
	formatZoneDateTime,
	isZone,
	zoneOffsetName,
} from "@/lib/format";

export const sameZone = (a: string, b: string): boolean =>
	a === b || canonicalZone(a) === canonicalZone(b);

/** The host's name for the zone of this device, or null. */
export function deviceZoneIn(
	device: string,
	zones: readonly string[],
): string | null {
	if (!device) return null;
	if (zones.includes(device)) return device;
	return zones.find((zone) => sameZone(zone, device)) ?? null;
}

export const browserZone = (): string => deviceTimeZone() ?? "";

/** `zone` where the browser knows it, else UTC, so that a time can always be written. */
const usable = (zone: string): string => (isZone(zone) ? zone : "UTC");

/** "UTC+1", "UTC-3:30", "UTC"; empty for a zone the browser does not know. */
export function offsetLabel(zone: string, at: number): string {
	if (!isZone(zone)) return "";
	const offset = zoneOffsetName(at, zone)
		.replace(/^(GMT|UTC)/, "")
		.replace("−", "-");
	return offset === "" || offset === "+0" ? "UTC" : `UTC${offset}`;
}

/** "Fri 18 Dec 2026, 14:05" while dates and times are "Automatic". */
export const zoneDate = (zone: string, at: number): string =>
	formatZoneDateTime(at, usable(zone));

/** "14:05:09". */
export const zoneTime = (zone: string, at: number): string =>
	formatZoneClock(at, usable(zone));

/** How far this device's clock is from the host's, from the device's side: `ms` = device minus host. */
export function apartText(ms: number): string {
	const seconds = Math.round(Math.abs(ms) / 1000);
	if (seconds <= 1) return "1 s apart at most";
	const way = ms > 0 ? "ahead" : "behind";
	if (seconds < 60) return `${seconds} s ${way}`;
	if (seconds < 3600)
		return `${Math.floor(seconds / 60)} min ${seconds % 60} s ${way}`;
	if (seconds < 2 * 86_400)
		return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min ${way}`;
	return `${Math.floor(seconds / 86_400)} days ${way}`;
}
