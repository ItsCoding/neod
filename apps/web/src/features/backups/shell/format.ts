import { timeAgo } from "@/features/settings/format";
import {
	formatBytes,
	formatDateTime,
	formatShortDateTime,
	formatTime,
} from "@/lib/format";
import { useHostInfo } from "@/lib/host";

export { formatBytes, formatDateTime, formatTime, timeAgo };

/** The host's time zone once it is known (days and times are read in it, not in the browser's). */
export function useZone(): string | undefined {
	return useHostInfo().data?.timeZone;
}

/** "in 3 hours" or "16 Dec 02:30" for the next planned run. */
export function whenWords(
	at: number,
	now: number,
	zone: string | undefined,
): string {
	const hours = (at - now) / 3_600_000;
	if (hours < 0) return "now";
	if (hours < 12) return timeAgo(at, now);
	return formatShortDateTime(at, zone);
}
