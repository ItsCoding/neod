import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useJob, useJobLog } from "@/features/docker/JobLog";
import { useAptRun } from "@/features/settings/updates/queries";

/** Where a log comes from: a job (VM upgrade, image update) or an apt run of the host (`updates.apt.run`). */
export type LogSource =
	| { kind: "job"; id: string; title: string }
	| { kind: "apt"; id: string; running: boolean; title: string };

type Shown = { lines: string[]; state: "running" | "done" | "failed" };

function useJobShown(id: string | null): Shown {
	const { job } = useJob(id);
	const { lines, final } = useJobLog(id);
	const state =
		job?.state === "succeeded"
			? "done"
			: job && ["failed", "cancelled", "interrupted"].includes(job.state)
				? "failed"
				: final
					? "done"
					: "running";
	return { lines, state };
}

function useAptShown(id: string | null, running: boolean): Shown {
	const run = useAptRun(id ?? "", running && id !== null);
	const text = run.data?.log ?? "";
	const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
	const state =
		run.data?.state === "succeeded"
			? "done"
			: run.data && run.data.state !== "running"
				? "failed"
				: "running";
	return { lines, state };
}

/** The lines and the state of a run, whichever kind of source it is. */
export function useRunShown(source: LogSource): Shown {
	const jobId = source.kind === "job" ? source.id : null;
	const aptId = source.kind === "apt" ? source.id : null;
	const job = useJobShown(jobId);
	const apt = useAptShown(aptId, source.kind === "apt" && source.running);
	return source.kind === "job" ? job : apt;
}

const logId = (source: LogSource) => `mx-log-${source.id}`;

/**
 * The banner at the top of a target while an install runs (P-28): a spinner, what the run is doing now (the newest line of its
 * log) and a link down to the log. It is gone when the run ends.
 */
export function InstallBanner({
	source,
	title,
}: {
	source: LogSource;
	title: string;
}) {
	const { lines, state } = useRunShown(source);
	if (state !== "running") return null;
	const step = [...lines].reverse().find((line) => line.trim() !== "");
	return (
		<Banner
			kind="info"
			title={title}
			action={
				<Button
					size="sm"
					onClick={() =>
						document
							.getElementById(logId(source))
							?.scrollIntoView({ block: "nearest", behavior: "smooth" })
					}
				>
					Log
				</Button>
			}
		>
			<Icon name="loader" size="xs" spin />{" "}
			{step ? step.trim().slice(0, 160) : "Starting…"}
		</Banner>
	);
}

/**
 * The live log of one run: Follow keeps the newest line in view, Wrap breaks long lines, and the line count. A job's log is
 * streamed (`jobs.logTail`); the host's apt run is read again every few seconds, as Settings > Updates did.
 */
export function RunLog({ source }: { source: LogSource }) {
	const { lines, state } = useRunShown(source);
	const [follow, setFollow] = useState(true);
	const [wrap, setWrap] = useState(false);
	const body = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scroll when lines arrive
	useEffect(() => {
		const el = body.current;
		if (follow && el) el.scrollTop = el.scrollHeight;
	}, [follow, lines]);
	return (
		<div className="logv mx-job" data-testid="mx-runlog" id={logId(source)}>
			<div className="logv-h">
				<b>{source.title}</b>
				<span className="row g8">
					<span className="dim">
						{lines.length} line{lines.length === 1 ? "" : "s"}
					</span>
					<span className={state === "done" ? "ok-t" : undefined}>
						{state === "running"
							? "Running…"
							: state === "done"
								? "Done"
								: "Failed"}
					</span>
					<button
						type="button"
						className="follow"
						aria-pressed={wrap}
						onClick={() => setWrap(!wrap)}
					>
						Wrap
					</button>
					<button
						type="button"
						className="follow"
						aria-pressed={follow}
						onClick={() => setFollow(!follow)}
					>
						<Icon name="arrow-down" size="xs" />
						Follow
					</button>
				</span>
			</div>
			<div
				className={wrap ? "logv-b mx-wrap" : "logv-b"}
				ref={body}
				role="log"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable log must be reachable by keyboard
				tabIndex={0}
				aria-label={`${source.title} log`}
			>
				{lines.length === 0 ? (
					<span className="ll dim">
						{state === "running" ? "Waiting for output…" : "(no output)"}
					</span>
				) : (
					lines.map((line, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: append-only log
						<span key={i} className="ll">
							{line}
						</span>
					))
				)}
			</div>
		</div>
	);
}
