import { MemoryKind, type Passage } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { errorText } from "@/lib/errors";
import { formatDate, formatShortDate, formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { AddComputerDialog } from "./AddComputerDialog";
import { FilterChip } from "./filter-chip";
import { MemoryFrame } from "./MemoryFrame";
import { mapSource } from "./map/source";
import { useMapView } from "./map/store";
import { usePhone } from "./map/use-map";
import {
	matchCount,
	nameOf,
	numberOf,
	plural,
	TIME_OPTIONS,
	type TimeFilter,
} from "./model";
import { NoteHits } from "./NoteHits";
import { memoryKeys, useNames, useOverview, useProjects } from "./queries";
import { SearchExtras } from "./SearchExtras";
import { SafeText, visible } from "./safe-text";
import { type Filters, NO_FILTERS, setSearch, useSearch } from "./search-store";
import { setTimeline } from "./timeline-store";
import { isNotReady, isNotRunning, useSearchResults } from "./use-search";

// loaded only where there is a map to draw
const SearchGraph = lazy(() =>
	import("./map/SearchGraph").then((m) => ({ default: m.SearchGraph })),
);

export const KINDS: Record<
	Exclude<MemoryKind, "read">,
	{ label: string; icon: IconName }
> = {
	message: { label: "Message", icon: "user" },
	answer: { label: "Answer", icon: "sparkles" },
	command: { label: "Command", icon: "terminal" },
	change: { label: "File change", icon: "file-diff" },
};
const kindOf = (kind: MemoryKind) =>
	kind === "read" ? { label: "File read", icon: "eye" as const } : KINDS[kind];

const EXAMPLES = [
	"caddy reload",
	"pnpm",
	"Zeitzone",
	"no space left",
	"time zone",
];

function FilterChips() {
	const { filters } = useSearch();
	const projects = useProjects().data ?? [];
	const names = useNames();
	const set = (patch: Partial<Filters>) =>
		setSearch({
			filters: { ...filters, ...patch },
			now: Date.now(),
			open: {},
		});
	return (
		<div className="mm-filters">
			<FilterChip
				value={filters.project}
				options={[
					["", "All projects"],
					...projects
						.filter((p) => p.sessions > 0)
						.map((p): [string, string] => [p.id, p.name]),
				]}
				onPick={(project) => set({ project })}
			/>
			<FilterChip
				value={filters.device}
				options={[["", "All computers"], ...names]}
				onPick={(device) => set({ device })}
			/>
			<FilterChip
				value={filters.days}
				options={TIME_OPTIONS}
				onPick={(days) => set({ days: days as TimeFilter })}
			/>
			<FilterChip
				value={filters.kind}
				options={[
					["", "All kinds"],
					["fact", "Facts"],
					["note", "Notes"],
					...Object.entries(KINDS).map(([v, k]): [string, string] => [
						v,
						k.label,
					]),
					["chat", "Assistant chats"],
				]}
				onPick={(kind) =>
					set({
						kind:
							kind === "fact" ||
							kind === "note" ||
							kind === "chat" ||
							kind === ""
								? kind
								: MemoryKind.parse(kind),
					})
				}
			/>
			{Object.values(filters).some(Boolean) ? (
				<button
					type="button"
					className="btn btn-link mm-clear"
					onClick={() => setSearch({ filters: NO_FILTERS, open: {} })}
				>
					Clear filters
				</button>
			) : null}
		</div>
	);
}

/** The kind of a match; a match without a marked word was found by its meaning. */
function KindTag({ passage }: { passage: Passage }) {
	const kind = kindOf(passage.kind);
	return (
		<>
			<span className="mm-kind">
				<Icon name={kind.icon} size="sm" />
				{kind.label}
			</span>
			{passage.marks.length === 0 ? (
				<Badge kind="outline">Similar meaning</Badge>
			) : null}
		</>
	);
}

function PassageText({ passage }: { passage: Passage }) {
	const code = passage.kind === "command" || passage.kind === "change";
	return (
		<div className={code ? "mm-hit-t is-code" : "mm-hit-t"} dir="auto">
			<SafeText
				text={passage.text}
				marks={passage.marks}
				flat={code ? "  ·  " : " "}
				links={false}
			/>
		</div>
	);
}

const hrefOf = (session: string, passage: Passage) =>
	`/memory/c/${session}/${numberOf(passage.address)}`;

function Results() {
	const state = useSearch();
	const projects = useProjects().data ?? [];
	const results = useSearchResults();
	const { conversations, asked } = results;
	const storage = useQuery({
		queryKey: memoryKeys.storage,
		queryFn: () => trpcClient.memory.storage.get.query(),
		enabled: results.rebuilding,
		refetchInterval: results.rebuilding ? 5_000 : false,
	}).data;
	const filtered = Object.values(state.filters).some(Boolean);

	if (results.error && isNotRunning(results.error))
		return (
			<Banner kind="error" title="Search is not running">
				Neither by words nor by meaning. neod goes on trying. On the server,
				systemctl status neo-memory.socket and journalctl -u neo-memory say why.
			</Banner>
		);
	if (results.error)
		return isNotReady(results.error) ? (
			<Empty
				icon="search"
				title="Search is not ready yet"
				text="What your computers send is already stored and can be read under Projects."
			/>
		) : (
			<Banner kind="error" title="The search did not work">
				{errorText(results.error)}
			</Banner>
		);
	if (results.isPending) return <Skeleton kind="rows" />;

	const percent = storage?.rebuildPercent;
	const wordsOnly = results.meaning ? (
		<div className="mm-gap">
			<Banner
				title={
					results.meaning === "loading"
						? "Searching by words for now. Search by meaning is getting ready."
						: "Searching by words only: the search model is not on neod yet."
				}
			/>
		</div>
	) : null;
	const rebuilding = results.rebuilding ? (
		<div className="mm-gap">
			<Banner title="The search index is being rebuilt">
				Search still works. Some older passages may be missing until it is done.
				{percent === null || percent === undefined ? null : (
					<span className="mm-grow">
						<Progress
							label="Rebuilding"
							value={percent}
							right={`${Math.round(percent)}%`}
						/>
					</span>
				)}
			</Banner>
		</div>
	) : null;
	const note = (
		<>
			{wordsOnly}
			{rebuilding}
		</>
	);

	const pages = results.pages ?? [];
	const facts = results.facts ?? [];
	const chats = results.chats ?? [];
	const notes = results.notes ?? [];
	const summaries = results.summaries ?? [];
	const noted = notes.length + summaries.length;
	const words = asked.split(/\s+/).filter(Boolean);
	// what none of the words stands in is kept apart: it is only the nearest neod has
	const half = (near: boolean) => ({
		conversations: conversations.filter((c) => isNear(c) === near),
		pages: pages.filter((p) => (p.best.marks.length === 0) === near),
		facts: facts.filter((f) => !!f.nearest === near),
		chats: chats.filter((c) => isNear(c) === near),
	});
	const exact = half(false);
	const near = half(true);
	const listed = ({
		conversations: some,
		pages: written,
		facts: of,
		chats: from,
	}: typeof exact) => (
		<>
			<SearchExtras
				pages={written}
				facts={of}
				chats={from}
				projects={projects}
				words={words}
			/>
			{some.length > 0 ? <Conversations conversations={some} /> : null}
		</>
	);

	const found =
		conversations.length + pages.length + facts.length + chats.length + noted;
	if (found === 0)
		return (
			<>
				{note}
				<Empty
					icon="search-x"
					title="Nothing found"
					text={`No passage matches “${visible(asked)}”${filtered ? " with these filters" : ""}.`}
					actions={
						filtered ? (
							<Button onClick={() => setSearch({ filters: NO_FILTERS })}>
								Clear filters
							</Button>
						) : (
							<Button onClick={() => setSearch({ q: "" })}>Clear search</Button>
						)
					}
				/>
			</>
		);

	// the number of all hits, where the page holds only the best of them
	const unshown = [
		[results.total, conversations.length, "conversation"],
		[results.factsTotal, facts.length, "fact"],
		[results.chatsTotal, chats.length, "Assistant chat"],
		[results.notesTotal, noted, "note"],
	]
		.filter(([total, shown]) => Number(total ?? 0) > Number(shown))
		.map(([total, , word]) => plural(Number(total), String(word)));
	const anyNear = Object.values(near).some((of) => of.length > 0);
	return (
		<>
			{note}
			{unshown.length > 0 ? (
				<p className="mm-count">
					In all: {unshown.join(", ")}. The best are shown.
				</p>
			) : null}
			<NoteHits
				notes={notes}
				summaries={summaries}
				projects={projects}
				words={words}
			/>
			{listed(exact)}
			{anyNear ? (
				<>
					<h2 className="mm-near">Not an exact match</h2>
					{listed(near)}
				</>
			) : null}
			{results.hasNextPage ? (
				<div className="mm-next">
					<Button
						loading={results.isFetchingNextPage}
						onClick={() => void results.fetchNextPage()}
					>
						Show more results
					</Button>
				</div>
			) : null}
		</>
	);
}

/** No word of the search stands in any passage of it. */
const isNear = ({ best, more }: { best: Marked; more: Marked[] }) =>
	[best, ...more].every((passage) => passage.marks.length === 0);
type Marked = { marks: unknown[] };

function Conversations({
	conversations,
}: {
	conversations: ReturnType<typeof useSearchResults>["conversations"];
}) {
	const state = useSearch();
	const names = useNames();
	const projects = useProjects().data ?? [];
	const projectName = (id: string) =>
		projects.find((p) => p.id === id)?.name ?? "";
	return (
		<>
			<p className="mm-count">
				{plural(matchCount(conversations), "match", "matches")} in{" "}
				{plural(conversations.length, "conversation")}
			</p>
			<div className="card mm-hits mm-gap">
				{conversations.map((conversation) => {
					const open = state.open[conversation.session] === true;
					const more = [...conversation.more].sort(
						(a, b) => numberOf(a.address) - numberOf(b.address),
					);
					const subs = `more-${conversation.session}`;
					return (
						<div className="mm-group" key={conversation.session}>
							<a
								className="mm-hit"
								data-map-id={conversation.session}
								href={hrefOf(conversation.session, conversation.best)}
							>
								<div className="mm-hit-title">
									<bdi>{visible(conversation.title)}</bdi>
								</div>
								<div className="mm-hit-h">
									<bdi className="mm-hit-p">
										{projectName(conversation.project)}
									</bdi>
									<bdi>{nameOf(names, conversation.device)}</bdi>
									<span className="mm-hit-time">
										{formatShortDate(conversation.at)},{" "}
										{formatTime(conversation.at)}
									</span>
								</div>
								<div className="mm-hit-h mm-hit-k">
									<KindTag passage={conversation.best} />
								</div>
								<PassageText passage={conversation.best} />
							</a>
							{more.length > 0 ? (
								<>
									<button
										type="button"
										className="mm-more-btn"
										aria-expanded={open}
										aria-controls={subs}
										onClick={() =>
											setSearch({
												open: {
													...state.open,
													[conversation.session]: !open,
												},
											})
										}
									>
										<Icon name="chevron-right" size="sm" />
										{more.length} more here
									</button>
									<div className="mm-subs" id={subs} hidden={!open}>
										{open
											? more.map((passage) => (
													<a
														className="mm-sub"
														key={passage.address}
														href={hrefOf(conversation.session, passage)}
													>
														<div className="mm-hit-h">
															<KindTag passage={passage} />
														</div>
														<PassageText passage={passage} />
													</a>
												))
											: null}
									</div>
								</>
							) : null}
						</div>
					);
				})}
			</div>
		</>
	);
}

export function SearchPage() {
	const { q } = useSearch();
	const overview = useOverview();
	const [adding, setAdding] = useState(false);
	// a conversation opened from here leads back here
	useEffect(() => setTimeline({ origin: "search" }), []);
	const data = overview.data;
	const phone = usePhone();
	const { graphHidden } = useMapView();
	// the graph beside the results, once neod serves a map and there is something on it
	const useMap = (data?.sessions ?? 0) > 0 ? mapSource : null;

	let body: React.ReactNode;
	if (data === undefined)
		body = overview.error ? (
			<Banner kind="error" title="Memory cannot be read">
				{errorText(overview.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	else if (data.sessions === 0)
		body = (
			<Empty
				icon="brain"
				title="Memory is on. Nothing has arrived yet."
				text="Add a computer, then open Claude Code in a project folder. It asks there whether neod should remember the project."
				actions={
					<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
						Add a computer
					</Button>
				}
			/>
		);
	else if (q.trim() === "")
		body = (
			<>
				<Empty
					icon="search"
					title="Search your conversations"
					text={`${plural(data.sessions, "session")}${data.computers > 0 ? ` from ${plural(data.computers, "computer")}` : ""} in ${plural(data.projects, "project")}${data.oldestAt === null ? "" : `, the oldest from ${formatDate(data.oldestAt)}`}. Words in German or English, names, commands and error codes.`}
				/>
				<div className="mm-examples">
					<span className="t12 dim">For example</span>
					{EXAMPLES.map((example) => (
						<button
							type="button"
							className="chip"
							key={example}
							onClick={() => setSearch({ q: example, open: {} })}
						>
							{example}
						</button>
					))}
				</div>
			</>
		);
	else body = <Results />;

	return (
		<MemoryFrame
			section="search"
			title="Search"
			narrow={!useMap || phone || graphHidden}
			fill={!!useMap && !phone && !graphHidden}
		>
			<label className="mm-search">
				<Icon name="search" />
				<input
					type="search"
					placeholder="Search everything"
					aria-label="Search everything"
					autoComplete="off"
					maxLength={500}
					value={q}
					// the index process and its model start while the question is typed
					onFocus={() => void trpcClient.memory.warm.mutate()?.catch(() => {})}
					onChange={(event) => setSearch({ q: event.target.value, open: {} })}
				/>
			</label>
			<FilterChips />
			{useMap ? (
				<Suspense fallback={<div aria-live="polite">{body}</div>}>
					<SearchGraph useMap={useMap}>
						<div aria-live="polite">{body}</div>
					</SearchGraph>
				</Suspense>
			) : (
				<div aria-live="polite">{body}</div>
			)}
			{adding ? <AddComputerDialog onClose={() => setAdding(false)} /> : null}
		</MemoryFrame>
	);
}
