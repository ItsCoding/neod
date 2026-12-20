import type { DiskForecast } from "@neo/shared";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Less history than this and a line through it says nothing. */
export const MIN_FORECAST_HOURS = 6;
const MIN_POINTS = 12;
/** A disk that grows by less than this a day is not filling in any sense that matters. */
const NOISE_BYTES_PER_DAY = 1024 * 1024;
const MAX_YEARS_OUT = 10;

export interface UsedPoint {
	at: number;
	used: number;
}

/**
 * When a disk will be full if it keeps filling the way it has: a least-squares line through the used bytes of the last 7 days
 * (the caller passes only those), read forward from the newest value. No date with less than 6 hours of history, with a disk that
 * is flat, emptying or growing by less than 1 MiB a day, or one that would take over ten years.
 */
export function forecastFill(
	points: UsedPoint[],
	totalBytes: number,
	now: number,
): DiskForecast {
	const sorted = [...points].sort((a, b) => a.at - b.at);
	const first = sorted[0];
	const last = sorted.at(-1);
	const spanMs = first && last ? last.at - first.at : 0;
	const basedOnHours = spanMs / HOUR_MS;
	if (
		!first ||
		!last ||
		sorted.length < MIN_POINTS ||
		basedOnHours < MIN_FORECAST_HOURS
	)
		return {
			bytesPerDay: 0,
			fullAt: null,
			reason: "short-history",
			basedOnHours,
		};

	const n = sorted.length;
	let sx = 0;
	let sy = 0;
	for (const p of sorted) {
		sx += p.at - first.at;
		sy += p.used;
	}
	const mx = sx / n;
	const my = sy / n;
	let num = 0;
	let den = 0;
	for (const p of sorted) {
		const dx = p.at - first.at - mx;
		num += dx * (p.used - my);
		den += dx * dx;
	}
	const slopePerMs = den > 0 ? num / den : 0;
	const bytesPerDay = slopePerMs * DAY_MS;
	if (!(bytesPerDay > NOISE_BYTES_PER_DAY))
		return { bytesPerDay, fullAt: null, reason: "not-filling", basedOnHours };

	const remaining = totalBytes - last.used;
	const fullAt = remaining <= 0 ? now : now + remaining / slopePerMs;
	if (fullAt - now > MAX_YEARS_OUT * 365 * DAY_MS)
		return { bytesPerDay, fullAt: null, reason: "not-filling", basedOnHours };
	return {
		bytesPerDay,
		fullAt: Math.round(fullAt),
		reason: "none",
		basedOnHours,
	};
}
