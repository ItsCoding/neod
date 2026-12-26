import { useIsFetching } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Refreshing } from "@/components/ui/refreshing";
import { Segmented } from "@/components/ui/segmented";
import { neoCode } from "@/lib/errors";
import { useHostInfo } from "@/lib/host";
import { NOTHING_MEASURED, useShownBox } from "../box-context";
import { useActivityLive } from "../useActivity";
import { CpuSection } from "./CpuSection";
import { DiskSection } from "./DiskSection";
import { GpuSection } from "./GpuSection";
import type { HwRange } from "./HwChart";
import { MemorySection } from "./MemorySection";
import { NetworkSection } from "./NetworkSection";
import { PowerSection } from "./PowerSection";
import { PriceCard } from "./PriceCard";
import { JumpChips } from "./parts";
import { useHardwareFacts, useHardwareLive } from "./useHardware";
import "./hardware.css";

const RANGES: { value: HwRange; label: string }[] = [
	{ value: "live", label: "Live" },
	{ value: "1h", label: "1 h" },
	{ value: "24h", label: "24 h" },
	{ value: "7d", label: "7 d" },
	{ value: "30d", label: "30 d" },
];

/**
 * Hardware: per-thread CPU, temperature, power, GPU, memory, disks, NFS shares and network health. "Live" draws the readings this
 * page holds (the last five minutes at the 5 s cadence); the other ranges draw the saved history. It polls only while the page
 * is visible, and a source this host does not have shows its one-line explanation instead of numbers.
 */
export function HardwareTab() {
	const box = useShownBox();
	const live = useHardwareLive();
	const facts = useHardwareFacts();
	const timeZone = useHostInfo().data?.timeZone;
	// the Activity snapshot is shared with the page around this tab: it carries the server's word that a hardware read hangs
	const status = useActivityLive().latest?.sources.hardware;
	const [range, setRange] = useState<HwRange>("live");
	// a range that has no answer yet shows the last one's charts, dimmed, until its own numbers arrive
	const switching =
		useIsFetching({
			predicate: (q) =>
				q.queryKey[0] === "activity" &&
				q.queryKey[1] === "hardware" &&
				q.queryKey[2] === "series" &&
				q.state.status === "pending",
		}) > 0;

	if (facts.isError && neoCode(facts.error) === "NOT_FOUND") {
		return (
			<Empty
				icon="activity"
				title="Hardware metrics are not available on this host"
				text="This neod build does not read the hardware here, so there is nothing to show."
			/>
		);
	}
	if (live.latest === null && facts.isPending) return <Skeleton lines={5} />;

	const section = {
		live: live.latest,
		recent: live.recent,
		facts: facts.data,
		range,
		timeZone,
	};
	return (
		<div className="act-tab hw">
			<div className="hw-range">
				<Segmented
					label="Time range"
					options={RANGES}
					value={range}
					onValueChange={(v) => setRange(v as HwRange)}
				/>
				<span className="dim">
					{range === "live"
						? "The last five minutes, a reading every few seconds"
						: "Saved history, kept across restarts"}
				</span>
			</div>
			{box && range !== "live" ? (
				<p className="act-noteline">{NOTHING_MEASURED}</p>
			) : null}
			{range === "live" && live.recent.length < 2 ? (
				<p className="dim act-collecting" role="status">
					Collecting readings… a new one arrives every few seconds.
				</p>
			) : null}
			{status && !status.ok ? (
				<Banner kind="warn" title="The hardware readings are not up to date">
					{status.reason ??
						`${box?.name ?? "The host"} gave no hardware reading just now.`}{" "}
					The numbers below are the last ones received.
				</Banner>
			) : null}
			{facts.isError ? (
				<Banner kind="warn" title="Some details are not available">
					{box?.name ?? "The host"} did not answer for the power profile and the
					source notes just now. The numbers below still update.
				</Banner>
			) : null}
			<JumpChips />
			<Refreshing active={range !== "live" && switching}>
				<CpuSection {...section} />
				<PowerSection {...section} />
				<GpuSection {...section} />
				<MemorySection {...section} />
				<DiskSection {...section} />
				<NetworkSection {...section} />
			</Refreshing>
			<PriceCard />
		</div>
	);
}
