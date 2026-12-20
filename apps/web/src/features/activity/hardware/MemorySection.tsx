import { bytes } from "../format";
import { count, perSecond } from "./format";
import { HwChart } from "./HwChart";
import {
	ChartBox,
	Charts,
	HwSection,
	type SectionProps,
	Stat,
	Stats,
	sourceReason,
	Waiting,
} from "./parts";
import { useHwData } from "./useHwData";

const MIB = 1e6;

/** Memory pressure the kernel shows: swap in and out, major page faults, dirty pages waiting for the disk, and OOM kills. */
export function MemorySection({
	live,
	recent,
	facts,
	range,
	timeZone,
}: SectionProps) {
	const data = useHwData(
		["mem.swapin.pps", "mem.swapout.pps", "mem.majfault.ps", "mem.dirty"],
		range,
		recent,
	);
	const m = live?.memory;
	const chart = { range, timeZone } as const;
	return (
		<HwSection
			id="hw-memory"
			title="Memory"
			subtitle="Swap activity, page faults, dirty pages and out-of-memory kills"
			reason={sourceReason(facts, "memory")}
		>
			{m === undefined ? (
				<Waiting what="memory" />
			) : (
				<>
					<Stats>
						<Stat k="Swap in" v={perSecond(m.swapInPps)} sub="pages" />
						<Stat k="Swap out" v={perSecond(m.swapOutPps)} sub="pages" />
						<Stat k="Major faults" v={perSecond(m.majFaultPs)} />
						<Stat k="Dirty pages" v={bytes(m.dirtyBytes)} />
						<Stat
							k="OOM kills"
							v={count(m.oomKills)}
							sub="since boot"
							hot={(m.oomKills ?? 0) > 0}
						/>
					</Stats>
					<Charts>
						<ChartBox title="Swap activity">
							<HwChart
								{...chart}
								title="Swap activity"
								lines={[
									{ label: "Swap in", points: data.points("mem.swapin.pps") },
									{ label: "Swap out", points: data.points("mem.swapout.pps") },
								]}
								unit="pages/s"
								dec={1}
							/>
						</ChartBox>
						<ChartBox title="Major page faults">
							<HwChart
								{...chart}
								title="Major page faults"
								lines={[
									{ label: "Faults", points: data.points("mem.majfault.ps") },
								]}
								unit="/s"
								dec={1}
							/>
						</ChartBox>
						<ChartBox title="Dirty pages">
							<HwChart
								{...chart}
								title="Dirty pages"
								lines={[{ label: "Dirty", points: data.points("mem.dirty") }]}
								unit="MB"
								dec={1}
								scale={MIB}
							/>
						</ChartBox>
					</Charts>
				</>
			)}
		</HwSection>
	);
}
