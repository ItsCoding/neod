import { MetricTile } from "./MetricTile";
import type { TileDef } from "./registry";

export const cpuTile: TileDef = {
	kind: "cpu",
	title: "CPU",
	blurb: "How busy the processor is, with its load and temperature.",
	icon: "cpu",
	sizes: ["1x1", "2x1", "2x2"],
	defaultSize: "1x1",
	component: ({ size }) => <MetricTile metric="cpu" size={size} />,
	open: () => "/activity/processes?box=local",
};
