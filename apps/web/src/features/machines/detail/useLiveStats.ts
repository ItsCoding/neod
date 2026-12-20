import type { VmStatsLiveEvent, VmStatsPoint } from "@neo/shared";
import { useEffect, useState } from "react";
import { trpcClient } from "@/lib/trpc";
import { useWindowVisible } from "@/lib/window";

/** A little over the last hour at the 5 s sampling interval. */
const MAX_POINTS = 750;

/**
 * The last hour of one machine, kept current by `machines.statsLive` (a snapshot, then a point every few seconds).
 * Null until the first snapshot arrives and again when the stream fails, so the caller can fall back to a query.
 */
export function useLiveStats(
	name: string,
	enabled: boolean,
): VmStatsPoint[] | null {
	const [points, setPoints] = useState<VmStatsPoint[] | null>(null);
	// A minimized window shows nothing: the stream ends and starts again (with a fresh snapshot) when it is back.
	const visible = useWindowVisible();
	const on = enabled && visible;
	useEffect(() => {
		setPoints(null);
		if (!on) return;
		const subscription = trpcClient.machines.statsLive.subscribe(
			{ name },
			{
				onData: (event: VmStatsLiveEvent) => {
					setPoints((prev) =>
						event.kind === "snapshot"
							? event.points.slice(-MAX_POINTS)
							: [...(prev ?? []), event.point].slice(-MAX_POINTS),
					);
				},
				onError: () => setPoints(null),
			},
		);
		return () => subscription.unsubscribe();
	}, [name, on]);
	return points;
}
