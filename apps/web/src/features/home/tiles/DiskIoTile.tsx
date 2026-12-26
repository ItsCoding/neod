import { MetricTile } from "./MetricTile";
import type { TileDef } from "./registry";

export const diskIoTile: TileDef = {
	kind: "disk-io",
	title: "Disk I/O",
	blurb: "What the disks read and write per second.",
	icon: "hard-drive",
	sizes: ["1x1", "2x1", "2x2"],
	defaultSize: "1x1",
	component: ({ size }) => <MetricTile metric="disk-io" size={size} />,
	open: () => "/activity/hardware?box=local",
};
