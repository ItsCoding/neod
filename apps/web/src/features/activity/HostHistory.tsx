import { useState } from "react";
import { Card } from "@/components/ui/card";
import { Refreshing } from "@/components/ui/refreshing";
import { Segmented } from "@/components/ui/segmented";
import { useHostInfo } from "@/lib/host";
import { gapsOf, NOTHING_MEASURED, useShownBox } from "./box-context";
import { METRIC_LABEL, type Metric } from "./format";
import { HistoryChart, HistoryCollecting, isCollecting } from "./HistoryChart";
import { useActivityHistory } from "./useActivity";

const RANGES = [
	{ value: "1h", label: "1 h" },
	{ value: "24h", label: "24 h" },
	{ value: "7d", label: "7 d" },
	{ value: "30d", label: "30 d" },
] as const;
type Range = (typeof RANGES)[number]["value"];

/** The saved history of the computer shown as a whole. A box's has holes where it was not measured. */
export function HostHistory() {
	const box = useShownBox();
	const timeZone = useHostInfo().data?.timeZone;
	// a box's history opens on a day: the hole of a time it was away is what there is to see
	const [range, setRange] = useState<Range>(box ? "24h" : "1h");
	const history = useActivityHistory("host", "host", range);
	const days = range === "7d" || range === "30d";
	const name = box?.name ?? "the host";
	const none = !history.isPending && isCollecting(history.data ?? []);
	return (
		<Card
			title={box ? `${box.name} over time` : "The host over time"}
			subtitle="Saved history, kept across restarts"
			actions={
				<Segmented
					label="Time range"
					options={RANGES.map((r) => ({ value: r.value, label: r.label }))}
					value={range}
					onValueChange={(v) => setRange(v as Range)}
				/>
			}
		>
			<Refreshing active={history.isPlaceholderData}>
				{none && box && box.state !== "live" ? (
					<p className="dim act-collecting">
						Nothing was saved of {name} in this time.
					</p>
				) : none ? (
					<HistoryCollecting name={name} />
				) : (
					<>
						<div className="act-charts">
							{(["cpu", "memory", "disk", "network"] as Metric[]).map((m) => (
								<div key={m} className="act-chart">
									<h2>{METRIC_LABEL[m]}</h2>
									{history.isPending ? (
										<div className="skel skel-block" aria-hidden="true" />
									) : (
										<HistoryChart
											points={history.data ?? []}
											metric={m}
											timeZone={timeZone}
											name={`${name} ${METRIC_LABEL[m]}`}
											withDay={days}
											gaps={gapsOf(box, range)}
										/>
									)}
								</div>
							))}
						</div>
						{box ? <p className="act-noteline">{NOTHING_MEASURED}</p> : null}
					</>
				)}
			</Refreshing>
		</Card>
	);
}
