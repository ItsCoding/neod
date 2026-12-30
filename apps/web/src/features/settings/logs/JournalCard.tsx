import {
	JOURNAL_SEARCH_CHARS,
	JOURNAL_SOURCES,
	type JournalEntry,
	type JournalReadArgs,
	type JournalSourceId,
	journalSourcesOf,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Input, Select, Switch } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { downloadText } from "@/lib/download";
import { errorText } from "@/lib/errors";
import { formatDate, formatShortDate, formatTime } from "@/lib/format";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import type { SettingsBox } from "../boxes/useSettingsBox";
import { Filters, useTyped } from "./Filters";
import { SearchField } from "./SearchField";
import { fileName, fileStamp, fromField, toField } from "./times";
import {
	goesOn,
	type JournalFilter,
	type JournalTime,
	LINES_MAX,
	useJournal,
} from "./useJournal";

type Priority = JournalReadArgs["priority"];

const LEVELS: { value: `${Priority}`; label: string }[] = [
	{ value: "3", label: "Errors only" },
	{ value: "4", label: "Warnings and errors" },
	{ value: "6", label: "Information too" },
	{ value: "7", label: "Everything" },
];
const TIMES: { value: JournalTime; label: string }[] = [
	{ value: "15m", label: "Last 15 minutes" },
	{ value: "1h", label: "Last hour" },
	{ value: "24h", label: "Last 24 hours" },
	{ value: "7d", label: "Last 7 days" },
	{ value: "boot", label: "Since the last start" },
];

/** How serious a line is, in a word. */
export function levelOf(priority: number | null): {
	word: string;
	kind: BadgeKind;
} {
	if (priority === null) return { word: "–", kind: "neutral" };
	if (priority <= 3) return { word: "Error", kind: "error" };
	if (priority === 4) return { word: "Warning", kind: "warn" };
	if (priority <= 6) return { word: "Info", kind: "neutral" };
	return { word: "Detail", kind: "neutral" };
}

const DAY_MS = 86_400_000;
const whenOf = (at: number): string =>
	new Date(at).toDateString() === new Date().toDateString()
		? formatTime(at, undefined, true)
		: `${formatShortDate(at)} ${formatTime(at, undefined, true)}`;

const lineText = (e: JournalEntry): string =>
	`${new Date(e.at).toISOString()}  ${levelOf(e.priority).word.padEnd(7)}  ${e.identifier ?? e.unit ?? "-"}  ${e.message}`;

function Line({
	entry,
	open,
	onToggle,
}: {
	entry: JournalEntry;
	open: boolean;
	onToggle: () => void;
}) {
	const id = useId();
	const toast = useToast();
	const { word, kind } = levelOf(entry.priority);
	return (
		<li className="lg-line">
			<button
				type="button"
				className="lg-line-b"
				aria-expanded={open}
				aria-controls={open ? id : undefined}
				onClick={onToggle}
			>
				<time dateTime={new Date(entry.at).toISOString()}>
					{whenOf(entry.at)}
				</time>
				<Badge kind={kind} sq>
					{word}
				</Badge>
				<span className="lg-who">{entry.identifier ?? entry.unit ?? "–"}</span>
				<span className="lg-msg">{entry.message}</span>
				{entry.hidden > 0 ? <Badge kind="outline">hidden</Badge> : null}
			</button>
			{open ? (
				<div className="lg-more" id={id}>
					<p className="lg-full">{entry.message}</p>
					{entry.cut > 0 ? (
						<p className="dim t12">
							{entry.cut.toLocaleString("en")} more characters are not shown.
						</p>
					) : null}
					{entry.hidden > 0 ? (
						<p className="dim t12">
							{entry.hidden === 1
								? "1 value that looked like a secret was hidden."
								: `${entry.hidden} values that looked like secrets were hidden.`}
						</p>
					) : null}
					<Kv
						compact
						items={[
							{
								k: "Time",
								value: `${formatDate(entry.at)}, ${formatTime(entry.at, undefined, true)}`,
							},
							{ k: "Service", value: entry.unit ?? "None", mono: true },
							{ k: "Program", value: entry.identifier ?? "Not named" },
							{ k: "Process number", value: entry.pid ?? "Not known" },
							{ k: "Start of the computer", value: entry.boot.slice(0, 8) },
						]}
					/>
					<Button
						size="sm"
						icon="copy"
						onClick={() =>
							void copyText(lineText(entry)).then((ok) =>
								toast(ok ? "Line copied" : "The browser did not allow it", {
									kind: ok ? "success" : "warn",
								}),
							)
						}
					>
						Copy the line
					</Button>
				</div>
			) : null}
		</li>
	);
}

/** From one moment to another; applied with its button, so that half a date asks nothing. */
function Between({
	time,
	onChange,
}: {
	time: { from: number; to: number };
	onChange: (time: { from: number; to: number }) => void;
}) {
	const id = useId();
	const [from, setFrom] = useState(() => toField(time.from * 1000));
	const [to, setTo] = useState(() => toField(time.to * 1000));
	const a = fromField(from);
	const b = fromField(to);
	const problem =
		a === null || b === null
			? "Give both times."
			: a >= b
				? "The end has to be after the beginning."
				: b - a > 7 * DAY_MS
					? "At most 7 days at once."
					: undefined;
	const edited =
		from !== toField(time.from * 1000) || to !== toField(time.to * 1000);
	const applyTyped = useTyped({
		wrong: problem !== undefined,
		apply: () => {
			if (edited && a !== null && b !== null)
				onChange({ from: Math.floor(a / 1000), to: Math.floor(b / 1000) });
		},
	});
	return (
		<fieldset className="lg-between">
			<legend className="sr-only">From when to when</legend>
			<Field label="From" htmlFor={`${id}-from`}>
				<Input
					id={`${id}-from`}
					type="datetime-local"
					value={from}
					onChange={(e) => setFrom(e.target.value)}
				/>
			</Field>
			<Field label="To" htmlFor={`${id}-to`}>
				<Input
					id={`${id}-to`}
					type="datetime-local"
					value={to}
					onChange={(e) => setTo(e.target.value)}
				/>
			</Field>
			<Button disabled={problem !== undefined} onClick={applyTyped}>
				Show this time
			</Button>
			{problem ? (
				<p className="lg-problem" role="alert">
					{problem}
				</p>
			) : null}
		</fieldset>
	);
}

/** What stands in the place of the log where this network may only look at Settings. */
export function NotFromHere({ title }: { title: string }) {
	return (
		<Card title={title}>
			<p className="lg-closed">
				Not available from here. Logs can hold private details; open this page
				from a network where you can change Settings.
			</p>
		</Card>
	);
}

/** Settings > Logs & audit: the log of the system of one computer. `source`: what "Show log" of a service asked for. */
export function JournalCard({
	box,
	source,
}: {
	box: SettingsBox;
	source?: string;
}) {
	const viewOnly = useViewLevel("settings");
	const title = box.own ? "System log" : `System log of ${box.name}`;
	if (viewOnly) return <NotFromHere title={title} />;
	if (!box.online)
		return (
			<Card title={title}>
				<Banner
					kind="warn"
					title={
						box.view?.link === "mismatch"
							? `${box.name} is on another release, so its log cannot be read now.`
							: `${box.name} does not answer, so its log cannot be read.`
					}
				>
					It keeps its log itself; nothing of it is stored here.
				</Banner>
			</Card>
		);
	// keyed: another "Show log" begins anew with its own filter
	return <Journal key={source} box={box} title={title} from={source} />;
}

function Journal({
	box,
	title,
	from,
}: {
	box: SettingsBox;
	title: string;
	from: string | undefined;
}) {
	const id = useId();
	const sources = journalSourcesOf(box.own ? "panel" : "worker");
	const asked = sources.find((s) => s === from);
	const first: JournalFilter = {
		source: asked ?? "neo-all",
		// who comes from a service wants to see what it did, not only what went wrong
		priority: asked ? 6 : 4,
		time: asked ? "1h" : "24h",
		search: "",
	};
	const [filter, setFilter] = useState(first);
	const [live, setLive] = useState(false);
	const [over, setOver] = useState(false);
	const [opened, setOpened] = useState<string>();
	const boots = useQuery({
		queryKey: ["ops", "journal", "boots", box.id],
		queryFn: () => trpcClient.ops.journal.boots.query({ box: box.id }),
		staleTime: 60_000,
	});
	const { view, entries, query, older, newer, following, search } = useJournal(
		box.id,
		filter,
		live && goesOn(filter),
	);
	// all windows that follow this log stop together
	useEffect(() => {
		if (following.state !== "over") return;
		setLive(false);
		setOver(true);
	}, [following.state]);

	const change = (part: Partial<JournalFilter>) => {
		// a search and a time may come at once
		setFilter((now) => ({ ...now, ...part }));
		setOpened(undefined);
		setOver(false);
	};
	const follow = (on: boolean) => {
		setLive(on);
		setOver(false);
	};
	const between = typeof filter.time === "object";
	const previous = boots.data?.boots.some((b) => b.offset === -1);
	const changed = [
		filter.source !== "neo-all",
		filter.priority !== 4,
		filter.time !== "24h",
		filter.search !== "",
	].filter(Boolean).length;
	const full = entries.length >= LINES_MAX && !live;
	const lookedTo = view?.lookedTo ? whenOf(view.lookedTo) : null;

	return (
		<Card
			title={title}
			flush
			className="lg-card"
			actions={
				<Button
					size="sm"
					icon="download"
					disabledReason={
						entries.length === 0 ? "There are no lines to save." : undefined
					}
					onClick={() =>
						downloadText(
							`neod-log-${fileName(box.name)}-${fileStamp(Date.now())}.txt`,
							`${entries.map(lineText).join("\n")}\n`,
						)
					}
				>
					Download
				</Button>
			}
			footer={
				<p className="lg-note">
					Values that look like passwords or keys are hidden, but a log can
					still hold private things: read it before you give it to anybody.
				</p>
			}
		>
			<div className="card-b">
				<Filters label="What of the log is shown" set={changed}>
					<Field label="From" htmlFor={`${id}-source`}>
						<Select
							id={`${id}-source`}
							value={filter.source}
							options={sources.map((s) => ({
								value: s,
								label: JOURNAL_SOURCES[s].label,
							}))}
							onChange={(e) =>
								change({ source: e.target.value as JournalSourceId })
							}
						/>
					</Field>
					<Field label="How serious" htmlFor={`${id}-level`}>
						<Select
							id={`${id}-level`}
							value={String(filter.priority)}
							options={LEVELS}
							onChange={(e) =>
								change({ priority: Number(e.target.value) as Priority })
							}
						/>
					</Field>
					<Field label="Time" htmlFor={`${id}-time`}>
						<Select
							id={`${id}-time`}
							value={between ? "between" : String(filter.time)}
							options={[
								...TIMES,
								{
									value: "previous",
									label: previous
										? "The start before"
										: "The start before (not kept here)",
									disabled: !previous,
								},
								{ value: "between", label: "From … to …" },
							]}
							onChange={(e) => {
								const to = Math.floor(Date.now() / 1000);
								change({
									time:
										e.target.value === "between"
											? { from: to - 3600, to }
											: (e.target.value as JournalTime),
								});
							}}
						/>
					</Field>
					<SearchField
						value={filter.search}
						max={JOURNAL_SEARCH_CHARS}
						onSearch={(search) => change({ search })}
					/>
					{typeof filter.time === "object" ? (
						<Between time={filter.time} onChange={(time) => change({ time })} />
					) : null}
					<Switch
						label="Live"
						desc={
							goesOn(filter)
								? "New lines appear by themselves, for 15 minutes at a time."
								: "Only for a time that goes on until now."
						}
						checked={live && goesOn(filter)}
						disabled={!goesOn(filter)}
						onChange={(e) => follow(e.target.checked)}
					/>
				</Filters>
				{filter.source === "cloudflared" ? (
					<p className="dim t12">
						The tunnel writes most of its log to a file of its own: see{" "}
						<NavLink href="/settings/cloudflare">Settings › Cloudflare</NavLink>
						.
					</p>
				) : null}
			</div>

			<div className="lg-bar">
				<span role="status">
					{query.isFetching && !view
						? "Reading the log…"
						: view
							? `${entries.length === 0 ? "No lines" : `${entries.length === 1 ? "1 line" : `${entries.length.toLocaleString("en")} lines`}, newest first`}${
									live && following.state === "on" ? " · live" : ""
								}`
							: ""}
				</span>
				{view && goesOn(filter) && !live ? (
					<Button
						size="sm"
						variant="ghost"
						icon="refresh"
						loading={newer.isPending}
						onClick={() => newer.mutate()}
					>
						Look for newer lines
					</Button>
				) : null}
			</div>
			{over ? (
				<Banner
					kind="info"
					title="Live was paused after 15 minutes"
					action={
						<Button size="sm" onClick={() => follow(true)}>
							Go on
						</Button>
					}
				/>
			) : null}
			{following.state === "error" && live ? (
				<Banner kind="warn" title="New lines could not be read just now">
					{following.why}. It is tried again by itself.
				</Banner>
			) : null}
			{newer.error ? (
				<Banner kind="error" title="Newer lines could not be read">
					{errorText(newer.error)}
				</Banner>
			) : null}

			{query.isPending ? (
				<div className="card-b">
					<Skeleton kind="rows" lines={6} />
				</div>
			) : !view ? (
				<div className="card-b">
					<Banner
						kind="error"
						title="The log could not be read"
						action={
							<Button size="sm" onClick={() => void query.refetch()}>
								Try again
							</Button>
						}
					>
						{errorText(query.error)}
					</Banner>
				</div>
			) : (
				<>
					{entries.length > 0 ? (
						<ul className="lg-lines" aria-label={title}>
							{entries.map((entry) => (
								<Line
									key={entry.cursor}
									entry={entry}
									open={opened === entry.cursor}
									onToggle={() =>
										setOpened(
											opened === entry.cursor ? undefined : entry.cursor,
										)
									}
								/>
							))}
						</ul>
					) : view.more ? null : (
						<Empty
							icon="file-text"
							title="No lines match"
							actions={
								<Button
									onClick={() =>
										change({ time: "24h", priority: 7, search: "" })
									}
								>
									Show everything of the last 24 hours
								</Button>
							}
							text="Try a longer time, less serious lines, or another part of the system."
						/>
					)}
					<div className="lg-end">
						{older.error || search.why ? (
							<Banner kind="error" title="Older lines could not be read">
								{search.why ?? errorText(older.error)}
							</Banner>
						) : null}
						{view.dropped ? (
							<p>
								The page keeps {LINES_MAX.toLocaleString("en")} lines, so older
								ones were taken off.
							</p>
						) : null}
						{full && view.more ? (
							<p>
								The page shows no more than {LINES_MAX.toLocaleString("en")}{" "}
								lines. Choose a time further back to see older ones.
							</p>
						) : view.more ? (
							<>
								{/* a long log is searched in steps: how far this one came is said, or an empty list would look like "nothing there" */}
								{(view.stopped || search.on) && lookedTo ? (
									<p>
										{filter.search && entries.length === 0
											? "Nothing found yet. "
											: ""}
										Looked back to {lookedTo}.
										{search.on ? " Still looking." : ""}
									</p>
								) : null}
								{search.on ? (
									<Button onClick={search.stop}>Stop</Button>
								) : (
									<Button
										loading={older.isPending}
										onClick={() =>
											filter.search ? search.go() : older.mutate()
										}
									>
										{view.stopped ? "Go on looking" : "Show older lines"}
									</Button>
								)}
							</>
						) : entries.length > 0 ? (
							<p>That is all of it for this time.</p>
						) : null}
						{view.own > 0 ? (
							<p>
								{view.own === 1
									? "1 line about neod's own connection to this box is left out."
									: `${view.own.toLocaleString("en")} lines about neod's own connection to this box are left out.`}
							</p>
						) : null}
					</div>
				</>
			)}
		</Card>
	);
}
