import { PROC_SAMPLE_MAX, type ProcessUse } from "@neo/shared";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import { Chips } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { Input, Select, Switch } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { useActivityChrome } from "@/features/activity/chrome";
import { useSystemFacts } from "@/features/activity/useActivity";
import { useWideLayout } from "@/features/native/app-host";
import { type Line, linesOf } from "./cells";
import { DetailsPanel } from "./DetailsPanel";
import { Help } from "./Help";
import { holdOrder, type Shown } from "./held-order";
import { LiveCards } from "./LiveCards";
import { LiveTable } from "./LiveTable";
import {
	buildRows,
	defaultDir,
	FILTER_OPTIONS,
	type Filter,
	nextOrder,
	ORDER_OPTIONS,
	type Order,
	type OrderKey,
} from "./order";
import {
	ALL_HELP,
	count,
	FOOT,
	NOBODY_ON_THE_NAS,
	TICKS_PER_SECOND,
} from "./texts";
import { useHold } from "./use-hold";
import { type OverviewSample, useOverview } from "./useOverview";
import "./processes.css";

/** The parts of the tab. The NAS and History parts join this list when they are built. */
const PARTS = [{ value: "processes", label: "Processes" }];

/**
 * The Processes tab of the Activity app: every process of the host with what it reads, writes, sends and holds open on the
 * NAS, updated every few seconds while the tab is in front. Read-only: nothing here can stop or change a process. The
 * server sends every process; search, filter, order and grouping happen here.
 */
export function ProcessesTab() {
	const live = useOverview();
	const wide = useWideLayout();
	const { phone } = useActivityChrome();
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<Filter>("all");
	const [order, setOrder] = useState<Order>({ key: "disk", dir: "desc" });
	const [group, setGroup] = useState(false);
	const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
	const [selected, setSelected] = useState<{
		id: string;
		process: ProcessUse;
	} | null>(null);
	const orderId = useId();
	const hold = useHold();
	const held = hold.held || selected !== null;
	const { sample } = live;

	const view = useMemo(
		() =>
			sample
				? buildRows(sample.processes, { query, filter, order, group })
				: null,
		[sample, query, filter, order, group],
	);
	// What was on the screen, for as long as the order holds. Another search or order is another list.
	const last = useRef<{ key: string; shown: Shown[] }>(undefined);
	const key = JSON.stringify([query, filter, order, group]);
	const shown = view
		? holdOrder(
				held && last.current?.key === key ? last.current.shown : null,
				view.rows,
				view.all,
			)
		: [];
	last.current = view ? { key, shown } : undefined;

	const shares = sample?.shares;
	const lines = linesOf(shown, unfolded, (share) =>
		Math.max(0, shares?.findIndex((s) => s.share === share) ?? 0),
	);

	const activate = useCallback((line: Line) => {
		const { row } = line;
		if (row.type === "group")
			setUnfolded((before) => {
				const next = new Set(before);
				if (!next.delete(row.id)) next.add(row.id);
				return next;
			});
		else if (row.process) setSelected({ id: row.id, process: row.process });
	}, []);

	// The chosen process as it is now, else as it was last.
	const current = selected
		? sample?.processes.find((p) => `${p.pid}:${p.startTime}` === selected.id)
		: undefined;
	const seen = useRef<ProcessUse>(undefined);
	if (current) seen.current = current;
	const details =
		current ??
		(selected &&
		seen.current &&
		`${seen.current.pid}:${seen.current.startTime}` === selected.id
			? seen.current
			: selected?.process);
	const facts = useSystemFacts(selected !== null).data;
	const startedAt =
		facts && details
			? facts.at -
				facts.uptimeSeconds * 1000 +
				(details.startTime * 1000) / TICKS_PER_SECOND
			: null;

	const listed = !live.refused && !live.unavailable;
	const chooseOrder = (key: OrderKey) =>
		setOrder({ key, dir: defaultDir(key) });

	let body: React.ReactNode;
	if (live.refused) {
		body = (
			<Empty
				icon="cpu"
				title="The process list was not opened"
				text={live.refused}
				actions={<Button onClick={live.retry}>Try again</Button>}
			/>
		);
	} else if (live.unavailable) {
		body = (
			<Card>
				<Empty
					icon="cpu"
					title="The process list is not available"
					text="The host did not answer. neod tries again on its own."
				/>
			</Card>
		);
	} else if (!sample) {
		body = (
			<Card>
				<p className="dim">Reading the process list…</p>
			</Card>
		);
	} else if (lines.length === 0) {
		body = (
			<Card>
				<NothingShown
					sample={sample}
					query={query.trim()}
					filter={filter}
					onClear={() => setQuery("")}
				/>
			</Card>
		);
	} else {
		body = (
			<>
				{/* the list keeps what it shows while it is old, dimmed */}
				<div
					ref={hold.ref}
					className={sample.stale ? "prc-list prc-stale" : "prc-list"}
					{...hold.listProps}
				>
					{wide ? (
						<LiveTable
							lines={lines}
							order={order}
							onSort={(k) => setOrder((before) => nextOrder(before, k))}
							selected={selected?.id ?? null}
							onActivate={activate}
						/>
					) : (
						<LiveCards
							lines={lines}
							orderKey={order.key}
							onActivate={activate}
						/>
					)}
				</div>
				<p className="prc-foot">{FOOT}</p>
			</>
		);
	}

	return (
		<section className="prc" aria-label="Processes">
			<div className="prc-parts">
				<Segmented
					size="md"
					block={phone}
					label="Part"
					value="processes"
					options={PARTS}
				/>
			</div>
			{listed ? (
				<div className="prc-tools">
					<div className="prc-search">
						<Input
							type="search"
							icon="search"
							value={query}
							placeholder="Search process, command, user, app or share…"
							aria-label="Search processes"
							onChange={(e) => setQuery(e.target.value)}
						/>
					</div>
					<label className="prc-order" htmlFor={orderId}>
						Order by
						<Select
							id={orderId}
							value={order.key}
							options={ORDER_OPTIONS}
							onChange={(e) => chooseOrder(e.target.value as OrderKey)}
						/>
					</label>
					{wide ? null : <Help label="the columns" text={ALL_HELP} />}
					<Chips
						options={FILTER_OPTIONS}
						value={filter}
						onValueChange={(v) => setFilter(v as Filter)}
						scroll={!wide}
					/>
					<Switch
						label="Group by app"
						checked={group}
						onChange={(e) => setGroup(e.target.checked)}
					/>
					{live.conn === "live" && sample && !sample.stale ? (
						<span className="prc-status">
							<span className="live-dot" />
							{held ? "Live, order held" : "Live, every 3 s"}
						</span>
					) : null}
				</div>
			) : null}
			{sample?.stale ? (
				<Banner kind="warn" title="Showing the last list">
					The host did not answer the latest request. This list is a few seconds
					old and updates when it answers again.
				</Banner>
			) : null}
			{live.conn === "reconnecting" ? (
				<Banner kind="info" title="Reconnecting">
					The connection to neod dropped; the list updates when it is back.
				</Banner>
			) : null}
			{sample?.truncated && lines.length > 0 ? (
				<Banner kind="info">{truncatedText(sample)}</Banner>
			) : null}
			{body}
			{selected && details ? (
				<DetailsPanel
					process={details}
					ended={sample !== null && !current}
					startedAt={startedAt}
					onClose={() => setSelected(null)}
				/>
			) : null}
		</section>
	);
}

/** The server keeps the list short: what it holds, and how many there are. */
function truncatedText(sample: OverviewSample): string {
	const listed = count(sample.processes.length);
	return sample.totalProcesses > PROC_SAMPLE_MAX
		? `This host has more than ${count(PROC_SAMPLE_MAX)} processes; the list shows the first ${listed}.`
		: `This host has ${count(sample.totalProcesses)} processes; the list shows ${listed} of them.`;
}

function NothingShown({
	sample,
	query,
	filter,
	onClear,
}: {
	sample: OverviewSample;
	query: string;
	filter: Filter;
	onClear: () => void;
}) {
	if (filter === "nas" && !query)
		return <Empty icon="hard-drive" title={NOBODY_ON_THE_NAS} />;
	const total = `Nothing in the ${count(sample.totalProcesses)} processes`;
	const text = query
		? `${total} matches “${query}”.`
		: filter === "rw"
			? `${total} is reading or writing right now.`
			: `${total} is using the network right now.`;
	return (
		<Empty
			icon="search"
			title="No process matches"
			text={text}
			actions={
				query ? <Button onClick={onClear}>Clear search</Button> : undefined
			}
		/>
	);
}
