import {
	dayOf,
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryLimit,
	type MemoryLimitWindow,
	type MemorySpendRequest,
	type MemoryUsageBy,
	weekStartOf,
} from "@neo/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { useWideLayout } from "@/features/native/app-host";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { DayBars, DayTable, Swatch } from "./DayBars";
import { FilterChip } from "./filter-chip";
import { LimitCard } from "./LimitCard";
import { LimitChart, limitRows } from "./LimitChart";
import { MemoryFrame } from "./MemoryFrame";
import { NotesUsageCard } from "./NotesUsage";
import { useSpent30 } from "./ProjectNumbers";
import { useNames, useProjects, useTimelineSettings } from "./queries";
import { SpendTable } from "./SpendTable";
import { visible } from "./safe-text";
import { addDays, clockText, dayStart, modelName } from "./timeline-model";
import { setTimeline, useTimelineState } from "./timeline-store";
import { dayBars, slotsOf, stamp, WINDOW_NAMES } from "./usage-model";
import "./timeline.css";
import "./usage.css";

const HOUR = 3_600_000;
const DIMENSIONS: Record<MemoryUsageBy, string> = {
	computer: "Computer",
	project: "Project",
	model: "Model",
};
/** The order in which models get their colour. */
const FAMILIES = ["fable", "opus", "sonnet", "haiku"];
const NO_NAME = "Folders answered No";

type Period = MemorySpendRequest["period"];

function useUsage<T>(key: unknown[], query: () => Promise<T>) {
	const queryKey = ["memory", "usage", ...key];
	const interval = useInFrontInterval(30_000, queryKey);
	return useQuery({
		queryKey,
		queryFn: query,
		refetchInterval: interval,
		placeholderData: keepPreviousData,
	});
}

const AsTable = ({
	table,
	onChange,
}: {
	table: boolean;
	onChange: (table: boolean) => void;
}) => (
	<Segmented
		label="Show as"
		value={table ? "table" : "chart"}
		onValueChange={(value) => onChange(value === "table")}
		options={[
			{ value: "chart", label: "Chart" },
			{ value: "table", label: "Table" },
		]}
	/>
);

export function UsagePage() {
	const settings = useTimelineSettings().data ?? MEMORY_TIMELINE_DEFAULTS;
	const { dayEnds, weekStarts, basis } = settings;
	const wide = useWideLayout();
	const go = useGo();
	const names = useNames();
	const projects = useProjects().data ?? [];
	const project = useTimelineState().project;
	const [by, setBy] = useState<MemoryUsageBy>("computer");
	const [period, setPeriod] = useState<Period>("week");
	const [chosen, setWindow] = useState<MemoryLimitWindow>("seven_day");
	const [back, setBack] = useState(0);
	const [limitTable, setLimitTable] = useState(false);
	const [daysTable, setDaysTable] = useState(false);

	const now = Date.now();
	const today = dayOf(now, dayEnds);
	const count = wide ? 14 : 7;
	const dayList = Array.from({ length: count }, (_, i) =>
		addDays(today, i - count + 1),
	);
	const range = {
		from: dayStart(dayList[0] as string, dayEnds),
		to: dayStart(addDays(today, 1), dayEnds),
	};
	const filter = project ? { project } : {};

	const current = useUsage(["limits", 0], () =>
		trpcClient.memory.usage.limits.query({ back: 0 }),
	);
	const earlier = useUsage(["limits", back], () =>
		trpcClient.memory.usage.limits.query({ back }),
	);
	const spend = useUsage(["spend", period, by, project], () =>
		trpcClient.memory.usage.spend.query({ period, by, ...filter }),
	).data;
	const days = useUsage(["days", range.from, by, project], () =>
		trpcClient.memory.usage.days.query({ ...range, by, ...filter }),
	).data;
	const month = useSpent30().data;

	const accounts = current.data?.accounts ?? [];
	const computer = (id: string) =>
		visible(names.get(id) ?? "A removed computer");
	const readings = accounts.flatMap((a) => a.limits);
	const latest = readings.reduce<MemoryLimit | undefined>(
		(found, l) => (!found || l.asOf > found.asOf ? l : found),
		undefined,
	);
	const subtitle = latest
		? `Over all your computers. Last report ${dayOf(latest.asOf, 0) === dayOf(now, 0) ? clockText(latest.asOf) : stamp(latest.asOf)}, from ${computer(latest.device)}.`
		: "Over all your computers.";

	const name = (key: string | null): string => {
		if (key === null) return NO_NAME;
		if (by === "computer") return computer(key);
		if (by === "model") return visible(modelName(key));
		return visible(projects.find((p) => p.id === key)?.name ?? "");
	};
	// colours follow the name: computers in the order they were added, models by family, projects by their last 30 days
	const order =
		by === "computer"
			? [...names.keys()]
			: by === "project"
				? (month?.rows.flatMap((r) => (r.key ? [r.key] : [])) ?? [])
				: [
						...new Set([
							...(days?.rows ?? []).flatMap((r) => (r.key ? [r.key] : [])),
							...(spend?.rows ?? []).flatMap((r) => (r.key ? [r.key] : [])),
						]),
					].sort((a, b) => {
						const rank = (m: string) => {
							const i = FAMILIES.findIndex((f) => m.includes(f));
							return i < 0 ? FAMILIES.length : i;
						};
						return rank(a) - rank(b) || a.localeCompare(b);
					});
	const slot = slotsOf(order);
	// named by what it holds: one name, or "Other"
	const slotName = (n: number) => {
		const held = new Set(
			(days?.rows ?? []).filter((r) => slot(r.key) === n).map((r) => r.key),
		);
		return held.size === 1 ? name([...held][0] ?? null) : "Other";
	};

	const bars = days ? dayBars(days, dayList, dayEnds, slot) : [];
	const used = [
		...new Set(bars.flatMap((d) => d.parts.map((p) => p.slot))),
	].sort((a, b) => a - b);

	// the chart: one window of the first account that has it
	const windows = (["seven_day", "five_hour"] as const).filter((w) =>
		readings.some((l) => l.window === w),
	);
	const shownWindow = windows.includes(chosen as "seven_day")
		? chosen
		: (windows[0] ?? "seven_day");
	const charted = (back ? earlier.data : current.data)?.accounts
		.flatMap((a) => a.limits)
		.find((l) => l.window === shownWindow);
	const gaps = back ? [] : (days?.noReport ?? []);

	const percentOf = (w: MemoryLimitWindow) =>
		accounts.length === 1
			? (accounts[0]?.limits.find((l) => l.window === w)?.percent ?? null)
			: null;

	const cards = (list: MemoryLimit[], account?: string) => (
		<div className="us-limits" key={account ?? ""}>
			{(["five_hour", "seven_day"] as const).map((w) => (
				<LimitCard
					key={w}
					window={w}
					limit={list.find((l) => l.window === w)}
					account={account}
					basis={basis}
					now={now}
				/>
			))}
			{list
				.filter((l) => l.window === "spend_limit")
				.map((l) => (
					<LimitCard
						key={l.window}
						window={l.window}
						limit={l}
						account={account}
						basis={basis}
						now={now}
					/>
				))}
		</div>
	);

	let body: React.ReactNode;
	if (!current.data)
		body = current.error ? (
			<Banner kind="error" title="Usage cannot be read">
				{errorText(current.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	else if (!settings.collect.usage)
		body = (
			<div className="stack-16">
				<NotesUsageCard project={project} />
				<div className="card">
					<Empty
						icon="gauge"
						title="Usage is not collected"
						text="Tokens and limits are switched off in the settings of Memory."
						actions={
							<a className="btn" href="/memory/storage">
								Storage and settings
							</a>
						}
					/>
				</div>
			</div>
		);
	else
		body = (
			<div className="stack-16">
				{accounts.length > 1
					? accounts.map((a) =>
							cards(a.limits, a.devices.map(computer).join(", ")),
						)
					: cards(accounts[0]?.limits ?? [])}

				<NotesUsageCard project={project} />

				{windows.length > 0 ? (
					<section className="card us-card" aria-label="Over the window">
						<div className="card-h">
							<h2 className="card-title">Over the window</h2>
							<div className="row g8 wrap-f">
								{windows.length > 1 ? (
									<Segmented
										label="Window"
										value={shownWindow}
										onValueChange={(value) => {
											setWindow(value as MemoryLimitWindow);
											setBack(0);
										}}
										options={windows.map((w) => ({
											value: w,
											label: w === "seven_day" ? "Week" : "5 hours",
										}))}
									/>
								) : null}
								<AsTable table={limitTable} onChange={setLimitTable} />
							</div>
						</div>
						<div className="card-b">
							{shownWindow === "seven_day" ? (
								<div className="tl-range us-range">
									<button
										type="button"
										className="btn btn-sm btn-icon"
										aria-label="Earlier week of the limit"
										disabled={back >= 4 || !charted?.earlier}
										onClick={() => setBack(back + 1)}
									>
										<Icon name="chevron-left" />
									</button>
									<button
										type="button"
										className="btn btn-sm btn-icon"
										aria-label="Later week of the limit"
										disabled={back === 0}
										onClick={() => setBack(back - 1)}
									>
										<Icon name="chevron-right" />
									</button>
									<p>
										{charted?.resetsAt
											? `${stamp(charted.resetsAt - 7 * 24 * HOUR)} – ${stamp(charted.resetsAt)}${back ? "" : " · this window"}`
											: ""}
									</p>
								</div>
							) : null}
							{!charted?.resetsAt ? (
								<p className="empty-line">No window is running.</p>
							) : limitTable ? (
								<div className="tbl-scroll">
									<table className="tbl compact">
										<thead>
											<tr>
												<th>Time</th>
												<th className="r">Used</th>
												<th>What it is</th>
											</tr>
										</thead>
										<tbody>
											{limitRows(charted, gaps, now).map(
												([at, value, what]) => (
													<tr key={`${at}-${what}`}>
														<td className="nowrap">{stamp(at)}</td>
														<td className="r num">{value}</td>
														<td>{what}</td>
													</tr>
												),
											)}
										</tbody>
									</table>
								</div>
							) : (
								<>
									<LimitChart
										limit={charted}
										gaps={gaps}
										now={now}
										narrow={!wide}
									/>
									<div className="us-legend">
										<span>
											<svg width="22" height="8" aria-hidden="true">
												<line
													className="us-line"
													x1="0"
													x2="22"
													y1="4"
													y2="4"
												/>
											</svg>
											Reported
										</span>
										{back === 0 && charted.forecast ? (
											<span>
												<svg width="22" height="8" aria-hidden="true">
													<line
														className="us-cast"
														x1="0"
														x2="22"
														y1="4"
														y2="4"
													/>
												</svg>
												Forecast (estimate)
											</span>
										) : null}
									</div>
								</>
							)}
							{accounts.length > 1 ? (
								<p className="us-fine">
									{WINDOW_NAMES[shownWindow][0]} of the first account.
								</p>
							) : null}
						</div>
					</section>
				) : null}

				<section className="card us-card" aria-label="Tokens per day">
					<div className="card-h">
						<h2 className="card-title">Tokens per day</h2>
						<AsTable table={daysTable} onChange={setDaysTable} />
					</div>
					<div className="card-b">
						<p className="us-fine us-gapb">
							Sent and written, without what was read again from the cache.
						</p>
						{!days ? (
							<Skeleton kind="rows" />
						) : daysTable ? (
							<DayTable days={bars} slots={used} names={slotName} />
						) : (
							<>
								<DayBars
									days={bars}
									names={slotName}
									label={`Tokens per day by ${by}, last ${count} days. Arrow keys step through the days, Enter opens the day in the timeline.`}
									onPick={(day) => {
										setTimeline({
											view: "day",
											week: weekStartOf(day, weekStarts),
										});
										go("/memory/timeline");
									}}
								/>
								<div className="us-legend">
									{used.map((n) => (
										<span key={n}>
											<Swatch slot={n} />
											<bdi>{slotName(n)}</bdi>
										</span>
									))}
									{bars.some((d) => d.missing) ? (
										<span>
											<span className="us-swgap" aria-hidden="true" />? No data
										</span>
									) : null}
								</div>
							</>
						)}
					</div>
				</section>

				<section className="card us-card" aria-label="Who used it">
					<div className="card-h">
						<h2 className="card-title">Who used it</h2>
					</div>
					<div className="us-shhead">
						<Segmented
							label="Split by"
							value={by}
							onValueChange={(value) => setBy(value as MemoryUsageBy)}
							options={Object.entries(DIMENSIONS).map(([value, label]) => ({
								value,
								label,
							}))}
						/>
						<Segmented
							label="Period"
							value={period}
							onValueChange={(value) => setPeriod(value as Period)}
							options={[
								{ value: "five_hour", label: "5 hours" },
								{ value: "week", label: "Week" },
								{ value: "30d", label: "30 days" },
							]}
						/>
					</div>
					{spend ? (
						<SpendTable
							spend={spend}
							dimension={DIMENSIONS[by]}
							name={name}
							slot={slot}
							partShown={period !== "30d"}
							percent={percentOf(
								period === "five_hour" ? "five_hour" : "seven_day",
							)}
						/>
					) : (
						<Skeleton kind="rows" />
					)}
				</section>

				<section className="card" aria-label="About these numbers">
					<div className="card-h">
						<h2 className="card-title">About these numbers</h2>
					</div>
					<div className="card-b">
						<dl className="us-about">
							<dt>
								<Icon name="check" size="sm" />
								As reported
							</dt>
							<dd>
								The percentages and their reset times, as Claude Code gives them
								to your computers (Claude subscriptions only, after the first
								answer of a session). Token counts of what neod received.
							</dd>
							<dt>
								<Icon name="info" size="sm" />
								Estimate
							</dt>
							<dd>
								The forecast. Each computer’s, project’s and model’s part of a
								limit: neod splits the percentage by what the tokens would cost.
								The cost.
							</dd>
							<dt>
								<Icon name="search-x" size="sm" />
								Not seen
							</dt>
							<dd>
								Claude on the web and phone, and folders that send nothing,
								count in the percentages but not in the tokens, so the parts
								above come out too high. A separate weekly limit for one model
								is not reported. Whether you have a limit reset is not reported.
							</dd>
						</dl>
					</div>
				</section>
			</div>
		);

	return (
		<MemoryFrame
			section="usage"
			title="Usage"
			subtitle={subtitle}
			phoneSubtitle="Over all your computers."
		>
			<div className="mm-filters">
				<FilterChip
					value={project}
					options={[
						["", "All projects"],
						...projects.map((p): [string, string] => [p.id, p.name]),
					]}
					onPick={(id) => setTimeline({ project: id })}
				/>
			</div>
			{body}
		</MemoryFrame>
	);
}
