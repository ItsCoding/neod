import type {
	BandwidthPoint,
	SpeedtestLive,
	SpeedtestPhase,
	SpeedtestPoints,
	SpeedtestRun,
} from "@neo/shared";
import type { ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import {
	clockText,
	formatBytes,
	formatLoss,
	formatMbps,
	formatMs,
	percentile,
} from "./format";
import { RunCurve } from "./RunCurve";

/** The numbers a run shows: the stored ones, or for a run in progress what its points say so far. */
type Figures = {
	downBps: number | null;
	upBps: number | null;
	latencyMs: number | null;
	jitterMs: number | null;
	latencyDownMs: number | null;
	jitterDownMs: number | null;
	latencyUpMs: number | null;
	jitterUpMs: number | null;
	loss: number | null;
	lossReason: string | null;
	points: SpeedtestPoints | null;
};

/** Requests under 10 ms do not count toward the bandwidth, as on the server. */
const MIN_REQUEST_MS = 10;

const rateOf = (points: BandwidthPoint[], dir: "down" | "up") =>
	percentile(
		points
			.filter(
				(p) => p.dir === dir && p.durationMs >= MIN_REQUEST_MS && p.bps > 0,
			)
			.map((p) => p.bps),
		90,
	);

function liveFigures(live: SpeedtestLive): Figures {
	const { bandwidth, latency } = live.points;
	const median = (kind: "idle" | "down" | "up") =>
		percentile(
			latency.filter((p) => p.kind === kind).map((p) => p.ms),
			50,
		);
	return {
		downBps: rateOf(bandwidth, "down"),
		upBps: rateOf(bandwidth, "up"),
		latencyMs: median("idle"),
		jitterMs: null,
		latencyDownMs: median("down"),
		jitterDownMs: null,
		latencyUpMs: median("up"),
		jitterUpMs: null,
		loss: null,
		lossReason: null,
		points: live.points,
	};
}

const figuresOf = (run: SpeedtestRun): Figures => run;

const TRIGGER = { schedule: "Scheduled", manual: "Manual" } as const;

function Block({
	label,
	main,
	loaded,
	note,
}: {
	label: string;
	main: string;
	loaded?: [string, string];
	note?: ReactNode;
}) {
	return (
		<section className="sp-block" aria-label={label}>
			<div className="sp-block-h">{label}</div>
			<div className="sp-block-v">{main}</div>
			{loaded ? (
				<div className="sp-block-sub">
					<span>↓ {loaded[0]}</span>
					<span>↑ {loaded[1]}</span>
				</div>
			) : null}
			{note ? <div className="sp-block-note muted t12">{note}</div> : null}
		</section>
	);
}

/** The steps of a run in the order the server takes them; `done` is the end, not a step of its own. */
const PHASES: { phase: SpeedtestPhase; label: string }[] = [
	{ phase: "latency", label: "Latency" },
	{ phase: "loss", label: "Packet loss" },
	{ phase: "download", label: "Download" },
	{ phase: "upload", label: "Upload" },
];

/**
 * Where a running test is (design rule 6): a bar that fills step by step (latency, packet loss, download, upload), the step
 * names under it with the current one marked, what the server says it is doing, and what has moved so far.
 */
function PhaseBar({ live }: { live: SpeedtestLive }) {
	const index = PHASES.findIndex((p) => p.phase === live.phase);
	const done = live.phase === "done" ? PHASES.length : Math.max(0, index);
	return (
		<div className="sp-progress" role="status">
			<Progress
				thin
				value={done}
				max={PHASES.length}
				label={live.label}
				right={`Step ${Math.min(done + 1, PHASES.length)} of ${PHASES.length}`}
			/>
			<ol className="sp-phases" aria-label="Steps of the test">
				{PHASES.map((p, i) => (
					<li
						key={p.phase}
						data-state={i < done ? "done" : i === done ? "current" : "next"}
						aria-current={i === done ? "step" : undefined}
					>
						{p.label}
					</li>
				))}
			</ol>
			<span className="muted t12">
				{formatBytes(live.bytesDown + live.bytesUp)} moved so far
			</span>
		</div>
	);
}

const ERROR_TITLE = {
	partial: "The test stopped early",
	failed: "The test failed",
	skipped: "The test was skipped",
} as const;

/**
 * The run on top of the Speed tab: download and upload as large numbers with the speed of each request, latency and jitter
 * (idle, and under load in each direction), packet loss, the error of a run that did not finish, and Run now. While a run goes
 * the strip shows its step and its points are drawn as they arrive.
 */
export function LatestRun({
	run,
	live,
	title = "Latest run",
	busy = false,
	going = false,
	schedule,
	onRunNow,
}: {
	run: SpeedtestRun | null;
	live: SpeedtestLive | null;
	title?: string;
	/** A start was just asked for and the server has not answered yet. */
	busy?: boolean;
	/** A run goes on, also when `live` is not shown because another run is picked. */
	going?: boolean;
	/** "last run 14:00 · next 20:00": the line sits inside the card, under its title. */
	schedule?: ReactNode;
	onRunNow: () => void;
}) {
	const running = live !== null || going;
	const runNow = (
		<Button
			variant="primary"
			icon="play"
			disabled={running || busy}
			loading={busy && !running}
			onClick={onRunNow}
		>
			Run now
		</Button>
	);
	if (!run && !live)
		return (
			<Card title={title} actions={runNow}>
				{schedule}
				<Empty
					icon="activity"
					title="Nothing measured yet"
					text="Start a test now, or wait for the next scheduled one."
				/>
			</Card>
		);
	const f: Figures = live ? liveFigures(live) : figuresOf(run as SpeedtestRun);
	const subtitle = live
		? "Running now"
		: run
			? `${TRIGGER[run.trigger]} · ${clockText(run.startedAt)}`
			: undefined;
	const points = f.points?.bandwidth ?? [];
	return (
		<Card title={title} subtitle={subtitle} actions={runNow}>
			<div className="stack-16">
				{schedule}
				{live ? <PhaseBar live={live} /> : null}
				{!live && run && run.error && run.status !== "ok" ? (
					<Banner
						kind={
							run.status === "skipped"
								? "info"
								: run.status === "partial"
									? "warn"
									: "error"
						}
						title={ERROR_TITLE[run.status]}
					>
						{run.error}
					</Banner>
				) : null}
				<div className="sp-speeds">
					<section aria-label="Download" className="sp-speed">
						<div className="sp-block-h">Download</div>
						<div className="sp-big">{formatMbps(f.downBps)}</div>
						<RunCurve points={points} p90={f.downBps} dir="down" />
					</section>
					<section aria-label="Upload" className="sp-speed">
						<div className="sp-block-h">Upload</div>
						<div className="sp-big">{formatMbps(f.upBps)}</div>
						<RunCurve points={points} p90={f.upBps} dir="up" />
					</section>
				</div>
				<div className="sp-blocks">
					<Block
						label="Latency"
						main={formatMs(f.latencyMs)}
						loaded={[formatMs(f.latencyDownMs), formatMs(f.latencyUpMs)]}
					/>
					<Block
						label="Jitter"
						main={formatMs(f.jitterMs)}
						loaded={[formatMs(f.jitterDownMs), formatMs(f.jitterUpMs)]}
					/>
					<Block
						label="Packet loss (ICMP)"
						main={formatLoss(f.loss)}
						note={f.loss === null ? f.lossReason : null}
					/>
				</div>
			</div>
		</Card>
	);
}
