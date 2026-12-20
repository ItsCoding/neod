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

/** Network health the kernel counts: TCP retransmits and errors, connections, the connection tracking table, open files. */
export function NetworkSection({
	live,
	recent,
	facts,
	range,
	timeZone,
}: SectionProps) {
	const data = useHwData(
		["net.tcp.retrans.ps", "net.conntrack", "sys.files"],
		range,
		recent,
	);
	const n = live?.network;
	const max = n?.conntrackMax ?? null;
	const fill =
		n && max && n.conntrack !== null ? (n.conntrack / max) * 100 : null;
	const chart = { range, timeZone } as const;
	// the conntrack table's fill as a share of its maximum; without a maximum the raw count is all there is
	const conntrack = data.points("net.conntrack").map((p) => ({
		at: p.at,
		value: max ? (p.value / max) * 100 : p.value,
	}));
	return (
		<HwSection
			id="hw-network"
			title="Network"
			subtitle="TCP health, connections and open files"
			reason={sourceReason(facts, "network")}
		>
			{n === undefined ? (
				<Waiting what="network" />
			) : (
				<>
					<Stats>
						<Stat
							k="Retransmits"
							v={perSecond(n.tcpRetransPs)}
							sub="TCP segments"
						/>
						<Stat k="TCP errors" v={perSecond(n.tcpErrorsPs)} />
						<Stat k="Connections" v={count(n.established)} sub="established" />
						<Stat
							k="Conntrack"
							v={
								n.conntrack === null
									? "-"
									: max
										? `${count(n.conntrack)} of ${count(max)}`
										: count(n.conntrack)
							}
							sub={
								fill === null
									? undefined
									: `${fill < 10 ? fill.toFixed(2) : Math.round(fill)} % full`
							}
							hot={fill !== null && fill >= 80}
						/>
						<Stat k="Open files" v={count(n.openFiles)} />
					</Stats>
					<Charts>
						<ChartBox title="TCP retransmits">
							<HwChart
								{...chart}
								title="TCP retransmits"
								lines={[
									{
										label: "Retransmits",
										points: data.points("net.tcp.retrans.ps"),
									},
								]}
								unit="/s"
								dec={1}
							/>
						</ChartBox>
						<ChartBox title={max ? "Conntrack fill" : "Conntrack entries"}>
							<HwChart
								{...chart}
								title={max ? "Conntrack fill" : "Conntrack entries"}
								lines={[{ label: "Conntrack", points: conntrack }]}
								unit={max ? "%" : ""}
								dec={max ? 2 : 0}
								floor={max ? 1 : 10}
							/>
						</ChartBox>
						<ChartBox title="Open files">
							<HwChart
								{...chart}
								title="Open files"
								lines={[
									{ label: "Open files", points: data.points("sys.files") },
								]}
								unit=""
								dec={0}
								floor={100}
							/>
						</ChartBox>
					</Charts>
				</>
			)}
		</HwSection>
	);
}
