import type { SpeedtestRun, SpeedtestState } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { Details } from "./Details";
import { clockText } from "./format";
import { HistorySection } from "./HistorySection";
import { LatestRun } from "./LatestRun";
import { LocationCard } from "./LocationCard";
import { QualityScores } from "./QualityScores";
import {
	useHistory,
	useLatestRun,
	useRun,
	useRunNow,
	useSpeedtestState,
} from "./queries";
import "./speedtest.css";

/**
 * "last run 14:00 · next 20:00", "No test yet · Schedule off": each part is its own element so it can be told apart. A slot that
 * is due (the first minutes after neo started, a run going) reads "next soon" or "running now", never a time that has passed.
 */
function ScheduleLine({ state }: { state: SpeedtestState }) {
	const parts: string[] = [];
	parts.push(
		state.lastRunAt === null
			? "No test yet"
			: `last run ${clockText(state.lastRunAt)}`,
	);
	parts.push(
		state.running
			? "running now"
			: state.nextRunAt === null
				? "Schedule off"
				: state.nextRunAt <= Date.now()
					? "next soon"
					: `next ${clockText(state.nextRunAt)}`,
	);
	return (
		<p className="sp-schedule muted t13">
			{parts.map((part, i) => (
				<span key={part}>
					{i > 0 ? <span aria-hidden="true"> · </span> : null}
					<span>{part}</span>
				</span>
			))}
		</p>
	);
}

/**
 * The card on top shows the newest run with numbers. When the run after it failed or was skipped, this says so, with its error:
 * the schedule line names the time of that run, and the top would otherwise show an older one without a word.
 */
function LastTestNote({
	state,
	latest,
}: {
	state: SpeedtestState;
	latest: SpeedtestRun | null;
}) {
	// the same query as the history section's first range
	const history = useHistory("7d");
	const at = state.lastRunAt;
	if (at === null || state.running || (latest && latest.startedAt >= at))
		return null;
	const row = history.data?.runs.find((r) => r.startedAt === at);
	if (!row || row.status === "ok" || row.status === "partial") return null;
	return (
		<Banner
			kind={row.status === "skipped" ? "info" : "error"}
			title={`The last test (${clockText(at)}) ${row.status === "skipped" ? "was skipped" : "failed"}`}
		>
			{row.error ?? undefined}
		</Banner>
	);
}

/**
 * The Speed page of the Network app: the line's last measurement against Cloudflare's edge with its history. The top is the
 * latest run (or the run picked in the table below), where the server is and how well the line suits streaming, gaming and
 * calls; then the history, the table of runs and the measurement details.
 */
export function SpeedTab() {
	const state = useSpeedtestState();
	const latest = useLatestRun();
	const runNow = useRunNow();
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const picked = useRun(selectedId);
	if (state.isError && state.data === undefined)
		return (
			<Banner
				kind="error"
				title="The speed test does not answer"
				action={
					<RetryButton
						loading={state.isFetching}
						onClick={() => void state.refetch()}
					/>
				}
			>
				If it stays like this, look at the neod service log.
			</Banner>
		);
	if (!state.data || latest.data === undefined)
		return (
			<div className="sp" aria-busy="true">
				<Skeleton lines={5} />
			</div>
		);
	// a picked run that is still loading, or gone, shows the latest one meanwhile
	const pickedRun = selectedId !== null ? (picked.data ?? null) : null;
	const run = pickedRun ?? latest.data;
	const live = pickedRun ? null : state.data.running;
	return (
		<div className="sp stack-16">
			{pickedRun ? (
				<div className="sp-top">
					<Button
						size="sm"
						variant="ghost"
						icon="arrow-left"
						onClick={() => setSelectedId(null)}
					>
						Back to latest
					</Button>
				</div>
			) : null}
			<LastTestNote state={state.data} latest={latest.data} />
			<LatestRun
				run={run}
				live={live}
				schedule={<ScheduleLine state={state.data} />}
				going={state.data.running !== null}
				title={pickedRun ? "Selected run" : "Latest run"}
				busy={runNow.isPending}
				onRunNow={() => runNow.mutate()}
			/>
			{run ? (
				<div className="sp-split">
					<LocationCard run={run} />
					<QualityScores scores={run.scores} />
				</div>
			) : null}
			<HistorySection
				selectedId={pickedRun?.id ?? null}
				onSelect={setSelectedId}
			/>
			{run && !live ? <Details run={run} /> : null}
		</div>
	);
}
