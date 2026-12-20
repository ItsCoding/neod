import { createContext, useContext } from "react";
import type { RouterOutputs } from "@/lib/trpc";
import type { Range } from "../series";
import type { Connection } from "../useHostMetrics";

type Sample = RouterOutputs["metrics"]["history"][number];

/** What the Overview reads once for every tile: the host's live metrics, the range switch, the address of this browser. */
export type HomeData = {
	conn: Connection;
	latest: Sample | undefined;
	series: Sample[];
	range: Range;
	timeZone: string | undefined;
	/** The address this browser reaches neo at (the LAN chip, the Reachability row). */
	address: string;
};

export const HomeDataContext = createContext<HomeData | null>(null);

export function useHomeData(): HomeData {
	const data = useContext(HomeDataContext);
	if (!data) throw new Error("A tile needs the Overview's data");
	return data;
}

/** Whether a tile is visible and its window in front: a tile that is not asks nothing (see `TileFrame`). */
export const TileActiveContext = createContext(true);
export const useTileActive = () => useContext(TileActiveContext);
