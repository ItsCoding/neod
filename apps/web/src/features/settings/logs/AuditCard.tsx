import {
	AUDIT_CATEGORIES,
	AUDIT_EXPORT_ROWS,
	AUDIT_KEEP_DAYS,
	AUDIT_SEARCH_CHARS,
	type AuditCategoryId,
	type AuditEntryView,
	type AuditFilter,
	type AuditPage,
	type AuditRetention,
	type AuditWho,
	type BoxId,
	type BoxView,
} from "@neo/shared";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useId, useState } from "react";
import { Badge, Chip } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, RadioCards, Select, Switch } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { downloadText } from "@/lib/download";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { formatDate, formatShortDateTime, formatTime } from "@/lib/format";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { addedBoxes, useBoxes } from "../boxes/queries";
import { actionWords, isOnlyAnId } from "./audit-words";
import { Filters } from "./Filters";
import { NotFromHere } from "./JournalCard";
import { SearchField } from "./SearchField";

const TITLE = "Who did what";
const DAY_MS = 86_400_000;

type Time = "1" | "7" | "30" | "all";
const TIMES: { value: Time; label: string }[] = [
	{ value: "1", label: "Last 24 hours" },
	{ value: "7", label: "Last 7 days" },
	{ value: "30", label: "Last 30 days" },
	{ value: "all", label: "Everything kept" },
];
const WHO: Record<AuditWho, string> = {
	owner: "You",
	token: "An API token",
	assistant: "The Assistant",
	neod: "neod itself",
};
const NETWORK = {
	lan: "home network",
	tailscale: "Tailscale",
	internet: "Internet",
} as const;
const CATEGORY = new Map<AuditCategoryId, string>([
	...AUDIT_CATEGORIES.map(({ id, label }) => [id, label] as const),
	["other", "Other"],
]);
const KEPT: Record<AuditRetention["days"], string> = {
	90: "90 days",
	365: "1 year",
	730: "2 years",
	1825: "5 years",
};

interface Chosen {
	time: Time;
	categories: AuditCategoryId[];
	who: AuditWho | "";
	box: BoxId | "";
	failures: boolean;
	search: string;
}
const FIRST: Chosen = {
	time: "7",
	categories: [],
	who: "",
	box: "",
	failures: false,
	search: "",
};

/** `from`: the moment the filter was chosen, so that every page of it counts back from the same one. */
export function filterOf(chosen: Chosen, from: number): AuditFilter {
	const { time, categories, who, box, failures, search } = chosen;
	return {
		...(time !== "all" && { since: from - Number(time) * DAY_MS }),
		...(categories.length > 0 && { categories }),
		...(who && { who }),
		...(box && { box }),
		...(failures && { failures }),
		...(search && { search }),
	};
}

const whoText = (entry: AuditEntryView): string => {
	if (entry.who === "token")
		return entry.name ? `API token ${entry.name}` : WHO.token;
	if (entry.who === null)
		return entry.name === "cli"
			? "The command line"
			: (entry.name ?? "Not known");
	return WHO[entry.who];
};
const fromText = (entry: AuditEntryView): string | null =>
	entry.ip === null
		? null
		: entry.network
			? `${entry.ip} · ${NETWORK[entry.network]}`
			: entry.ip;

/** The extras of an entry, each on its line; long values are cut. */
function detailText(detail: string): string {
	try {
		return JSON.stringify(
			JSON.parse(detail),
			(_key, value) =>
				typeof value === "string" && value.length > 200
					? `${value.slice(0, 200)}…`
					: value,
			2,
		);
	} catch {
		return detail;
	}
}

function Entry({
	entry,
	boxName,
	open,
	onToggle,
}: {
	entry: AuditEntryView;
	boxName: string | null;
	open: boolean;
	onToggle: () => void;
}) {
	const id = useId();
	const toast = useToast();
	const time = (
		<time dateTime={new Date(entry.at).toISOString()}>
			{formatShortDateTime(entry.at)}
		</time>
	);
	const category = CATEGORY.get(entry.category) ?? "Other";
	if (entry.hidden || entry.action === null)
		return (
			<li className="lg-line">
				<div className="lg-line-b is-audit is-closed">
					{time}
					<span className="lg-what">
						<b>{category}</b>
						<small>In an app that is not shown on this network.</small>
					</span>
				</div>
			</li>
		);
	const words = actionWords(entry.action);
	const from = fromText(entry);
	const about = [
		entry.target && !isOnlyAnId(entry.target) ? entry.target : null,
		// this server is what nearly every entry is about: only another one is named
		boxName && (entry.box ?? "local") !== "local" ? `on ${boxName}` : null,
	].filter(Boolean);
	return (
		<li className="lg-line">
			<button
				type="button"
				className="lg-line-b is-audit"
				aria-expanded={open}
				aria-controls={open ? id : undefined}
				onClick={onToggle}
			>
				{time}
				<span className="lg-what">
					<b className={words ? undefined : "mono"}>{words ?? entry.action}</b>
					{about.length > 0 ? <small>{about.join(" · ")}</small> : null}
				</span>
				<span className="lg-by">
					{whoText(entry)}
					{from ? <small>{from}</small> : null}
				</span>
				{entry.failed ? (
					<Badge kind="error" sq>
						Failed or refused
					</Badge>
				) : null}
			</button>
			{open ? (
				<div className="lg-more" id={id}>
					<Kv
						compact
						items={[
							{
								k: "Time",
								value: `${formatDate(entry.at)}, ${formatTime(entry.at, undefined, true)}`,
							},
							{ k: "Action", value: entry.action, mono: true },
							{ k: "Kind", value: category },
							{ k: "Who", value: whoText(entry) },
							{ k: "About", value: entry.target ?? "–" },
							{ k: "From", value: from ?? "The server itself" },
							...(boxName ? [{ k: "Box", value: boxName }] : []),
						]}
					/>
					{entry.detail ? (
						<pre className="lg-json">{detailText(entry.detail)}</pre>
					) : null}
					<Button
						size="sm"
						icon="copy"
						onClick={() =>
							void copyText(JSON.stringify(entry, null, 2)).then((ok) =>
								toast(ok ? "Entry copied" : "The browser did not allow it", {
									kind: ok ? "success" : "warn",
								}),
							)
						}
					>
						Copy as JSON
					</Button>
				</div>
			) : null}
		</li>
	);
}

function ExportDialog({
	filter,
	onClose,
}: {
	filter: AuditFilter;
	onClose: () => void;
}) {
	const toast = useToast();
	const [format, setFormat] = useState<"csv" | "jsonl">("csv");
	const save = useMutation({
		mutationFn: () => trpcClient.ops.audit.export.mutate({ filter, format }),
		onSuccess: (file) => {
			downloadText(
				file.filename,
				file.text,
				format === "csv" ? "text/csv" : "application/x-ndjson",
			);
			const notes = [
				file.more ? "Older entries did not fit in." : null,
				file.left > 0
					? `${file.left} of apps that are not shown on this network were left out.`
					: null,
			].filter(Boolean);
			toast(
				file.rows === 1
					? "Saved 1 entry"
					: `Saved ${file.rows.toLocaleString("en")} entries`,
				{
					kind: notes.length > 0 ? "warn" : "success",
					...(notes.length > 0 && { sub: notes.join(" ") }),
				},
			);
			onClose();
		},
	});
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !save.isPending && onClose()}
			title="Save a copy"
			subtitle={`What the filter shows now, the newest ${AUDIT_EXPORT_ROWS.toLocaleString("en")} entries at most.`}
			icon="download"
			size="sm"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={save.isPending}
						onClick={() => save.mutate()}
					>
						Save
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<RadioCards
					name="audit-format"
					label="Kind of file"
					value={format}
					onValueChange={(v) => setFormat(v as "csv" | "jsonl")}
					options={[
						{
							value: "csv",
							title: "Table (CSV)",
							desc: "Opens in a spreadsheet.",
						},
						{
							value: "jsonl",
							title: "JSON lines",
							desc: "For a program: one entry on each line.",
						},
					]}
				/>
				{save.error ? (
					<Banner kind="error" title="The copy was not made">
						{errorText(save.error)}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/** How long entries are kept. Less than now deletes some of them, so that is asked, with the password. */
function Kept() {
	const id = useId();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const viewOnly = useViewLevel("settings");
	const key = ["ops", "audit", "retention"] as const;
	const { data } = useQuery({
		queryKey: key,
		queryFn: () => trpcClient.ops.audit.retention.get.query(),
	});
	const [less, setLess] = useState<AuditRetention["days"]>();
	const save = async (days: AuditRetention["days"]) => {
		const kept = await retryAfterConfirm(() =>
			trpcClient.ops.audit.retention.set.mutate({ days }),
		);
		queryClient.setQueryData(key, kept);
		toast(`Entries are kept for ${KEPT[days]}`, { kind: "success" });
	};
	if (!data) return null;
	return (
		<div className="lg-kept">
			<label htmlFor={id}>Entries are kept for</label>
			<Select
				id={id}
				value={String(data.days)}
				disabled={viewOnly}
				options={AUDIT_KEEP_DAYS.map((days) => ({
					value: String(days),
					label: KEPT[days],
				}))}
				onChange={(event) => {
					const days = Number(event.target.value) as AuditRetention["days"];
					if (days < data.days) setLess(days);
					else
						void save(days).catch((cause) => {
							if (!isConfirmCancelled(cause))
								toast("That was not changed", {
									kind: "error",
									sub: errorText(cause),
								});
						});
				}}
			/>
			<span className="dim t12">and never more than 500,000 of them.</span>
			{data.from === null ? null : (
				<p>
					{`From ${formatDate(data.from)} on, neod deletes what is older${
						data.due === 0
							? "."
							: `: ${data.due.toLocaleString("en")} ${data.due === 1 ? "entry" : "entries"} at first. To keep ${data.due === 1 ? "it" : "them"}, choose a longer time before that.`
					}`}
				</p>
			)}
			{less === undefined ? null : (
				<ConfirmDialog
					open
					danger
					title={`Keep entries for only ${KEPT[less]}?`}
					message={`Entries older than ${KEPT[less]} are deleted within a day. They cannot be brought back, except from a backup of neod.`}
					confirmLabel="Keep less"
					onConfirm={() => save(less)}
					onOpenChange={(open) => {
						if (!open) setLess(undefined);
					}}
				/>
			)}
		</div>
	);
}

/** Settings > Logs & audit: the one list of who did what, for all computers together. */
export function AuditCard() {
	const viewOnly = useViewLevel("settings");
	return viewOnly ? <NotFromHere title={TITLE} /> : <Audit />;
}

function Audit() {
	const id = useId();
	const queryClient = useQueryClient();
	const [chosen, setChosen] = useState({ ...FIRST, from: Date.now() });
	const [opened, setOpened] = useState<number>();
	const [saving, setSaving] = useState(false);
	const boxes: BoxView[] = useBoxes().data ?? [];
	const several = addedBoxes(boxes).length > 0;
	const filter = filterOf(chosen, chosen.from);

	const list = useInfiniteQuery({
		queryKey: ["ops", "audit", "list", filter],
		queryFn: ({ pageParam }): Promise<AuditPage> =>
			trpcClient.ops.audit.list.query({
				filter,
				...(pageParam !== null && { beforeId: pageParam }),
			}),
		initialPageParam: null as number | null,
		getNextPageParam: (last) =>
			last.more ? (last.entries.at(-1)?.id ?? null) : null,
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});
	const count = useQuery({
		queryKey: ["ops", "audit", "count", filter],
		queryFn: () => trpcClient.ops.audit.count.query({ filter }),
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	}).data;

	const change = (part: Partial<Chosen>) => {
		setChosen({ ...chosen, ...part, from: Date.now() });
		setOpened(undefined);
	};
	const entries = list.data?.pages.flatMap((page) => page.entries) ?? [];
	const changed = [
		chosen.time !== FIRST.time,
		chosen.categories.length > 0,
		chosen.who !== "",
		chosen.box !== "",
		chosen.failures,
		chosen.search !== "",
	].filter(Boolean).length;
	// this server is only named where there is another one
	const nameOf = (box: BoxId | null) =>
		several
			? (boxes.find((b) => b.id === (box ?? "local"))?.name ?? null)
			: null;

	return (
		<Card
			title={TITLE}
			flush
			className="lg-card"
			actions={
				<Button size="sm" icon="download" onClick={() => setSaving(true)}>
					Save a copy…
				</Button>
			}
			footer={<Kept />}
		>
			<div className="card-b">
				<Filters label="Which entries are shown" set={changed}>
					<Field label="Time" htmlFor={`${id}-time`}>
						<Select
							id={`${id}-time`}
							value={chosen.time}
							options={TIMES}
							onChange={(e) => change({ time: e.target.value as Time })}
						/>
					</Field>
					<Field label="Who" htmlFor={`${id}-who`}>
						<Select
							id={`${id}-who`}
							value={chosen.who}
							options={[
								{ value: "", label: "Anyone" },
								...Object.entries(WHO).map(([value, label]) => ({
									value,
									label,
								})),
							]}
							onChange={(e) => change({ who: e.target.value as AuditWho | "" })}
						/>
					</Field>
					{several ? (
						<Field label="About which box" htmlFor={`${id}-box`}>
							<Select
								id={`${id}-box`}
								value={chosen.box}
								options={[
									{ value: "", label: "All boxes" },
									...boxes.map((b) => ({ value: b.id, label: b.name })),
								]}
								onChange={(e) => change({ box: e.target.value })}
							/>
						</Field>
					) : null}
					<SearchField
						value={chosen.search}
						max={AUDIT_SEARCH_CHARS}
						onSearch={(search) => change({ search })}
					/>
					{/* biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling */}
					<div className="chips lg-kinds" role="group" aria-label="Kinds">
						{[...CATEGORY].map(([category, label]) => {
							const on = chosen.categories.includes(category);
							return (
								<Chip
									key={category}
									pressed={on}
									onClick={() =>
										change({
											categories: on
												? chosen.categories.filter((c) => c !== category)
												: [...chosen.categories, category],
										})
									}
								>
									{label}
								</Chip>
							);
						})}
					</div>
					<Switch
						label="Only what failed or was refused"
						checked={chosen.failures}
						onChange={(e) => change({ failures: e.target.checked })}
					/>
				</Filters>
			</div>
			<div className="lg-bar">
				<span role="status">
					{list.isPending
						? "Reading the list…"
						: count
							? count.count === 0
								? "No entries"
								: `${count.more ? "More than " : ""}${count.count.toLocaleString("en")} ${count.count === 1 ? "entry" : "entries"}, newest first`
							: ""}
				</span>
				<Button
					size="sm"
					variant="ghost"
					icon="refresh"
					onClick={() => {
						change({});
						void queryClient.invalidateQueries({ queryKey: ["ops", "audit"] });
					}}
				>
					Read again
				</Button>
			</div>
			{list.isPending ? (
				<div className="card-b">
					<Skeleton kind="rows" lines={6} />
				</div>
			) : !list.data ? (
				<div className="card-b">
					<Banner
						kind="error"
						title="The list could not be read"
						action={
							<Button size="sm" onClick={() => void list.refetch()}>
								Try again
							</Button>
						}
					>
						{errorText(list.error)}
					</Banner>
				</div>
			) : entries.length === 0 ? (
				<Empty
					icon="file-text"
					title="Nothing matches"
					text="Choose a longer time, or clear the filters."
					actions={
						<Button onClick={() => change({ ...FIRST, time: "all" })}>
							Clear the filters
						</Button>
					}
				/>
			) : (
				<>
					<ul className="lg-lines" aria-label={TITLE}>
						{entries.map((entry) => (
							<Entry
								key={entry.id}
								entry={entry}
								boxName={nameOf(entry.box)}
								open={opened === entry.id}
								onToggle={() =>
									setOpened(opened === entry.id ? undefined : entry.id)
								}
							/>
						))}
					</ul>
					<div className="lg-end">
						{list.isFetchNextPageError ? (
							<Banner kind="error" title="Older entries could not be read">
								{errorText(list.error)}
							</Banner>
						) : null}
						{list.hasNextPage ? (
							<Button
								loading={list.isFetchingNextPage}
								onClick={() => void list.fetchNextPage()}
							>
								Show older entries
							</Button>
						) : (
							<p>That is all of it.</p>
						)}
					</div>
				</>
			)}
			{saving ? (
				<ExportDialog filter={filter} onClose={() => setSaving(false)} />
			) : null}
		</Card>
	);
}
