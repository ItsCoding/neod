import type { Deployment, JobStep } from "@neo/shared";
import {
	type KeyboardEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { formatDuration, formatWhen } from "@/features/docker/format";
import { lineClass, useJob, useJobLog } from "@/features/docker/JobLog";
import { Highlight } from "@/features/docker/logs/LogView";
import { downloadText } from "@/features/docker/StackMenu";
import {
	BODY_PAD,
	findMatches,
	type LevelFilter,
	LINE_HEIGHT,
	levelOfLine,
	passesLevel,
	windowOf,
} from "@/features/docker/stack/deployment-log-lines";
import { StateBadge } from "@/features/docker/stack/deployment-text";
import { copyText } from "@/lib/hooks";

/** Closer to the bottom than this (px) counts as "at the bottom": the log follows again. */
const BOTTOM_SLACK = 24;
/** The height assumed for the log body until it has been measured (and where nothing can be: no layout engine). */
const FALLBACK_VIEWPORT = 600;

const FILTER_SUFFIX: Record<LevelFilter, string> = {
	all: "",
	warn: "-warnings",
	error: "-errors",
};

function StepList({ steps }: { steps: JobStep[] }) {
	return (
		<ul className="dkr-checks card" aria-label="Steps">
			{steps.map((step) => (
				<li
					key={step.label}
					className={
						step.state === "done"
							? "is-ok"
							: step.state === "failed"
								? "is-bad"
								: undefined
					}
				>
					<Icon
						name={
							step.state === "done"
								? "check-circle"
								: step.state === "running"
									? "loader"
									: step.state === "failed"
										? "x-circle"
										: "circle"
						}
						size="sm"
						spin={step.state === "running"}
					/>
					<div>
						<b>{step.label}</b>
						<span className="sr-only"> ({step.state})</span>
					</div>
				</li>
			))}
		</ul>
	);
}

/** The line's own style (a command, an error) plus the level read from its words. */
function classOf(line: string): string {
	const base = lineClass(line);
	const level = levelOfLine(line);
	if (level === "error" && !base.includes("is-err")) return `${base} is-err`;
	if (level === "warn") return `${base} is-warn`;
	return base;
}

/**
 * The stored log of one deploy or stack action: the lines from `jobs.logTail` (a running job streams, a final one is
 * read in full), the steps of the job, a search (next and previous match), a level filter, Copy and Download. It follows
 * the newest line until the reader scrolls up, and follows again at the bottom or on "Follow". Lines are drawn as plain
 * text, and only a window of them: rows are one fixed height, so a log of any length costs the same to draw.
 *
 * The level filter hides lines (levels are read from the words of a line, which the log does not carry otherwise); the
 * search marks and visits matches among the lines that are shown. Copy and Download carry the lines that are shown.
 */
export function DeploymentLog({
	stack,
	entry,
	timeZone,
	title,
}: {
	stack: string;
	entry: Deployment;
	timeZone?: string;
	/** The heading, e.g. "r3 · Deploy". */
	title: string;
}) {
	const toast = useToast();
	const { job, linkError } = useJob(entry.jobId);
	const { lines, final, missing } = useJobLog(entry.jobId);
	const [follow, setFollow] = useState(true);
	const [query, setQuery] = useState("");
	const [level, setLevel] = useState<LevelFilter>("all");
	const [hit, setHit] = useState(0);
	const [scrollTop, setScrollTop] = useState(0);
	const [viewport, setViewport] = useState(0);
	const body = useRef<HTMLDivElement>(null);

	const running = job
		? job.state === "queued" || job.state === "running"
		: entry.state === "running";

	const shown = useMemo(
		() =>
			level === "all"
				? lines
				: lines.filter((line) => passesLevel(levelOfLine(line), level)),
		[lines, level],
	);
	const matches = useMemo(() => findMatches(shown, query), [shown, query]);
	const matchSet = useMemo(() => new Set(matches), [matches]);
	const current = matches.length > 0 ? Math.min(hit, matches.length - 1) : -1;
	const currentLine = current >= 0 ? (matches[current] as number) : -1;

	const height = viewport > 0 ? viewport : FALLBACK_VIEWPORT;
	const { start, end } = windowOf({
		total: shown.length,
		scrollTop,
		viewport: height,
		tail: follow,
	});

	// The size of the log body, for the window of rows (a browser measures it; a test has no layout).
	useEffect(() => {
		const el = body.current;
		if (!el) return;
		const read = () => setViewport(el.clientHeight);
		read();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(read);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: scroll when lines arrive
	useEffect(() => {
		const el = body.current;
		if (follow && el) el.scrollTop = el.scrollHeight;
	}, [follow, shown.length]);

	const onScroll = useCallback(() => {
		const el = body.current;
		if (!el) return;
		setScrollTop(el.scrollTop);
		const atBottom =
			el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
		setFollow(atBottom);
	}, []);

	/** Puts a line of the shown list in the middle of the log body, and stops following. */
	const reveal = (index: number) => {
		const el = body.current;
		if (!el) return;
		const top = Math.max(
			0,
			BODY_PAD + index * LINE_HEIGHT - Math.floor(height / 2),
		);
		setFollow(false);
		el.scrollTop = top;
		setScrollTop(top);
	};
	const visit = (to: number) => {
		if (matches.length === 0) return;
		const next = (to + matches.length) % matches.length;
		setHit(next);
		reveal(matches[next] as number);
	};
	const onSearch = (value: string) => {
		setQuery(value);
		setHit(0);
		const first = findMatches(shown, value)[0];
		if (first !== undefined) reveal(first);
	};
	const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		visit(current + (event.shiftKey ? -1 : 1));
	};

	const filename = `${stack}-${entry.rev !== null ? `r${entry.rev}` : (entry.action ?? "action")}-${entry.jobId}${FILTER_SUFFIX[level]}.log`;
	const text = () => `${shown.join("\n")}\n`;

	const failureText =
		entry.state === "failed" ||
		entry.state === "cancelled" ||
		entry.state === "interrupted"
			? job?.message || entry.message
			: "";
	const filtered = level !== "all";

	return (
		<section className="dkr-dep-view" aria-label={`Log of ${title}`}>
			<div className="dkr-dep-vh">
				<h2>{title}</h2>
				<StateBadge state={running ? "running" : entry.state} />
				<span className="grow" />
				<Button
					size="sm"
					icon="copy"
					disabled={shown.length === 0}
					onClick={() => {
						void copyText(text());
						toast(
							filtered
								? `${shown.length} line${shown.length === 1 ? "" : "s"} copied`
								: "Log copied",
							{ kind: "success" },
						);
					}}
				>
					Copy
				</Button>
				<Button
					size="sm"
					icon="download"
					disabled={shown.length === 0}
					onClick={() => downloadText(filename, text())}
				>
					Download
				</Button>
			</div>
			<p className="dkr-dep-vm">
				Started {formatWhen(entry.startedAt, Date.now(), timeZone)}
				{" · "}
				{running ? "running" : formatDuration(entry.durationMs)}
				{entry.commit ? (
					<>
						{" · "}
						<span className="mono" title={entry.commit}>
							{entry.commit.slice(0, 8)}
						</span>
					</>
				) : null}
			</p>
			{job?.steps.length ? <StepList steps={job.steps} /> : null}
			{failureText ? (
				<Banner kind="error" title="It did not finish">
					{failureText}
				</Banner>
			) : null}
			{linkError ? <Banner kind="warn">{linkError}</Banner> : null}
			<div className="dkr-ltools dkr-dep-tools">
				<div className="dkr-search">
					<Input
						type="search"
						icon="search"
						value={query}
						placeholder="Search this log…"
						aria-label="Search this log"
						onChange={(e) => onSearch(e.target.value)}
						onKeyDown={onSearchKey}
					/>
				</div>
				<span className="row g8">
					<Button
						size="sm"
						icon="arrow-up"
						aria-label="Previous match"
						disabled={matches.length === 0}
						onClick={() => visit(current - 1)}
					/>
					<Button
						size="sm"
						icon="arrow-down"
						aria-label="Next match"
						disabled={matches.length === 0}
						onClick={() => visit(current + 1)}
					/>
					<span className="dkr-dl-t" aria-live="polite">
						{query.trim() === ""
							? ""
							: matches.length === 0
								? "No matches"
								: `${current + 1} of ${matches.length}`}
					</span>
				</span>
				<Segmented
					label="Level"
					value={level}
					onValueChange={(v) => {
						setLevel(v as LevelFilter);
						setHit(0);
					}}
					options={[
						{ value: "all", label: "All" },
						{ value: "warn", label: "Warn+" },
						{ value: "error", label: "Errors" },
					]}
				/>
			</div>
			{filtered ? (
				<p className="help">
					Only lines that read as{" "}
					{level === "error" ? "errors" : "warnings or errors"} are shown,
					judged by their words (error, failed, denied, warning, deprecated …).
					Copy and Download carry what is shown.
				</p>
			) : null}
			<div className="dkr-dl dkr-dep-log">
				<div className="dkr-dl-h">
					<b>{filename}</b>
					<span className="dkr-dl-t">
						{filtered
							? `${shown.length} of ${lines.length} lines`
							: `${lines.length} line${lines.length === 1 ? "" : "s"}`}
					</span>
					{running && !follow ? (
						<span className="dkr-dl-t" role="status">
							Paused
						</span>
					) : null}
					<Button
						size="sm"
						icon="arrow-down"
						className="dkr-tg"
						aria-pressed={follow}
						onClick={() => setFollow(!follow)}
					>
						Follow
					</Button>
				</div>
				<div
					className="dkr-dl-b dkr-dep-b scroll-thin"
					ref={body}
					onScroll={onScroll}
					role="log"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable log must be reachable by keyboard
					tabIndex={0}
					aria-label="Deployment log"
					aria-live="off"
				>
					{missing ? (
						<div className="dkr-dl-l is-dim">
							This log is no longer kept on the host.
						</div>
					) : lines.length === 0 ? (
						<div className="dkr-dl-l is-dim">
							{final || !running ? (
								"This job wrote no output."
							) : (
								<>
									<Icon name="loader" size="xs" spin /> Waiting for output…
								</>
							)}
						</div>
					) : shown.length === 0 ? (
						<div className="dkr-dl-l is-dim">
							No line reads as{" "}
							{level === "error" ? "an error" : "a warning or an error"}. Switch
							the level to All to see the whole log.
						</div>
					) : (
						<>
							<div style={{ height: start * LINE_HEIGHT }} aria-hidden="true" />
							{shown.slice(start, end).map((line, i) => {
								const index = start + i;
								return (
									<div
										key={index}
										className={`${classOf(line)}${index === currentLine ? " is-hit" : ""}`}
										data-match={matchSet.has(index) ? "true" : undefined}
									>
										{matchSet.has(index) ? (
											<Highlight text={line} term={query} />
										) : (
											line
										)}
									</div>
								);
							})}
							<div
								style={{ height: (shown.length - end) * LINE_HEIGHT }}
								aria-hidden="true"
							/>
						</>
					)}
				</div>
			</div>
		</section>
	);
}
