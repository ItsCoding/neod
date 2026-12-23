import type { BackupItemView, BackupRunView } from "@neo/shared";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Badge, Chips } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useItems, useRuns, useSummary } from "../queries";
import {
	BackupsFrame,
	blockerFor,
	runBlock,
	useGate,
} from "../shell/BackupsFrame";
import { useItemDialogs } from "../shell/dialogs";
import { formatBytes, formatTime, useZone } from "../shell/format";
import { RunProgress } from "../shell/job-progress";
import { keptWords } from "../shell/keep";
import {
	dayWord,
	groupByDay,
	inKindFilter,
	KIND_FILTERS,
	KIND_LABEL,
	type KindFilter,
	plural,
	RESULT_BADGE,
	RESULT_FILTERS,
	RESULT_LABEL,
	type ResultFilter,
	resultFilterOf,
	SPACE_HINT,
	TIMELINE_FIRST_DAYS,
} from "../shell/model";
import { itemHref, useReplace } from "../shell/nav";
import { KindTile, LoadError } from "../shell/parts";
import { RunLog } from "../shell/run-log";

const RUN_LIMIT = 200;

function triggerWords(run: BackupRunView): string {
	if (run.kind === "restore") return " · restore";
	if (run.kind === "check") return " · check";
	if (run.trigger === "manual") return " · started by you";
	if (run.trigger === "pre-update") return " · before an update";
	return "";
}

function RunRow({
	run,
	item,
	zone,
	blocked,
	onRetry,
}: {
	run: BackupRunView;
	item: BackupItemView | undefined;
	zone: string | undefined;
	blocked: string | null;
	onRetry: (itemId: string) => void;
}) {
	const go = useGo();
	const result = resultFilterOf(run);
	const problem = result === "failed" || result === "skipped";
	const open = () => item && go(itemHref(item.id));
	const kept = run.pruned ? null : keptWords(run, Date.now(), zone);
	return (
		// biome-ignore lint/a11y/useSemanticElements: the row holds a button of its own; the item name is the link
		<div
			className={`bk-run is-${result}`}
			role="group"
			aria-label={`${item?.name ?? run.itemId}, ${RESULT_LABEL[result]}`}
			data-testid="bk-run"
			data-result={result}
			onClick={(event) => {
				if (!(event.target as HTMLElement).closest("button, a")) open();
			}}
			onKeyDown={(event) => {
				if (event.key === "Enter" && event.target === event.currentTarget)
					open();
			}}
		>
			<span className="bk-run-time">{formatTime(run.startedAt, zone)}</span>
			<span className="bk-run-it">
				<KindTile kind={item?.kind ?? "stack"} />
				<span>
					{item ? (
						<a
							href={itemHref(item.id)}
							onClick={(event) => {
								event.preventDefault();
								go(itemHref(item.id));
							}}
						>
							<b>{item.name}</b>
						</a>
					) : (
						<b>{run.itemId}</b>
					)}
					<i>
						{item ? KIND_LABEL[item.kind] : "Item"}
						{triggerWords(run)}
					</i>
				</span>
			</span>
			<span className="bk-run-res">
				{result === "done" && (run.warnings ?? 0) > 0 ? (
					<Badge kind="warn" dot>
						Saved with warnings
					</Badge>
				) : (
					<Badge kind={RESULT_BADGE[result]} dot={result !== "running"}>
						{RESULT_LABEL[result]}
					</Badge>
				)}
			</span>
			<span className="bk-run-sz">
				{result === "running" ? (
					<RunProgress jobId={run.jobId} />
				) : run.bytes || run.keptBytes ? (
					<>
						{run.bytes ? formatBytes(run.bytes) : null}
						{run.pruned ? (
							<i>pruned, cannot be restored</i>
						) : run.addedBytes ? (
							<i>+{formatBytes(run.addedBytes)} new</i>
						) : null}
						{run.keptBytes ? (
							<i title={SPACE_HINT}>{formatBytes(run.keptBytes)} in all</i>
						) : null}
					</>
				) : null}
			</span>
			{problem ? (
				<div className="bk-run-err">
					<span className="mono">
						{run.error ??
							(result === "skipped"
								? "The planned backup did not run."
								: "The backup failed.")}
					</span>
					{run.kind === "backup" && item ? (
						<span className="bk-run-btns">
							<Button
								size="sm"
								icon="refresh"
								{...(blocked ? { disabledReason: blocked } : {})}
								onClick={() => onRetry(run.itemId)}
							>
								Retry now
							</Button>
						</span>
					) : null}
				</div>
			) : null}
			{result === "done" && run.error ? (
				<div className="bk-run-note mono" data-testid="bk-note">
					{run.error}
				</div>
			) : null}
			{run.note || kept ? (
				<div className="bk-run-label" data-testid="bk-user-note">
					{run.note ? <span className="bk-run-words">{run.note}</span> : null}
					{kept ? <Badge kind="info">{kept}</Badge> : null}
				</div>
			) : null}
			{(item?.kind.startsWith("server-") || item?.kind === "icloud") &&
			run.jobId ? (
				<div className="bk-run-log">
					<RunLog
						jobId={run.jobId}
						label={`${item.name} at ${formatTime(run.startedAt, zone)}`}
					/>
				</div>
			) : null}
		</div>
	);
}

/** `/backups/timeline`: every run of every item, by day, newest first. Filters are in the address. */
export function TimelinePage({
	kind,
	result,
}: {
	kind: KindFilter;
	result: ResultFilter;
}) {
	const zone = useZone();
	const items = useItems();
	const summary = useSummary();
	const gate = useGate();
	const replace = useReplace();
	const runs = useRuns(
		{ kinds: ["backup", "restore"], limit: RUN_LIMIT },
		{ running: (summary.data?.running ?? 0) > 0 },
	);
	const dialogs = useItemDialogs(items.data ?? []);
	const [more, setMore] = useState(false);
	const byId = new Map((items.data ?? []).map((i) => [i.id, i]));
	const href = (k: KindFilter, r: ResultFilter) => {
		const q = new URLSearchParams();
		if (k !== "all") q.set("kind", k);
		if (r !== "all") q.set("result", r);
		const text = q.toString();
		return text ? `/backups/timeline?${text}` : "/backups/timeline";
	};

	let body: React.ReactNode;
	if (runs.isError || items.isError) {
		body = (
			<LoadError
				title="Could not load the backups"
				error={runs.error ?? items.error}
				loading={runs.isFetching}
				onRetry={() => {
					void runs.refetch();
					void items.refetch();
				}}
			/>
		);
	} else if (!runs.data || !items.data) {
		body = <Skeleton kind="rows" lines={4} />;
	} else {
		const all = runs.data;
		const groupOf = (run: BackupRunView) => byId.get(run.itemId)?.group ?? "";
		const kindCount = (k: KindFilter) =>
			all.filter((r) => inKindFilter(groupOf(r), k)).length;
		const resultCount = (r: ResultFilter) =>
			all.filter(
				(run) =>
					inKindFilter(groupOf(run), kind) &&
					(r === "all" || resultFilterOf(run) === r),
			).length;
		const shown = all.filter(
			(run) =>
				inKindFilter(groupOf(run), kind) &&
				(result === "all" || resultFilterOf(run) === result),
		);
		const days = groupByDay(shown, zone);
		const visibleDays = more ? days : days.slice(0, TIMELINE_FIRST_DAYS);
		const now = Date.now();
		const filters = (
			<div className="bk-filters">
				<Chips
					label="Kind"
					value={kind}
					onValueChange={(v) => replace(href(v as KindFilter, result))}
					options={KIND_FILTERS.map((f) => ({
						value: f.value,
						label: f.label,
						count: kindCount(f.value),
					}))}
				/>
				<span className="sep" />
				<Chips
					label="Result"
					value={result}
					onValueChange={(v) => replace(href(kind, v as ResultFilter))}
					options={RESULT_FILTERS.map((f) => ({
						value: f.value,
						label: f.label,
						count: resultCount(f.value),
					}))}
				/>
			</div>
		);
		body = (
			<div className="bk-tl-root" data-testid="bk-timeline">
				{filters}
				{shown.length === 0 ? (
					<Card>
						<Empty
							icon="clock"
							title={all.length === 0 ? "No backups yet" : "No runs match"}
							text={
								all.length === 0
									? "Backups of neod, your machines and your stacks show up here once the repository exists."
									: "Try another filter."
							}
						/>
					</Card>
				) : (
					visibleDays.map((day) => {
						const failed = day.runs.filter(
							(r) => resultFilterOf(r) === "failed",
						).length;
						const skipped = day.runs.filter(
							(r) => resultFilterOf(r) === "skipped",
						).length;
						return (
							<section
								key={day.key}
								className="bk-day"
								aria-label={dayWord(day.at, now, zone)}
							>
								<h4>
									<b>{dayWord(day.at, now, zone)}</b>
									<span>
										{plural(day.runs.length, "run")}
										{failed ? (
											<>
												{" · "}
												<span className="bad-t">{failed} failed</span>
											</>
										) : null}
										{skipped ? (
											<>
												{" · "}
												<span className="warn-t">{skipped} skipped</span>
											</>
										) : null}
									</span>
								</h4>
								<div className="bk-runs">
									{day.runs.map((run) => (
										<RunRow
											key={run.id}
											run={run}
											item={byId.get(run.itemId)}
											zone={zone}
											blocked={
												blockerFor(
													gate,
													byId.get(run.itemId)?.kind ?? "stack",
												) ??
												(byId.get(run.itemId)
													? runBlock(
															gate,
															byId.get(run.itemId)?.kind ?? "stack",
															byId.get(run.itemId)?.target,
														)
													: null)
											}
											onRetry={(id) =>
												dialogs.open({ kind: "run", itemId: id })
											}
										/>
									))}
								</div>
							</section>
						);
					})
				)}
				{!more && days.length > TIMELINE_FIRST_DAYS ? (
					<div className="bk-more">
						<Button onClick={() => setMore(true)}>Show earlier days</Button>
					</div>
				) : null}
			</div>
		);
	}
	return (
		<BackupsFrame current="timeline">
			{body}
			{dialogs.element}
		</BackupsFrame>
	);
}
