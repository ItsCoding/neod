import type { StackDetail } from "@neo/shared";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import { Card } from "@/components/ui/card";
import { formatCpu } from "@/features/docker/format";
import { useStackSeries } from "@/features/docker/stack/useStackSeries";
import { formatTime } from "@/lib/format";

const MIB = 1e6;
const NICE = [5, 10, 20, 40, 50, 100, 200, 400, 500, 1000, 2000, 4000, 8000];
const niceMax = (v: number, floor: number) =>
	NICE.find((n) => n >= Math.max(v, floor)) ?? v;

const clock = (at: number, timeZone?: string) => formatTime(at, timeZone, true);

/**
 * CPU and memory of the whole stack. The series is built from the `stacks.watch` readings this page receives (the wire
 * has no stored history in this phase), so it shows what arrived since the page opened, at most the one hour kept in memory.
 * There is no range control: it had a single option.
 */
export function ResourceCharts({
	stack,
	timeZone,
}: {
	stack: StackDetail;
	timeZone?: string;
}) {
	const samples = useStackSeries(stack);
	const last = samples.at(-1);
	const cpu = samples.map((s) => s.cpu);
	const mem = samples.map((s) => (s.mem === null ? null : s.mem / MIB));
	const times = samples.map((s) => clock(s.at, timeZone));
	const first = samples[0];
	const span = first && last ? last.at - first.at : 0;
	// The axis counts back from now, like the dummy's (-60m, -30m, now); a short series says seconds.
	const ago = (ms: number) =>
		ms < 1000
			? "now"
			: ms < 90_000
				? `-${Math.round(ms / 1000)}s`
				: `-${Math.round(ms / 60_000)}m`;
	// Under a second the three labels would all read "now" (P-113): no labels until the series is long enough to tell them apart.
	const xlabels =
		samples.length > 1 && span >= 1000 ? [ago(span), ago(span / 2), "now"] : [];
	const peak = (xs: (number | null)[]) =>
		Math.max(0, ...xs.filter((v): v is number => v !== null)) * 1.25;
	const cpuMax = niceMax(peak(cpu), 5);
	const memMax = niceMax(peak(mem), 100);
	return (
		<Card
			title="Resource usage"
			subtitle="CPU and memory for the whole stack, since this page opened (up to the last hour)"
		>
			<div className="dkr-charts">
				<div>
					<div className="dkr-ch-h">
						<span>CPU</span>
						<b className="mono" data-testid="cpu-now">
							{last?.cpu === null || last === undefined
								? "—"
								: formatCpu(last.cpu)}
						</b>
					</div>
					<TimeSeriesChart
						series={[{ data: cpu, label: "CPU", unit: " %", dec: 1 }]}
						max={cpuMax}
						ticks={[Math.round(cpuMax / 2), cpuMax]}
						xlabels={xlabels}
						times={times}
						height={120}
						ariaLabel={`CPU usage of ${stack.name}`}
					/>
				</div>
				<div>
					<div className="dkr-ch-h">
						<span>Memory</span>
						<b className="mono" data-testid="mem-now">
							{last?.mem === null || last === undefined
								? "—"
								: `${Math.round(last.mem / MIB)} MB`}
						</b>
					</div>
					<TimeSeriesChart
						series={[{ data: mem, label: "Memory", unit: " MB", dec: 0 }]}
						max={memMax}
						ticks={[Math.round(memMax / 2), memMax]}
						xlabels={xlabels}
						times={times}
						height={120}
						ariaLabel={`Memory usage of ${stack.name}`}
					/>
				</div>
			</div>
		</Card>
	);
}
