import type { FlowRange, FlowSeries } from "@neo/shared";

// The sparkline of an expanded row: the bytes of the row over the range, in a fixed number of slots.

/** How many slots each range is drawn in, and the span it covers. `live` shows the last hour: five minutes would be one point. */
export const SPARK_SHAPE: Record<FlowRange, { slots: number; spanMs: number }> =
	{
		live: { slots: 12, spanMs: 3_600_000 },
		"1h": { slots: 12, spanMs: 3_600_000 },
		"24h": { slots: 48, spanMs: 86_400_000 },
		"7d": { slots: 56, spanMs: 7 * 86_400_000 },
		"90d": { slots: 45, spanMs: 90 * 86_400_000 },
	};

export const SPARK_CAPTION: Record<FlowRange, string> = {
	live: "5-minute buckets, last hour",
	"1h": "5-minute buckets, last hour",
	"24h": "5-minute detail, shown every 30 minutes",
	"7d": "5-minute detail, shown every 3 hours",
	"90d": "Daily buckets, shown every 2 days",
};

/** The series as `slots` sums of bytes in and out, oldest first, over the span that ends at `now`. */
export function slotSeries(
	series: FlowSeries,
	range: FlowRange,
	now: number,
): { bytesIn: number[]; bytesOut: number[] } {
	const { slots, spanMs } = SPARK_SHAPE[range];
	const start = now - spanMs;
	const slotMs = spanMs / slots;
	const bytesIn = new Array<number>(slots).fill(0);
	const bytesOut = new Array<number>(slots).fill(0);
	for (const p of series.points) {
		// a point belongs to the slot its step ends in
		const at = Math.floor((p.t + series.stepMs - 1 - start) / slotMs);
		const i = Math.max(0, Math.min(slots - 1, at));
		if (p.t + series.stepMs <= start) continue;
		bytesIn[i] = (bytesIn[i] ?? 0) + p.bytesIn;
		bytesOut[i] = (bytesOut[i] ?? 0) + p.bytesOut;
	}
	return { bytesIn, bytesOut };
}

/** An SVG path through `values` (0 to `max`) in a w x h box; `close` adds the floor, for the area under it. */
export function sparkPath(
	values: readonly number[],
	max: number,
	w: number,
	h: number,
	close = false,
): string {
	if (values.length === 0) return "";
	const top = 4;
	const floor = h - 3;
	const pts = values.map((v, i) => {
		const x = values.length === 1 ? w / 2 : (i * w) / (values.length - 1);
		const y = floor - (max > 0 ? (v / max) * (floor - top) : 0);
		return `${x.toFixed(1)},${y.toFixed(1)}`;
	});
	const line = `M${pts.join(" L")}`;
	return close ? `${line} L${w},${h} L0,${h} Z` : line;
}
