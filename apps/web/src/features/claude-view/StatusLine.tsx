import type { LiveStatus, SessionSummary } from "@neo/server";
import { claudeFailedText } from "@neo/shared";

/** The one line that says what Claude Code is doing. `unknown` and a missing status fall back to the transcript's own guess. */
export function statusLabel(
	status: LiveStatus | null,
	summary: SessionSummary | null,
	computer?: string,
): string {
	switch (status?.state) {
		case "busy":
			return "Working";
		case "idle":
			if (status.failed) return `Stopped: ${claudeFailedText(status.failed)}`;
			return status.pausedForBackground
				? "Idle, background work still running"
				: "Idle";
		case "waiting":
			return status.waitingFor
				? `Waiting for you (${status.waitingFor})`
				: "Waiting for you";
		case "none":
			return "Claude Code is not running in this session";
		case "unreachable":
			return computer
				? `${computer} is away, retrying`
				: "Machine not reachable, retrying";
		default:
			if (!summary) return "Connecting";
			return summary.turn === "working"
				? "Working"
				: summary.turn === "idle"
					? "Idle"
					: "Unknown";
	}
}

/** The sticky line above the thread: state, model, context, cost, permission mode and anything the owner should distrust. */
export function StatusLine({
	status,
	summary,
	skipped,
	onShowTerminal,
	onShowScreen,
	onSearch,
	answerButton = true,
	computer,
}: {
	status: LiveStatus | null;
	summary: SessionSummary | null;
	skipped: number;
	onShowTerminal: () => void;
	/** Opens the screen sheet (the pane as text), with no command behind it. */
	onShowScreen?: () => void;
	/** Opens the search in the thread. */
	onSearch?: () => void;
	/** The "Answer in the terminal" button; the banner above shows it (or the approval card answers) while it is off. */
	answerButton?: boolean;
	/** The name of the saved server, when the session is on one. */
	computer?: string;
}) {
	const tone = status?.state ?? "unknown";
	const context =
		summary && summary.contextTokens > 0
			? `${Math.round(summary.contextTokens / 1000)}k context`
			: null;
	return (
		<div className="cv-status" role="status">
			<div className="cv-status-main">
				<span className={`cv-state is-${tone}`} aria-hidden="true" />
				<b>{statusLabel(status, summary, computer)}</b>
				{summary?.model ? (
					<span className="cv-meta">{summary.model}</span>
				) : null}
				{context ? <span className="cv-meta">{context}</span> : null}
				{summary?.costUSD !== undefined ? (
					<span className="cv-meta">{`$${summary.costUSD.toFixed(2)}`}</span>
				) : null}
				{summary?.permissionMode ? (
					<span className="cv-chip">{summary.permissionMode}</span>
				) : null}
				{status?.state === "waiting" && answerButton ? (
					<button type="button" className="cv-more" onClick={onShowTerminal}>
						Answer in the terminal
					</button>
				) : null}
				{onSearch ? (
					<button type="button" className="cv-more" onClick={onSearch}>
						Search
					</button>
				) : null}
				{onShowScreen &&
				status &&
				status.state !== "none" &&
				status.state !== "unreachable" ? (
					<button type="button" className="cv-more" onClick={onShowScreen}>
						Show terminal screen
					</button>
				) : null}
			</div>
			{status?.ambiguous ? (
				<div className="cv-warn">
					Several Claude sessions in this pane, showing the newest
				</div>
			) : null}
			{status?.newerThanTested ? (
				<div className="cv-warn">
					{`View may be incomplete: ${status.version ? `Claude Code ${status.version}` : "Claude Code"} is newer than tested`}
				</div>
			) : null}
			{skipped > 0 ? (
				<div className="cv-warn">
					{`${skipped} ${skipped === 1 ? "line" : "lines"} could not be read`}
				</div>
			) : null}
		</div>
	);
}
