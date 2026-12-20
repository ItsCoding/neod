import type {
	BackupItemState,
	BackupItemView,
	BackupsSummary,
} from "@neo/shared";
import clsx from "clsx";
import { useGo } from "@/components/shell/nav";
import { StatusDot } from "@/components/ui/status-dot";
import { formatBytes, timeAgo, useZone, whenWords } from "../shell/format";
import { COVERAGE_ORDER, plural, STATE_LABEL } from "../shell/model";

/** The five states with their counts: a click shows only that state (and a second click, all). */
export function CoverageCard({
	summary,
	items,
	filter,
	onFilter,
}: {
	summary: BackupsSummary;
	items: readonly BackupItemView[];
	filter: BackupItemState | null;
	onFilter: (state: BackupItemState | null) => void;
}) {
	const go = useGo();
	const zone = useZone();
	const now = Date.now();
	const repo = summary.repository;
	const next = summary.nextRun;
	const nextNames = next
		? items.filter((item) => item.nextRunAt === next.at).map((i) => i.name)
		: [];
	const first = nextNames[0];
	return (
		<section className="card bk-cov" aria-label="Coverage">
			<div className="bk-cov-s">
				{COVERAGE_ORDER.filter(
					// a column that only a cloud account ever fills is shown while it has something
					(s) => s !== "signin" || (summary.counts.signin ?? 0) > 0,
				).map((state) => {
					const n = summary.counts[state] ?? 0;
					return (
						<button
							key={state}
							type="button"
							className={clsx(
								"bk-stat",
								`is-${state}`,
								filter === state && "on",
								n === 0 && "is-zero",
							)}
							aria-pressed={filter === state}
							onClick={() => onFilter(filter === state ? null : state)}
						>
							<b>{n}</b>
							<span>{STATE_LABEL[state]}</span>
						</button>
					);
				})}
			</div>
			<div className="bk-cov-m">
				<div className="bk-cov-i">
					<span className="l">Next run</span>
					{next ? (
						<>
							<b>{whenWords(next.at, now, zone)}</b>
							<i>
								{first ?? plural(next.itemCount, "item")}
								{next.itemCount > 1 ? `, then ${next.itemCount - 1} more` : ""}
							</i>
						</>
					) : (
						<>
							<b>Nothing scheduled</b>
							<i>
								{repo.state === "missing" || repo.state === "no-share"
									? "Create the repository first"
									: "Every schedule is off"}
							</i>
						</>
					)}
				</div>
				{/* biome-ignore lint/a11y/useSemanticElements: a card-sized target holding two lines of text; a real button would flatten them */}
				<div
					className="bk-cov-i bk-cov-r"
					role="button"
					tabIndex={0}
					aria-label="Repository, open Storage"
					onClick={() => go("/backups/storage")}
					onKeyDown={(event) => {
						if (event.key === "Enter" || event.key === " ") {
							event.preventDefault();
							go("/backups/storage");
						}
					}}
				>
					<span className="l">Repository</span>
					{repo.state === "ready" ? (
						<>
							<b>
								<StatusDot kind="running" /> Reachable
							</b>
							<i>
								{repo.bytes !== null ? `${formatBytes(repo.bytes)} · ` : ""}
								{repo.snapshots !== null
									? `${plural(repo.snapshots, "backup")} · `
									: ""}
								{repo.lastCheckAt
									? `checked ${timeAgo(repo.lastCheckAt)}`
									: "not checked yet"}
							</i>
						</>
					) : repo.state === "unreachable" ? (
						<>
							<b className="bad-t">
								<StatusDot kind="error" /> Not reachable
							</b>
							<i>
								{repo.share
									? `The share ${repo.share} is not mounted`
									: "The share is not mounted"}
							</i>
						</>
					) : (
						<>
							<b className="warn-t">Not set up</b>
							<i>No repository yet</i>
						</>
					)}
				</div>
			</div>
		</section>
	);
}
