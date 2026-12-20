import type { HardwareLive, HardwarePoint } from "@neo/shared";
import { useMemo } from "react";
import type { HwRange } from "./HwChart";
import { liveSeries } from "./series";
import { useHardwareSeries } from "./useHardware";

export type HwData = {
	/** The points of a series, oldest first; empty when there are none. */
	points: (name: string) => HardwarePoint[];
	/** The saved history is being asked for and has not answered yet. */
	loading: boolean;
	/** The saved history could not be read (the live range cannot fail). */
	failed: boolean;
};

/**
 * The data of a chart group: for the "Live" range the readings the page holds, for a saved range the history the server keeps.
 * Both come as the same series, so a chart does not know which it draws.
 */
export function useHwData(
	names: readonly string[],
	range: HwRange,
	recent: readonly HardwareLive[],
): HwData {
	const saved = useHardwareSeries(
		names,
		range === "live" ? "1h" : range,
		range !== "live",
	);
	const live = useMemo(() => liveSeries(recent), [recent]);
	return useMemo(() => {
		const source = range === "live" ? live : (saved.data ?? []);
		const byName = new Map(source.map((l) => [l.name, l.points]));
		return {
			points: (name: string) => byName.get(name) ?? [],
			loading: range !== "live" && saved.isPending && names.length > 0,
			failed: range !== "live" && saved.isError,
		};
	}, [range, live, saved.data, saved.isPending, saved.isError, names.length]);
}
