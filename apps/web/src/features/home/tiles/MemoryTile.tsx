import { MetricTile } from "./MetricTile";
import type { TileDef } from "./registry";

export const memoryTile: TileDef = {
	kind: "memory",
	title: "Memory",
	blurb: "Memory in use, the cache and what is left.",
	icon: "memory",
	sizes: ["1x1", "2x1", "2x2"],
	defaultSize: "1x1",
	component: ({ size }) => <MetricTile metric="memory" size={size} />,
	open: () => "/activity/processes?box=local",
};
