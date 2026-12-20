import type { FlowQueryInput, NetflowsStatus } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import {
	DEFAULT_FILTERS,
	toQueryInput,
} from "@/features/network/traffic/filters";
import {
	statusKey,
	useFlowLive,
	useFlowQuery,
} from "@/features/network/traffic/queries";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import type { TileNeed } from "./registry";

/** What the traffic tiles ask the flow store: the last hour, every scope. The globe, Connections and Traffic share this one query. */
export const TILE_FLOW_INPUT: FlowQueryInput = toQueryInput({
	...DEFAULT_FILTERS,
	range: "1h",
});

export const TRAFFIC_NEED: TileNeed = {
	reason: "Needs network traffic: turn it on in Network > Traffic.",
	href: "/network/traffic",
	linkLabel: "Open Traffic",
};

/** The traffic feature of this host: asked only when the host has the Activity features, shared with the Network app's own status query. */
export function useTrafficStatus() {
	const on = useFeatures()?.includes("activity") === true;
	return useQuery<NetflowsStatus>({
		queryKey: statusKey,
		queryFn: () => trpcClient.netflows.status.query(),
		enabled: on,
		refetchInterval: useInFrontInterval(15_000, statusKey),
	});
}

/** The gallery asks this: the tile cannot work until the owner turns network traffic on. Nothing missing while it is not known. */
export function useTrafficNeed(): TileNeed | null {
	const status = useTrafficStatus();
	return status.data && !status.data.enabled ? TRAFFIC_NEED : null;
}

/** Whether traffic is on, and the data of the last hour and the live feed: nothing is asked while it is off. */
export function useTrafficData() {
	const status = useTrafficStatus();
	const on = status.data?.enabled === true;
	const query = useFlowQuery(TILE_FLOW_INPUT, on);
	return { status, on, query };
}

export { useFlowLive };
