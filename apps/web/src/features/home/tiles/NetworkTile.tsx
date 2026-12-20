import { MetricTile } from "./MetricTile";
import type { TileDef } from "./registry";
import { useTrafficStatus } from "./traffic";

export const networkTile: TileDef = {
	kind: "network",
	title: "Network",
	blurb: "What the host receives and sends.",
	icon: "arrows-up-down",
	sizes: ["1x1", "2x1", "2x2"],
	defaultSize: "1x1",
	component: ({ size }) => <MetricTile metric="network" size={size} />,
	open: () => "/network/traffic",
	// Traffic is an opt-in feature: while it is off the connectivity monitor is the place to look. The status is only asked on a host
	// with the Activity features (the server answers "not found" to it otherwise, which the browser logs as a failed request).
	useOpen: () => {
		const status = useTrafficStatus();
		return status.data && !status.data.enabled
			? "/network/connectivity"
			: "/network/traffic";
	},
};
