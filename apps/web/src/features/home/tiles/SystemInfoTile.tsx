import type { TileSize } from "@neo/shared";
import { useHardwareFacts } from "@/features/activity/hardware/useHardware";
import { useFeatures } from "@/lib/features";
import { formatBytes } from "@/lib/format";
import { panelName, useHostInfo } from "@/lib/host";
import { useHomeData } from "./home-data";
import { TileHead, TileLoading } from "./parts";
import type { TileDef } from "./registry";

function SystemInfoBody({ size }: { size: TileSize }) {
	const host = useHostInfo();
	const on = useFeatures()?.includes("activity") === true;
	const facts = useHardwareFacts(on && size !== "1x1");
	const { latest, series } = useHomeData();
	const memory = (latest ?? series.at(-1))?.memory.total;
	if (!host.data) return <TileLoading icon="info" title="System info" />;
	const h = host.data;
	const rows: [string, string][] = [
		["OS", h.os],
		["Kernel", h.kernel],
		...(facts.data?.cpuModel
			? ([
					["CPU", `${facts.data.cpuModel} (${facts.data.threadCount} threads)`],
				] as [string, string][])
			: []),
		...(memory
			? ([["Memory", formatBytes(memory)]] as [string, string][])
			: []),
		["neod", h.neoVersion],
	];
	return (
		<div className="hm-body">
			<TileHead icon="info" title="System info" aside={panelName(h)} />
			{size === "1x1" ? (
				<>
					<div className="hm-big">
						<b className="hm-word">{h.os}</b>
					</div>
					<div className="hm-ms">neod {h.neoVersion}</div>
					<div className="hm-ms">Kernel {h.kernel}</div>
				</>
			) : (
				<dl className="hm-kv">
					{rows.map(([k, v]) => (
						<div key={k}>
							<dt>{k}</dt>
							<dd>{v}</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}

export const systemInfoTile: TileDef = {
	kind: "system-info",
	title: "System info",
	blurb: "The operating system, kernel, processor, memory and neod version.",
	icon: "info",
	sizes: ["1x1", "2x1"],
	defaultSize: "1x1",
	feature: "settings",
	featureOff: "Needs Settings, which is off on this host.",
	component: ({ size }) => <SystemInfoBody size={size} />,
	open: () => "/settings/system",
};
