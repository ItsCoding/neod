import {
	dayOf,
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryTimeline,
	type MemoryTimelineRequest,
	weekStartOf,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { useAppHost } from "@/features/native/app-host";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { FilterChip } from "./FilterChip";
import { LastWeek } from "./LastWeek";
import { MemoryFrame } from "./MemoryFrame";
import { plural } from "./model";
import { NoteDialog } from "./NoteDialog";
import {
	memoryKeys,
	useNames,
	useProjects,
	useTimeline,
	useTimelineSettings,
} from "./queries";
import { visible } from "./safe-text";
import { CommitDialog, type Ctx, EntryRow, Lines } from "./TimelineEntry";
import { Week } from "./TimelineWeek";
import {
	addDays,
	browserZone,
	clockText,
	dayMonth,
	dayStart,
	type Entry,
	group,
	type Of,
	rangeText,
	SQUASH_NOTE,
	totalLine,
	totals,
	weekday,
} from "./timeline-model";
import { setTimeline, useTimelineState } from "./timeline-store";
import "./timeline.css";

/** More sessions than this in a day, and the day is folded to this many entries. */
const BUSY = 6;
/** The weeks of the week view; one answer holds at most 62 days. */
const WEEKS = 8;

const KINDS: [string, string][] = [
	["", "Everything"],
	["session", "Sessions"],
	["commit", "Commits"],
	["pr", "Pull requests"],
	["fact", "Facts"],
	["note", "Your notes"],
];

const nameList = (days: string[]) => {
	const names = days.map(weekday);
	return names.length === 1
		? names[0]
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
};

export function TimelinePage() {
	const state = useTimelineState();
	const settings = useTimelineSettings().data;
	const { dayEnds, weekStarts } = settings ?? MEMORY_TIMELINE_DEFAULTS;
	const today = dayOf(Date.now(), dayEnds);
	const thisWeek = weekStartOf(today, weekStarts);
	const shown = state.week || thisWeek;
	const first =
		state.view === "day" ? shown : addDays(thisWeek, -7 * (WEEKS - 1));
	const last = state.view === "day" ? addDays(shown, 7) : addDays(thisWeek, 7);
	const request: MemoryTimelineRequest | null = settings
		? {
				from: dayStart(first, dayEnds),
				to: dayStart(last, dayEnds),
				zone: browserZone(),
				...(state.project ? { project: state.project } : {}),
				...(state.device ? { device: state.device } : {}),
			}
		: null;
	const query = useTimeline(request);
	const data = query.data;
	const projects = useProjects().data ?? [];
	const names = useNames();
	const queryClient = useQueryClient();
	const toast = useToast();
	const go = useGo();
	const phone = useAppHost()?.kind === "phone";
	const [adding, setAdding] = useState(false);
	const [commit, setCommit] = useState<Of<"commit">>();

	const computerName = (id: string) =>
		visible(names.get(id) ?? "A removed computer");
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: ["memory", "timeline"] });
	const ctx: Ctx = {
		computer: computerName,
		project: (id) => visible(projects.find((p) => p.id === id)?.name ?? ""),
		commit: setCommit,
		place: (session, at) => {
			trpcClient.memory.timeline.place
				.query({ session, at })
				.then(({ number }) => {
					setTimeline({ origin: "timeline" });
					go(
						number ? `/memory/c/${session}/${number}` : `/memory/c/${session}`,
					);
				})
				.catch((cause) => toast(errorText(cause), { kind: "error" }));
		},
		deleteNote: (id) => {
			trpcClient.memory.timeline.noteDelete
				.mutate({ id })
				.then(() => {
					toast("Note deleted", { kind: "success" });
					return refresh();
				})
				.catch((cause) => toast(errorText(cause), { kind: "error" }));
		},
	};

	const addButton = (variant?: "primary") => (
		<Button variant={variant} icon="plus" onClick={() => setAdding(true)}>
			Add a note
		</Button>
	);

	const filtered = !!(state.project || state.device || state.kind);
	const clear = () => setTimeline({ project: "", device: "", kind: "" });

	const filters = (
		<div className="mm-filters">
			<Segmented
				label="Show by"
				value={state.view}
				onValueChange={(view) =>
					setTimeline({ view: view === "week" ? "week" : "day" })
				}
				options={[
					{ value: "day", label: "Days" },
					{ value: "week", label: "Weeks" },
				]}
			/>
			<span className="tl-fsep" aria-hidden="true" />
			<FilterChip
				value={state.project}
				options={[
					["", "All projects"],
					...projects.map((p): [string, string] => [p.id, p.name]),
				]}
				onPick={(project) => setTimeline({ project })}
			/>
			<FilterChip
				value={state.device}
				options={[["", "All computers"], ...names]}
				onPick={(device) => setTimeline({ device })}
			/>
			{state.view === "day" ? (
				<FilterChip
					value={state.kind}
					options={KINDS}
					onPick={(kind) => setTimeline({ kind: kind as typeof state.kind })}
				/>
			) : null}
			{filtered ? (
				<button type="button" className="btn btn-link mm-clear" onClick={clear}>
					Clear filters
				</button>
			) : null}
		</div>
	);

	function banners({ silent, late, lost, entries }: MemoryTimeline) {
		const lateAt = Math.max(
			0,
			...entries.map((e) => ("late" in e ? (e.late ?? 0) : 0)),
		);
		return (
			<>
				{late.map(({ device, count }) => (
					<div className="mm-gap" key={device}>
						<Banner
							kind="info"
							title={`${computerName(device)} was offline and has delivered now`}
						>
							{`${plural(count, "entry", "entries")} arrived today at ${clockText(lateAt)}. They stand at the time they happened and are marked. The numbers for those days and for this week have changed.`}
						</Banner>
					</div>
				))}
				{lost.map(({ device, count }) => (
					<div className="mm-gap" key={device}>
						<Banner
							kind="warn"
							title={`${computerName(device)} could not keep ${plural(count, "report")}`}
						>
							neod was out of reach for so long that its waiting list was full,
							and the oldest were left out. The numbers for that time are too
							low.
						</Banner>
					</div>
				))}
				{silent.map(({ device, since }) => (
					<div className="mm-gap" key={device}>
						<Banner
							kind="warn"
							title={`${computerName(device)} has not delivered since ${weekday(dayOf(since, 0))} ${dayMonth(dayOf(since, 0))}, ${clockText(since)}`}
							action={
								<a className="btn btn-link" href="/memory/computers">
									Show computers
								</a>
							}
						>
							Days since then can be incomplete. What it did meanwhile arrives
							when it reaches neod again; nothing is lost.
						</Banner>
					</div>
				))}
			</>
		);
	}

	function daySection(day: string, all: Entry[], silentNames: string[]) {
		const entries = all.filter((e) => dayOf(e.at, dayEnds) === day);
		const items = group(entries, state.kind);
		const sum = totals(entries);
		const busy = sum.sessions > BUSY && !state.kind;
		const open = !!state.open[day];
		const limit = busy && !open ? BUSY : items.length;
		const perProject = [
			...new Set(
				entries.flatMap((e) => (e.kind === "session" ? [e.project] : [])),
			),
		];
		const toggle = () => setTimeline({ open: { ...state.open, [day]: !open } });
		return (
			<section className="tl-day" key={day}>
				<h3 className="tl-dayh">
					<span>
						{weekday(day)}, {dayMonth(day)}{" "}
						{day === today ? <Badge kind="outline">Today</Badge> : null}
					</span>
					<span className="tl-daysum">
						{[
							sum.sessions ? plural(sum.sessions, "session") : "",
							sum.commits ? plural(sum.commits, "commit") : "",
							sum.facts ? plural(sum.facts, "fact") : "",
						]
							.filter(Boolean)
							.join(" · ")}{" "}
						{sum.commits ? (
							<Lines added={sum.added} removed={sum.removed} />
						) : null}
					</span>
				</h3>
				{busy ? (
					<div className="tl-spread">
						{perProject.map((id) => (
							<button
								key={id}
								type="button"
								className="chip"
								onClick={() => setTimeline({ project: id })}
							>
								{ctx.project(id)}
								<em>
									{
										entries.filter(
											(e) => e.kind === "session" && e.project === id,
										).length
									}
								</em>
							</button>
						))}
					</div>
				) : null}
				<div className="card">
					<ul className="tl-list">
						{items.slice(0, limit).map((item) => (
							<EntryRow
								key={
									item.entry.kind === "session"
										? `s:${item.entry.device}:${item.entry.key}`
										: item.entry.kind === "commit"
											? `c:${item.entry.project}:${item.entry.sha}`
											: item.entry.kind === "pr"
												? `p:${item.entry.project}:${item.entry.number}:${item.at}`
												: `${item.entry.kind}:${item.entry.id}`
								}
								ctx={ctx}
								item={item}
								limit={open ? Number.POSITIVE_INFINITY : busy ? 1 : 4}
								more={() =>
									setTimeline({ open: { ...state.open, [day]: true } })
								}
							/>
						))}
					</ul>
					{busy && items.length > BUSY ? (
						<button
							type="button"
							className="tl-more"
							aria-expanded={open}
							onClick={toggle}
						>
							<Icon name="chevron-right" size="sm" />
							{open
								? "Show less"
								: `Show ${plural(items.length - BUSY, "more entry", "more entries")} and all commits`}
						</button>
					) : null}
				</div>
				{silentNames.map((name) => (
					<p className="tl-none is-missing" key={name}>
						<Icon name="alert-triangle" size="sm" />
						{`${name}: nothing received for this day yet.`}
					</p>
				))}
			</section>
		);
	}

	function dayView({ entries, silent, first: oldest }: MemoryTimeline) {
		const end = addDays(shown, 6);
		// days are `YYYY-MM-DD`: the earlier of two sorts first
		const to = [end, today].sort()[0] as string;
		const inWeek = entries.filter((e) => {
			const day = dayOf(e.at, dayEnds);
			return day >= shown && day <= to;
		});
		const t = totals(inWeek);
		const name =
			shown === thisWeek
				? "This week"
				: shown === addDays(thisWeek, -7)
					? "Last week"
					: "";
		const days: React.ReactNode[] = [];
		let none: string[] = [];
		const flush = () => {
			if (none.length > 0)
				days.push(
					<p className="tl-none" key={`none-${none[0]}`}>
						Nothing on {nameList([...none].reverse())}.
					</p>,
				);
			none = [];
		};
		for (let day = to; day >= shown; day = addDays(day, -1)) {
			const unheard = silent
				.filter((s) => dayOf(s.since, dayEnds) < day)
				.map((s) => computerName(s.device));
			if (
				group(
					inWeek.filter((e) => dayOf(e.at, dayEnds) === day),
					state.kind,
				).length > 0
			) {
				flush();
				days.push(daySection(day, inWeek, unheard));
			} else if (unheard.length > 0) {
				flush();
				days.push(
					<p className="tl-none is-missing" key={day}>
						<Icon name="alert-triangle" size="sm" />
						{`${weekday(day)}: nothing received. ${unheard.join(" and ")} may still have something.`}
					</p>,
				);
			} else none.push(day);
		}
		flush();
		const nothing =
			group(inWeek, state.kind).length === 0 && silent.length === 0;
		return (
			<>
				<div className="tl-range">
					<button
						type="button"
						className="btn btn-sm btn-icon"
						aria-label="Earlier week"
						disabled={
							oldest === null ||
							shown <= weekStartOf(dayOf(oldest, dayEnds), weekStarts)
						}
						onClick={() => setTimeline({ week: addDays(shown, -7), open: {} })}
					>
						<Icon name="chevron-left" />
					</button>
					<button
						type="button"
						className="btn btn-sm btn-icon"
						aria-label="Later week"
						disabled={shown >= thisWeek}
						onClick={() => setTimeline({ week: addDays(shown, 7), open: {} })}
					>
						<Icon name="chevron-right" />
					</button>
					<div className="min0">
						<h2>
							{name ? (
								<>
									{name} <span className="dim">· {rangeText(shown, to)}</span>
								</>
							) : (
								rangeText(shown, to)
							)}
						</h2>
						<p>
							{totalLine(t)}
							{t.sessions > 0 && t.sessions <= 2 && !filtered
								? " · a quiet week"
								: ""}
						</p>
					</div>
				</div>
				{nothing ? (
					<div className="card">
						<Empty
							icon={filtered ? "search-x" : "history"}
							title={
								filtered ? "Nothing with these filters" : "Nothing in this week"
							}
							text={
								filtered
									? "No session, commit or note matches in this week."
									: "No computer sent anything for these days, and you wrote no note."
							}
							actions={
								filtered ? (
									<Button onClick={clear}>Clear filters</Button>
								) : (
									<Button
										onClick={() => setTimeline({ week: addDays(shown, -7) })}
									>
										Show the week before
									</Button>
								)
							}
						/>
					</div>
				) : (
					days
				)}
			</>
		);
	}

	function weekView({ entries, first: oldest }: MemoryTimeline) {
		const weeks = Array.from({ length: WEEKS }, (_, i) =>
			addDays(thisWeek, -7 * i),
		).filter(
			(start) =>
				start === thisWeek ||
				(oldest !== null && addDays(start, 6) >= dayOf(oldest, dayEnds)),
		);
		return (
			<div className="stack-16">
				{weeks.map((start) => (
					<Week
						key={start}
						ctx={ctx}
						start={start}
						today={today}
						thisWeek={thisWeek}
						dayEnds={dayEnds}
						entries={entries.filter((e) => {
							const day = dayOf(e.at, dayEnds);
							return day >= start && day < addDays(start, 7);
						})}
						showDays={() => setTimeline({ view: "day", week: start })}
					/>
				))}
			</div>
		);
	}

	let body: React.ReactNode;
	if (!data)
		body = query.error ? (
			<Banner kind="error" title="The timeline cannot be read">
				{errorText(query.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	else if (data.first === null && data.entries.length === 0)
		body = (
			<div className="card">
				<Empty
					icon="history"
					title="Nothing yet"
					text="Your sessions, commits and pull requests appear here as soon as a computer sends them. You can write a note of your own any time."
					actions={
						<>
							<Button variant="primary" onClick={() => go("/memory/computers")}>
								Add a computer
							</Button>
							{addButton()}
						</>
					}
				/>
			</div>
		);
	else
		body = (
			<>
				<LastWeek
					thisWeek={thisWeek}
					dayEnds={dayEnds}
					writes={(settings ?? MEMORY_TIMELINE_DEFAULTS).answer}
					project={ctx.project}
				/>
				{banners(data)}
				{filters}
				{data.more ? (
					<Banner kind="info">
						Only the newest entries of these days are shown. Filter by project
						or computer to see the rest.
					</Banner>
				) : null}
				{state.view === "week" ? weekView(data) : dayView(data)}
				{data.entries.some((entry) => entry.kind === "commit") ? (
					<p className="t12 dim mt16">{SQUASH_NOTE}</p>
				) : null}
			</>
		);

	return (
		<MemoryFrame
			section="timeline"
			title="Timeline"
			subtitle="What happened, from all your computers."
			phoneSubtitle="From all your computers."
			primary={addButton("primary")}
			phoneAction={
				phone
					? {
							id: "note",
							label: "Add a note",
							icon: "plus",
							primary: true,
							onSelect: () => setAdding(true),
						}
					: undefined
			}
			narrow
		>
			{body}
			{adding ? (
				<NoteDialog
					dayEnds={dayEnds}
					project={state.project}
					projects={projects}
					onSave={async (note) => {
						await trpcClient.memory.timeline.noteAdd.mutate(note);
						toast("Note added", { kind: "success" });
						void queryClient.invalidateQueries({ queryKey: memoryKeys.all });
					}}
					onClose={() => setAdding(false)}
				/>
			) : null}
			{commit ? (
				<CommitDialog
					ctx={ctx}
					commit={commit}
					onClose={() => setCommit(undefined)}
				/>
			) : null}
		</MemoryFrame>
	);
}
