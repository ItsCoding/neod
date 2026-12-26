import { type HardwareThread, processorTemp } from "@neo/shared";
import { useState } from "react";
import { Kv } from "@/components/ui/kv";
import { UsageBar } from "@/components/ui/usage-bar";
import { useShownBox } from "../box-context";
import { celsius, mhz, pct } from "./format";
import { HwChart, type HwLine } from "./HwChart";
import {
	ChartBox,
	Charts,
	HwSection,
	type SectionProps,
	sourceReason,
	Waiting,
} from "./parts";
import { averageOf } from "./series";
import { useHwData } from "./useHwData";

/** The sensor reports no limit on this host's CPU; AMD's Tctl throttles near 95 C, so the line is drawn a little below. */
const ASSUMED_WARNING_C = 90;

/** Threads grouped by the core they belong to (sibling threads side by side), cores in id order. */
export function groupByCore(threads: readonly HardwareThread[]) {
	const cores = new Map<number, HardwareThread[]>();
	for (const t of threads) {
		const list = cores.get(t.core) ?? [];
		list.push(t);
		cores.set(t.core, list);
	}
	return [...cores]
		.sort((a, b) => a[0] - b[0])
		.map(([core, list]) => ({
			core,
			threads: list.sort((a, b) => a.id - b.id),
		}));
}

function ThreadTile({
	t,
	picked,
	onPick,
}: {
	t: HardwareThread;
	picked: boolean;
	onPick: (on: boolean) => void;
}) {
	return (
		<li className="hw-thread">
			<label className="hw-thread-h">
				<input
					type="checkbox"
					checked={picked}
					onChange={(e) => onPick(e.target.checked)}
					aria-label={`Show thread ${t.id} in the charts`}
				/>
				<span>Thread {t.id}</span>
			</label>
			<UsageBar
				size="thin"
				legend={false}
				total={100}
				format={(v) => `${Math.round(v)} %`}
				segments={[{ label: `Thread ${t.id} usage`, value: t.usagePct }]}
			/>
			<div className="hw-thread-v">
				<b>{pct(t.usagePct)}</b>
				<span className="dim">{mhz(t.mhz)}</span>
			</div>
		</li>
	);
}

/**
 * CPU: the threads grouped by core with usage and clock, charts for the average and the threads you tick, how deep the CPU
 * sleeps, the one package temperature with its warning level, and the power profile. Why there is no per-core temperature
 * is said on the page.
 */
export function CpuSection({
	live,
	recent,
	facts,
	range,
	timeZone,
}: SectionProps) {
	const box = useShownBox()?.name;
	const [picked, setPicked] = useState<number[]>([]);
	const threads = live?.threads ?? [];
	const ids = threads.map((t) => t.id);
	const names = [
		...ids.flatMap((id) => [
			`cpu.thread.${id}.usage`,
			`cpu.thread.${id}.mhz`,
			`cpu.thread.${id}.c3`,
		]),
		"cpu.temp.tctl",
	];
	const data = useHwData(names, range, recent);

	const cpuReason = sourceReason(facts, "cpu");
	const clockReason = sourceReason(facts, "cpufreq");
	const idleReason = sourceReason(facts, "cpuidle");
	const tempReason = sourceReason(facts, "temperature");

	const lines = (suffix: "usage" | "mhz" | "c3", average: string): HwLine[] => {
		const all = ids.map((id) => ({
			name: `t${id}`,
			points: data.points(`cpu.thread.${id}.${suffix}`),
		}));
		return [
			{ label: average, points: averageOf(all, average).points },
			...picked
				.filter((id) => ids.includes(id))
				.sort((a, b) => a - b)
				.map((id) => ({
					label: `Thread ${id}`,
					points: data.points(`cpu.thread.${id}.${suffix}`),
				})),
		];
	};

	const temp = processorTemp(live?.temps ?? []) ?? null;
	// AMD's one sensor is named; an Intel package sensor is just that
	const amd = temp?.name === "Tctl";
	const warning = temp?.highCelsius ?? ASSUMED_WARNING_C;
	const chart = { range, timeZone } as const;
	const toggle = (id: number, on: boolean) =>
		setPicked((p) =>
			on ? [...new Set([...p, id])] : p.filter((x) => x !== id),
		);

	return (
		<HwSection
			id="hw-cpu"
			title="CPU"
			subtitle="Every thread, its clock, how deep it sleeps and the package temperature"
			reason={cpuReason}
		>
			{threads.length === 0 ? (
				<Waiting what="CPU" />
			) : (
				<div className="hw-cpu">
					<ul className="hw-cores" aria-label="CPU threads by core">
						{groupByCore(threads).map((c, i) => (
							<li key={c.core} className="hw-core">
								<h2>Core {i + 1}</h2>
								<ul>
									{c.threads.map((t) => (
										<ThreadTile
											key={t.id}
											t={t}
											picked={picked.includes(t.id)}
											onPick={(on) => toggle(t.id, on)}
										/>
									))}
								</ul>
							</li>
						))}
					</ul>
					<p className="dim hw-hint">
						Tick a thread to add its line to the usage, clock and idle charts
						(the average is always drawn).
					</p>
					<Charts>
						<ChartBox title="CPU usage">
							<HwChart
								{...chart}
								title="CPU usage"
								lines={lines("usage", "Average")}
								unit="%"
								dec={1}
								max={100}
								ticks={[50]}
							/>
						</ChartBox>
						<ChartBox title="Clock speed">
							{clockReason ? (
								<p className="dim hw-reason">{clockReason}</p>
							) : (
								<HwChart
									{...chart}
									title="Clock speed"
									lines={lines("mhz", "Average")}
									unit="MHz"
									dec={0}
									floor={1000}
								/>
							)}
						</ChartBox>
						<ChartBox title="Idle depth">
							{idleReason ? (
								<p className="dim hw-reason">{idleReason}</p>
							) : (
								<>
									<HwChart
										{...chart}
										title="Idle depth"
										lines={lines("c3", "Average")}
										unit="%"
										dec={1}
										max={100}
										ticks={[50]}
									/>
									<p className="dim hw-hint">
										Share of the time the thread slept in its deepest state.
										Higher is better for power.
									</p>
								</>
							)}
						</ChartBox>
						<ChartBox
							title={amd ? "Package temperature (Tctl)" : "Package temperature"}
						>
							{tempReason ? (
								<p className="dim hw-reason">{tempReason}</p>
							) : temp ? (
								<>
									<HwChart
										{...chart}
										title="Package temperature"
										lines={[
											{
												label: amd ? "Tctl" : "Package",
												points: data.points("cpu.temp.tctl"),
											},
										]}
										unit="°C"
										dec={0}
										floor={40}
										ticks={[warning]}
									/>
									<p className="hw-warn">
										<span>
											Now{" "}
											<b
												className={
													temp.celsius >= warning ? "is-hot" : undefined
												}
											>
												{celsius(temp.celsius)}
											</b>
										</span>
										<span className="dim">
											Warning level {celsius(warning)}
											{temp.highCelsius === null
												? " (assumed: this sensor reports no limit)"
												: " (the sensor's own limit)"}
										</span>
									</p>
									{amd ? (
										<p className="dim hw-hint">
											This CPU reports one package temperature (Tctl) and no
											per-core value, so there is no temperature per core to
											show.
										</p>
									) : null}
								</>
							) : (
								<p className="dim hw-reason">
									{box ?? "This host"} reports no CPU package temperature.
								</p>
							)}
						</ChartBox>
					</Charts>
				</div>
			)}
			<h2 className="hw-h">Power profile</h2>
			<Kv
				compact
				items={[
					{ k: "Processor", value: facts?.cpuModel ?? "not reported" },
					{
						k: "Threads",
						value: facts
							? `${facts.threadCount} threads on ${facts.coreCount} cores`
							: "-",
					},
					{ k: "P-state mode", value: facts?.pstateMode ?? "not reported" },
					{ k: "Governor", value: facts?.governor ?? "not reported" },
					{ k: "Boost", value: facts?.boost ?? "not reported" },
					{
						k: "Energy profile",
						value: facts?.energyProfile ?? "not reported",
					},
				]}
			/>
		</HwSection>
	);
}
