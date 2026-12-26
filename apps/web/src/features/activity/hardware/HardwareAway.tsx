import { useState } from "react";
import { Card } from "@/components/ui/card";
import { Refreshing } from "@/components/ui/refreshing";
import { Segmented } from "@/components/ui/segmented";
import { useHostInfo } from "@/lib/host";
import { NOTHING_MEASURED, useShownBox } from "../box-context";
import { HostHistory } from "../HostHistory";
import { HwChart, type HwRange } from "./HwChart";
import { ChartBox, Charts } from "./parts";
import { useHwData } from "./useHwData";
import "./hardware.css";

const RANGES: { value: HwRange; label: string }[] = [
	{ value: "1h", label: "1 h" },
	{ value: "24h", label: "24 h" },
	{ value: "7d", label: "7 d" },
	{ value: "30d", label: "30 d" },
];

/**
 * The saved series that say what they are by their name alone. Those of a thread, a disk or a share are named after parts a
 * box that does not answer cannot list.
 */
const SERIES = [
	{ name: "cpu.temp.tctl", title: "Processor temperature", unit: "°C", dec: 0 },
	{ name: "power.package.w", title: "Package power", unit: "W", dec: 1 },
	{ name: "power.core.w", title: "Core power", unit: "W", dec: 1 },
	{ name: "gpu.busy", title: "GPU busy", unit: "%", dec: 0 },
] as const;
const NAMES = SERIES.map((s) => s.name);

/** Hardware of a box without live numbers: its saved history, the whole of it and what its hardware left behind. */
export function HardwareAway() {
	const box = useShownBox();
	const timeZone = useHostInfo().data?.timeZone;
	const [range, setRange] = useState<HwRange>("24h");
	const data = useHwData(NAMES, range, []);
	const saved = SERIES.filter((s) => data.points(s.name).length > 1);
	return (
		<div className="act-tab hw">
			<HostHistory />
			<Card
				title="Processor and power"
				subtitle="Saved history, kept across restarts"
				actions={
					<Segmented
						label="Hardware time range"
						options={RANGES}
						value={range}
						onValueChange={(v) => setRange(v as HwRange)}
					/>
				}
			>
				<Refreshing active={data.loading}>
					{data.failed ? (
						<p className="dim">The saved history could not be read.</p>
					) : data.loading ? (
						<div className="skel skel-block" aria-hidden="true" />
					) : saved.length === 0 ? (
						<p className="dim act-collecting">
							Nothing was saved of {box?.name ?? "this computer"} in this time.
						</p>
					) : (
						<>
							<Charts>
								{saved.map((s) => (
									<ChartBox key={s.name} title={s.title}>
										<HwChart
											range={range}
											timeZone={timeZone}
											title={s.title}
											lines={[{ label: s.title, points: data.points(s.name) }]}
											unit={s.unit}
											dec={s.dec}
										/>
									</ChartBox>
								))}
							</Charts>
							<p className="act-noteline">{NOTHING_MEASURED}</p>
						</>
					)}
				</Refreshing>
			</Card>
		</div>
	);
}
