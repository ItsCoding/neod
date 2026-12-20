export type Range = "1h" | "6h" | "24h" | "7d";

export const RANGE_NAME: Record<Range, string> = {
	"1h": "Last hour",
	"6h": "Last 6 hours",
	"24h": "Last 24 hours",
	"7d": "Last 7 days",
};

/** Spacing of the server's history tiers (1 h at 10 s, 6 h and 24 h at 1 min, 7 d at 5 min). */
export const STEP_MS: Record<Range, number> = {
	"1h": 10_000,
	"6h": 60_000,
	"24h": 60_000,
	"7d": 300_000,
};

/**
 * Chart points: the history, then live samples that come at least one step after the last point so far.
 * Live samples are thinned to the range's spacing, and any point the history already has is skipped.
 */
export function chartSamples<T extends { timestamp: number }>(
	history: T[],
	live: T[],
	stepMs: number,
): T[] {
	const out = [...history];
	let last = history.at(-1)?.timestamp ?? Number.NEGATIVE_INFINITY;
	for (const sample of live) {
		if (sample.timestamp - last >= stepMs) {
			out.push(sample);
			last = sample.timestamp;
		}
	}
	return out;
}
