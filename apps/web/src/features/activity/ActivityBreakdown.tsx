import "./activity.css";
import type { ActivityKind } from "@neo/shared";
import { useState } from "react";
import { Card } from "@/components/ui/card";
import { Refreshing } from "@/components/ui/refreshing";
import { Segmented } from "@/components/ui/segmented";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { gapsOf, useShownBox } from "./box-context";
import { EventsTimeline } from "./EventsTimeline";
import { bytes, CONTAINER_IO_NOTE, percent } from "./format";
import { HistoryChart, HistoryCollecting, isCollecting } from "./HistoryChart";
import { useActivityHistory, useActivityLive } from "./useActivity";

const RANGES = [
	{ value: "1h", label: "1 h" },
	{ value: "24h", label: "24 h" },
	{ value: "7d", label: "7 d" },
	{ value: "30d", label: "30 d" },
] as const;
type Range = (typeof RANGES)[number]["value"];

/**
 * The saved share of the host that one stack or machine used (CPU, memory, disk, network over up to 30 days, kept across
 * restarts), the containers of a stack right now, and that subject's own events. `subject.key` is the stack's name or the
 * machine's uuid. Nothing renders when the Activity app is off.
 */
export function ActivityBreakdown({
	subject,
	label,
}: {
	subject: { kind: Extract<ActivityKind, "stack" | "vm">; key: string };
	/** The name shown in the card's chart descriptions. */
	label: string;
}) {
	const features = useFeatures();
	const on = features?.includes("activity") === true;
	const box = useShownBox();
	const [range, setRange] = useState<Range>("24h");
	const history = useActivityHistory(subject.kind, subject.key, range, on);
	const live = useActivityLive(on && (box === null || box.state === "live"));
	const timeZone = useHostInfo().data?.timeZone;
	if (!on) return null;
	const containers =
		subject.kind === "stack"
			? (live.latest?.rows ?? [])
					.filter((r) => r.kind === "container" && r.stack === subject.key)
					.sort((a, b) => b.cpuPct - a.cpuPct)
			: [];
	const days = range === "7d" || range === "30d";
	return (
		<>
			<Card
				title={`Share of ${box?.name ?? "the host"}`}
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
				<div className="act-break">
					<Refreshing active={history.isPlaceholderData}>
						{!history.isPending && isCollecting(history.data ?? []) ? (
							box && box.state !== "live" ? (
								<p className="dim act-collecting">
									Nothing was saved of {label} in this time.
								</p>
							) : (
								<HistoryCollecting name={label} />
							)
						) : (
							<div className="act-charts">
								{(["cpu", "memory", "disk", "network"] as const).map((m) => (
									<div className="act-chart" key={m}>
										<h2>
											{
												{
													cpu: "CPU",
													memory: "Memory",
													disk: "Disk I/O",
													network: "Network",
												}[m]
											}
										</h2>
										{history.isPending && on ? (
											<div className="skel skel-block" aria-hidden="true" />
										) : (
											<HistoryChart
												points={history.data ?? []}
												metric={m}
												timeZone={timeZone}
												name={label}
												withDay={days}
												gaps={gapsOf(box, range)}
											/>
										)}
									</div>
								))}
							</div>
						)}
					</Refreshing>
					{subject.kind === "stack" ? (
						<p className="dim act-note">{CONTAINER_IO_NOTE}</p>
					) : null}
					{containers.length > 0 ? (
						<ul
							className="act-break-share"
							aria-label="Containers of this stack, right now"
						>
							{containers.map((c) => (
								<li key={c.key}>
									<span>
										{c.name}
										{c.service ? (
											<span className="dim"> {c.service}</span>
										) : null}
									</span>
									<span>
										{percent(c.cpuPct)} · {bytes(c.memBytes)}
									</span>
								</li>
							))}
						</ul>
					) : null}
				</div>
			</Card>
			{/* the events are this server's: a box has none */}
			{box ? null : (
				<Card title="Events" subtitle={`What happened to ${label}`}>
					<EventsTimeline
						subject={subject}
						limit={8}
						empty="Deploys, restarts, state changes and backups of this one show up here."
					/>
				</Card>
			)}
		</>
	);
}
