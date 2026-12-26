import { UsageBar } from "@/components/ui/usage-bar";
import { useShownBox } from "../box-context";
import { bytes } from "../format";
import { celsius, mhz, pct, watts } from "./format";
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

/** The integrated or discrete GPU the kernel shows in sysfs: busy share, clock, temperature, power and its two memories. */
export function GpuSection({
	live,
	recent,
	facts,
	range,
	timeZone,
}: SectionProps) {
	const box = useShownBox()?.name;
	const data = useHwData(
		[
			"gpu.busy",
			"gpu.mhz",
			"gpu.temp",
			"gpu.power.w",
			"gpu.vram.used",
			"gpu.gtt.used",
		],
		range,
		recent,
	);
	const gpu = live?.gpu ?? null;
	// the first reading answers before the facts do: a missing GPU is told by the source, or by a reading without one
	const reason =
		sourceReason(facts, "gpu") ??
		(live !== null && gpu === null
			? `${box ?? "This host"} has no GPU that the kernel reports here.`
			: null);
	const temp = live?.temps.find((t) => t.name.startsWith("amdgpu "))?.celsius;
	const chart = { range, timeZone } as const;
	return (
		<HwSection
			id="hw-gpu"
			title="GPU"
			subtitle="Busy share, clock, temperature, power and its memory"
			reason={reason}
		>
			{gpu === null ? (
				<Waiting what="GPU" />
			) : (
				<>
					<Stats>
						<Stat k="Busy" v={pct(gpu.busyPct)} />
						<Stat k="Clock" v={mhz(gpu.mhz)} />
						<Stat k="Temperature" v={celsius(temp)} />
						<Stat k="Power" v={watts(live?.power.gpuW)} />
					</Stats>
					{gpu.vramTotal ? (
						<div className="hw-mem">
							<span>Video memory</span>
							<UsageBar
								size="thin"
								legend={false}
								total={gpu.vramTotal}
								format={bytes}
								segments={[
									{ label: "Video memory used", value: gpu.vramUsed ?? 0 },
								]}
							/>
							<span className="dim">
								{bytes(gpu.vramUsed)} of {bytes(gpu.vramTotal)}
							</span>
						</div>
					) : null}
					{gpu.gttTotal ? (
						<div className="hw-mem">
							<span>Shared memory</span>
							<UsageBar
								size="thin"
								legend={false}
								total={gpu.gttTotal}
								format={bytes}
								segments={[
									{ label: "Shared memory used", value: gpu.gttUsed ?? 0 },
								]}
							/>
							<span className="dim">
								{bytes(gpu.gttUsed)} of {bytes(gpu.gttTotal)}
							</span>
						</div>
					) : null}
					<Charts>
						<ChartBox title="GPU busy">
							<HwChart
								{...chart}
								title="GPU busy"
								lines={[{ label: "Busy", points: data.points("gpu.busy") }]}
								unit="%"
								max={100}
								ticks={[50]}
							/>
						</ChartBox>
						<ChartBox title="GPU clock">
							<HwChart
								{...chart}
								title="GPU clock"
								lines={[{ label: "Clock", points: data.points("gpu.mhz") }]}
								unit="MHz"
								dec={0}
								floor={500}
							/>
						</ChartBox>
						<ChartBox title="GPU temperature">
							<HwChart
								{...chart}
								title="GPU temperature"
								lines={[
									{ label: "Temperature", points: data.points("gpu.temp") },
								]}
								unit="°C"
								dec={0}
								floor={40}
							/>
						</ChartBox>
						<ChartBox title="GPU power">
							<HwChart
								{...chart}
								title="GPU power"
								lines={[{ label: "Power", points: data.points("gpu.power.w") }]}
								unit="W"
								floor={5}
							/>
						</ChartBox>
						<ChartBox title="GPU memory">
							<HwChart
								{...chart}
								title="GPU memory"
								lines={[
									{
										label: "Video memory",
										points: data.points("gpu.vram.used"),
									},
									{
										label: "Shared memory",
										points: data.points("gpu.gtt.used"),
									},
								]}
								unit="MB"
								dec={0}
								scale={MIB}
								floor={64}
							/>
						</ChartBox>
					</Charts>
				</>
			)}
		</HwSection>
	);
}
