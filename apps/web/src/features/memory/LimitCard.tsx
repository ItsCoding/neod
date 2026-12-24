import type {
	ForecastBasis,
	MemoryLimit,
	MemoryLimitWindow,
} from "@neo/shared";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import {
	left,
	STALE_MS,
	sentence,
	stamp,
	stampLong,
	verdictOf,
	WINDOW_NAMES,
	when,
} from "./usage-model";

// One limit as Claude Code last reported it: the percentage, when it resets, and where the pace leads (an estimate). What is
// not known is a dash, never 0 %.

export function LimitCard({
	window,
	limit,
	account,
	basis,
	now,
}: {
	window: MemoryLimitWindow;
	limit: MemoryLimit | undefined;
	/** Set where computers use more than one Claude account: whose this is. */
	account?: string;
	basis: ForecastBasis;
	now: number;
}) {
	const [title] = WINDOW_NAMES[window];
	const label = account ? `${title}, account of ${account}` : title;
	const percent = limit?.percent ?? null;
	const head = (badge: React.ReactNode) => (
		<div className="us-lh">
			<h2>{title}</h2>
			{badge}
		</div>
	);
	if (!limit || percent === null)
		return (
			<section className="card card-b" aria-label={label}>
				{head(
					<Badge>
						<Icon name="info" size="xs" />
						Not known
					</Badge>,
				)}
				<div className="us-big">
					<b>—</b>
				</div>
				<p className="us-say">
					{limit
						? `The last window ended ${limit.resetsAt ? when(limit.resetsAt, now) : "since"}. neod has no reading of a new one.`
						: "Claude Code has not reported this limit to any of your computers, so neod does not show a number."}
				</p>
			</section>
		);
	const f = limit.forecast;
	const verdict = verdictOf(limit);
	const ghost = f ? Math.max(0, Math.min(100, f.projected) - percent) : 0;
	const stale = now - limit.asOf > STALE_MS;
	return (
		<section className="card card-b" aria-label={label}>
			{head(
				verdict ? (
					<Badge kind={verdict.badge}>
						<Icon name={verdict.icon} size="xs" />
						{verdict.word}
					</Badge>
				) : null,
			)}
			{account ? <p className="us-fine">Account of {account}</p> : null}
			<div className="us-big">
				<b>{Math.round(percent)} %</b>
				<span>
					used
					{stale ? (
						<span className="dim"> as of {stamp(limit.asOf)}</span>
					) : null}
				</span>
			</div>
			{/* biome-ignore lint/a11y/useSemanticElements: a meter element cannot be styled with the forecast beside it */}
			<div
				className={f?.verdict === "reached" ? "us-meter is-full" : "us-meter"}
				role="meter"
				aria-label={title}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={Math.min(100, percent)}
				aria-valuetext={`${Math.round(percent)} % used${ghost ? `, about ${Math.round(percent + ghost)} % expected at the reset` : ""}`}
			>
				<i style={{ width: `${Math.min(100, percent)}%` }} />
				{ghost ? (
					<u style={{ left: `${percent}%`, width: `${ghost}%` }} />
				) : null}
			</div>
			{limit.resetsAt ? (
				<p className="us-reset">
					<Icon name="refresh" size="xs" />
					Resets {when(limit.resetsAt, now)} · in {left(limit.resetsAt - now)}
				</p>
			) : null}
			{f ? (
				<>
					<p className="us-say">
						{sentence(limit, now)}
						{stale
							? ` That counts on nothing having been used since ${stampLong(limit.asOf)}.`
							: ""}
					</p>
					<p className="us-fine">
						Estimate from{" "}
						{basis === "recent"
							? "the last 2 hours"
							: "the average since the window started"}
						.
						{f.verdict === "ok" || f.verdict === "reached"
							? ""
							: ` To last until the reset: at most ${f.safeRate.toFixed(1)} % an hour (now ${f.rate.toFixed(1)} %).`}
					</p>
				</>
			) : null}
		</section>
	);
}
