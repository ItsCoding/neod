import type { TakeoutActive } from "@neo/shared";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { trpcClient } from "@/lib/trpc";
import { formatBytes } from "../shell/format";
import { StepList } from "../shell/job-progress";
import { useTakeout, useTakeoutCall } from "./queries";

const count = (n: number) => n.toLocaleString("en-US");

/** What is counted so far; numbers only (no file name leaves the worker). */
function countWords(active: TakeoutActive): string | null {
	const p = active.progress;
	if (!p) return null;
	return [
		...(p.part !== null && p.parts !== null
			? [`Part ${count(p.part)} of ${count(p.parts)}`]
			: []),
		p.total
			? `${count(p.done)} of ${count(p.total)} files`
			: `${count(p.done)} files`,
		...(p.bytes > 0 ? [formatBytes(p.bytes)] : []),
		...(p.refused > 0 ? [`${count(p.refused)} not kept`] : []),
	].join(" · ");
}

/** The step that runs now, in words; before the job has said anything, that it starts. */
const caption = (active: TakeoutActive): string =>
	active.steps.filter((s) => s.state === "running").at(-1)?.label ??
	(active.kind === "survey" ? "Looking at the folder…" : "Starting…");

/** What the running job is doing: its named steps, a bar, the counts, the last things it said, and Stop. Nothing when idle. */
export function TakeoutRunPanel() {
	const active = useTakeout().data?.active;
	const stop = useTakeoutCall(() => trpcClient.backups.takeout.stop.mutate());
	if (!active) return null;
	const counts = countWords(active);
	return (
		<div className="stack-12" data-testid="bk-takeout-run">
			<div className="row between wrap-f g8">
				<span role="status" aria-live="polite">
					{caption(active)}
				</span>
				<Button
					size="sm"
					icon="stop"
					loading={stop.isPending}
					onClick={() => stop.mutate(undefined)}
				>
					Stop
				</Button>
			</div>
			{active.steps.length > 0 ? (
				<StepList steps={active.steps} label="Steps" />
			) : null}
			<Progress
				value={active.percent ?? 0}
				max={100}
				indeterminate={active.percent === null}
				ariaLabel="Progress of the import"
				thin
				{...(active.percent !== null
					? { right: `${Math.round(active.percent)}%` }
					: {})}
			/>
			{counts ? (
				<div className="bk-ic-counts">
					<span>{counts}</span>
				</div>
			) : null}
			{active.lines.length > 0 ? (
				<ul className="bk-ic-lines mono" aria-label="Last messages">
					{active.lines.map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: lines repeat; they are replaced as a whole
						<li key={i}>{line}</li>
					))}
				</ul>
			) : null}
			{stop.problem ? <p className="bk-help">{stop.problem}</p> : null}
		</div>
	);
}
