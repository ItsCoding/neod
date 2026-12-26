import type { ProcessUse } from "@neo/shared";
import { type FocusEvent, useCallback, useId, useMemo, useRef } from "react";
import { Chips } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { Input, Select, Switch } from "@/components/ui/fields";
import { useShownBox } from "@/features/activity/box-context";
import { useWideLayout } from "@/features/native/app-host";
import { type Line, linesOf } from "./cells";
import { Help } from "./Help";
import { holdOrder, type Shown } from "./held-order";
import { LiveCards } from "./LiveCards";
import { LiveTable } from "./LiveTable";
import { NotOpened, OldNotices } from "./Notices";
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
import { shareColor } from "./share-color";
import {
	allHelp,
	boxFoot,
	count,
	cutList,
	FIRST_LOOK,
	FOOT,
	filesNotLookedAt,
	firstLook,
	NOBODY_ON_THE_NAS,
	NOT_ALL_READ_NAS,
	notAllRead,
	SHARED_NOT_COUNTED,
} from "./texts";
import { useHold } from "./use-hold";
import type { OverviewSample, useOverview } from "./useOverview";

/** How the list is looked at. Kept above the parts of the tab, so that a switch of parts keeps it. */
export interface ListView {
	query: string;
	filter: Filter;
	order: Order;
	group: boolean;
	unfolded: ReadonlySet<string>;
}

export const FIRST_VIEW: ListView = {
	query: "",
	filter: "all",
	order: { key: "disk", dir: "desc" },
	group: false,
	unfolded: new Set(),
};

/** The list of every process: its tools, what it says about itself, and the table or the cards. */
export function LiveList({
	live,
	view,
	onView,
	selected,
	holding,
	onSelect,
}: {
	live: ReturnType<typeof useOverview>;
	view: ListView;
	onView: (change: (before: ListView) => ListView) => void;
	/** The row whose details are open. */
	selected: string | null;
	/** The details are open, or the focus is on its way back from them: the order holds. */
	holding: string | null;
	onSelect: (id: string, process: ProcessUse) => void;
}) {
	const wide = useWideLayout();
	const box = useShownBox();
	const orderId = useId();
	const hold = useHold();
	const held = hold.held || holding !== null;
	const { sample } = live;
	const { query, filter, order, group, unfolded } = view;

	const built = useMemo(
		() =>
			sample
				? buildRows(sample.processes, { query, filter, order, group })
				: null,
		[sample, query, filter, order, group],
	);
	// The row the focus is in: it stays while the order holds, however short its process lived.
	const focused = useRef<string>(undefined);
	// What was on the screen, for as long as the order holds. Another search or order is another list.
	const last = useRef<{ key: string; shown: Shown[] }>(undefined);
	const key = JSON.stringify([query, filter, order, group]);
	const shown = built
		? holdOrder(
				held && last.current?.key === key ? last.current.shown : null,
				built.rows,
				built.all,
				{
					truncated: sample?.truncated,
					keep: new Set([focused.current ?? "", holding ?? ""]),
				},
			)
		: [];
	last.current = built ? { key, shown } : undefined;

	for (const share of sample?.shares ?? []) shareColor(share.share);
	const lines = linesOf(shown, unfolded);

	// A row that says the same is not drawn again, so what it does looks the row up as it is now.
	const drawn = useRef<Line[]>(lines);
	drawn.current = lines;
	const activate = useCallback(
		(id: string) => {
			const row = drawn.current.find((line) => line.row.id === id)?.row;
			if (row?.type === "group")
				onView((before) => {
					const next = new Set(before.unfolded);
					if (!next.delete(id)) next.add(id);
					return { ...before, unfolded: next };
				});
			else if (row?.process) onSelect(id, row.process);
		},
		[onView, onSelect],
	);

	const set = (change: Partial<ListView>) =>
		onView((before) => ({ ...before, ...change }));
	const chooseOrder = (key: OrderKey) =>
		set({ order: { key, dir: defaultDir(key) } });
	const listed = !live.refused && !live.unavailable;

	let body: React.ReactNode;
	if (live.refused) {
		body = <NotOpened live={live} />;
	} else if (live.unavailable) {
		body = (
			<Card>
				<Empty
					icon="cpu"
					title="The process list is not available"
					text={
						box
							? live.unavailable.message
							: "The host did not answer. neod tries again on its own."
					}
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
					first={live.first}
					view={view}
					onClear={() => set({ query: "" })}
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
					onFocusCapture={(event: FocusEvent) => {
						focused.current =
							event.target.closest<HTMLElement>("[data-row]")?.dataset.row;
					}}
					onBlurCapture={(event: FocusEvent) => {
						if (!event.currentTarget.contains(event.relatedTarget))
							focused.current = undefined;
					}}
				>
					{wide ? (
						<LiveTable
							lines={lines}
							order={order}
							onSort={(k) =>
								onView((before) => ({
									...before,
									order: nextOrder(before.order, k),
								}))
							}
							selected={selected}
							onActivate={activate}
							nas={box === null}
						/>
					) : (
						<LiveCards
							lines={lines}
							orderKey={order.key}
							onActivate={activate}
						/>
					)}
				</div>
				<p className="prc-foot">{box ? boxFoot(box.hostName) : FOOT}</p>
			</>
		);
	}

	return (
		<>
			{listed ? (
				<div className="prc-tools">
					<div className="prc-search">
						<Input
							type="search"
							icon="search"
							value={query}
							placeholder={
								box
									? "Search process, command, user or app…"
									: "Search process, command, user, app or share…"
							}
							aria-label="Search processes"
							onChange={(e) => set({ query: e.target.value })}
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
					{wide ? null : <Help label="the columns" text={allHelp(box?.name)} />}
					<Chips
						options={
							box
								? FILTER_OPTIONS.filter((o) => o.value !== "nas")
								: FILTER_OPTIONS
						}
						value={filter}
						onValueChange={(v) => set({ filter: v as Filter })}
						scroll={!wide}
					/>
					<Switch
						label="Group by app"
						checked={group}
						onChange={(e) => set({ group: e.target.checked })}
					/>
					{/* always there, so that a screen reader hears it change */}
					<span className="prc-status" role="status">
						{live.conn === "live" && sample && !sample.stale ? (
							<>
								<span className="live-dot" />
								{held ? "Live, order held" : "Live, every 3 s"}
							</>
						) : null}
					</span>
				</div>
			) : null}
			<OldNotices live={live} />
			{sample?.truncated && lines.length > 0 ? (
				<Banner kind="info">
					{cutList(box?.name, box ? sample.totalProcesses : undefined)}
				</Banner>
			) : null}
			{body}
		</>
	);
}

/** Why the list is empty. It claims no more than was looked at. */
function NothingShown({
	sample,
	first,
	view,
	onClear,
}: {
	sample: OverviewSample;
	/** The list is the first one of its connection. */
	first: boolean;
	view: ListView;
	onClear: () => void;
}) {
	const { filter } = view;
	const query = view.query.trim();
	const clear = query ? (
		<Button onClick={onClear}>Clear search</Button>
	) : undefined;
	const partial = notAllRead(sample.shares);
	const unlooked = filesNotLookedAt(first, sample);
	// with a search, "it matched nothing" is true whatever was looked at
	if (filter === "nas" && !query)
		return (
			<Empty
				icon="hard-drive"
				title={
					partial ? NOT_ALL_READ_NAS : unlooked ? FIRST_LOOK : NOBODY_ON_THE_NAS
				}
			/>
		);
	if ((filter === "rw" || filter === "net") && firstLook(sample))
		return <Empty icon="search" title={FIRST_LOOK} actions={clear} />;
	return (
		<Empty
			icon="search"
			title="No process matches"
			text={nothingText(sample, view, partial || unlooked)}
			actions={clear}
		/>
	);
}

function nothingText(
	sample: OverviewSample,
	view: ListView,
	/** Open files may be missing from the list: then it speaks only of the processes it lists. */
	filesUnsure: boolean,
): string {
	const { filter, group } = view;
	const query = view.query.trim();
	const cut = sample.truncated;
	const all = `Nothing in the ${count(sample.totalProcesses)} processes`;
	if (query) {
		if (filter === "all")
			return `${cut ? "No listed process" : all} matches “${query}”.`;
		const chip = FILTER_OPTIONS.find((o) => o.value === filter)?.label;
		const listed = cut || (filter === "nas" && filesUnsure) ? "listed " : "";
		return `No ${listed}process under “${chip}” matches “${query}”.`;
	}
	if (filter === "rw")
		return `${cut ? "No listed process" : all} is reading or writing right now.`;
	// the processes of a shared network are not under this filter: nothing is said of them
	if (!group && sample.processes.some((p) => p.netSharedWith > 0))
		return `No ${cut ? "listed " : ""}process with a network of its own is using the network right now. ${SHARED_NOT_COUNTED}`;
	return `${cut ? "No listed process" : all} is using the network right now.`;
}
