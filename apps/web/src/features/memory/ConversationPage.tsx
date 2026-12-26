import { type MemoryViewRow, withoutPasteTags } from "@neo/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { errorText, neoCode } from "@/lib/errors";
import { formatDate, formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { ConversationFacts } from "./ConversationFacts";
import { ConversationNotes } from "./ConversationNotes";
import { MemoryFrame } from "./MemoryFrame";
import { showInMap } from "./map/show";
import { mapSource } from "./map/source";
import {
	type ConversationItem,
	groupRows,
	loadAround,
	loadRange,
	matchNumbers,
	nameOf,
	PAGE_BACK,
	parseChange,
	readNames,
} from "./model";
import {
	memoryKeys,
	useConversationNotes,
	useFacts,
	useNames,
	useProjects,
} from "./queries";
import { SafeText, visible, wordMarks } from "./safe-text";
import { useSearch } from "./search-store";
import { useTimelineState } from "./timeline-store";
import { useSearchResults } from "./use-search";

type PageParam = { at: number } | { from: number; until?: number };

const fetchOf = (session: string) => (from: number) =>
	trpcClient.memory.conversations.get.query({ session, from });

function useConversation(session: string, at: number) {
	return useInfiniteQuery({
		queryKey: memoryKeys.conversation(session, at),
		queryFn: ({ pageParam }) => {
			const fetch = fetchOf(session);
			if ("at" in pageParam)
				return pageParam.at > 0 ? loadAround(fetch, pageParam.at) : fetch(1);
			return pageParam.until === undefined
				? fetch(pageParam.from)
				: loadRange(fetch, pageParam.from, pageParam.until);
		},
		initialPageParam: { at } as PageParam,
		getNextPageParam: (last): PageParam | undefined =>
			last.next === null ? undefined : { from: last.next },
		getPreviousPageParam: (first): PageParam | undefined => {
			const start = first.rows[0]?.number ?? 1;
			return start <= 1
				? undefined
				: { from: Math.max(1, start - PAGE_BACK), until: start };
		},
		staleTime: 5 * 60_000,
		refetchOnWindowFocus: false,
		retry: false,
	});
}

/** The nearest box above that scrolls: never a window or the desktop, which `scrollIntoView` would move too. */
function scroller(of: HTMLElement): HTMLElement | null {
	for (let at = of.parentElement; at; at = at.parentElement) {
		const { overflowY } = getComputedStyle(at);
		if (overflowY === "auto" || overflowY === "scroll") return at;
	}
	return null;
}

/** Room for the match bar above the found row. */
const ABOVE = 90;

function Fold({
	found,
	number,
	summary,
	children,
}: {
	found: boolean;
	number: number;
	summary: React.ReactNode;
	children: () => React.ReactNode;
}) {
	const [open, setOpen] = useState(found);
	return (
		<details
			className={found ? "mm-fold is-found" : "mm-fold"}
			data-row={number}
			open={open}
		>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: a summary is a button to the browser; opening is kept in state */}
			<summary
				onClick={(event) => {
					event.preventDefault();
					setOpen(!open);
				}}
			>
				{summary}
				<Icon name="chevron-right" size="sm" />
			</summary>
			{/* only what is open is built: an output may be very long */}
			{open ? <div className="mm-fold-b">{children()}</div> : null}
		</details>
	);
}

const Cut = () => (
	<p className="mm-cut">Part of this was too long and was not sent.</p>
);

const firstLine = (text: string) => {
	const line = text.slice(0, 300).split("\n", 1)[0] ?? "";
	return line.length < text.length ? `${line} …` : line;
};

function Row({
	row,
	found,
	words,
}: {
	row: MemoryViewRow;
	found: boolean;
	words: readonly string[];
}) {
	const rich = (text: string, links = true) => (
		<SafeText text={text} marks={wordMarks(text, words)} links={links} />
	);
	if (row.kind === "message" || row.kind === "answer") {
		const who =
			row.kind === "message"
				? row.lane
					? "Task for a helper"
					: "You"
				: row.lane
					? "Helper"
					: "Claude";
		return (
			<article
				className={`mm-msg is-${row.kind === "message" ? "user" : "answer"}${found ? " is-found" : ""}`}
				data-row={row.number}
			>
				<div className="mm-who">
					{who}
					<span>{formatTime(row.at)}</span>
				</div>
				<p dir="auto">
					{rich(row.kind === "message" ? withoutPasteTags(row.text) : row.text)}
				</p>
				{row.cut ? <Cut /> : null}
			</article>
		);
	}
	if (row.kind === "command") {
		const line = firstLine(row.text);
		return (
			<Fold
				found={found}
				number={row.number}
				summary={
					<>
						<Icon name="terminal" size="sm" />
						<code className="mm-fold-t">{rich(line, false)}</code>
					</>
				}
			>
				{() => (
					<>
						<pre className="mm-cmdline">$ {rich(row.text)}</pre>
						<pre>
							{row.output ? (
								rich(row.output)
							) : (
								<span className="dim">
									{row.outputLeftOut
										? "Output left out: the command may reach a secret file or a place outside the project, or neod cannot follow it"
										: "No output"}
								</span>
							)}
						</pre>
						{row.cut ? <Cut /> : null}
					</>
				)}
			</Fold>
		);
	}
	const change = parseChange(row.text);
	return (
		<Fold
			found={found}
			number={row.number}
			summary={
				<>
					<Icon name="file-diff" size="sm" />
					<span className="mm-fold-t">
						Changed <code className="m">{rich(row.file ?? "", false)}</code>
					</span>
					<span className="mm-stat">
						<b className="ok-t">+{change.added}</b>{" "}
						<b className="bad-t">−{change.removed}</b>
					</span>
				</>
			}
		>
			{() => (
				<>
					<pre className="mm-diff">
						{change.lines.map((line, index) => (
							<span
								// biome-ignore lint/suspicious/noArrayIndexKey: the lines of one stored text
								key={index}
								className={
									line.kind === "add"
										? "is-add"
										: line.kind === "del"
											? "is-del"
											: ""
								}
							>
								{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
								{rich(line.text)}
							</span>
						))}
					</pre>
					{row.cut ? <Cut /> : null}
				</>
			)}
		</Fold>
	);
}

function Item({
	item,
	at,
	words,
}: {
	item: ConversationItem;
	at: number;
	words: readonly string[];
}) {
	if (item.type === "row")
		return <Row row={item.row} found={item.row.number === at} words={words} />;
	const found = item.rows.some((r) => r.number === at);
	return (
		<div
			className={found ? "mm-read is-found" : "mm-read"}
			data-row={found ? at : item.rows[0]?.number}
		>
			<Icon name="eye" size="sm" />
			<span>
				Read{" "}
				{item.rows.flatMap((row) =>
					readNames(row).map((name, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the names of one stored row
						<code className="m" key={`${row.number}-${index}`}>
							<SafeText text={name} marks={wordMarks(name, words)} />
						</code>
					)),
				)}
			</span>
			<span className="dim t11">names only</span>
		</div>
	);
}

export function ConversationPage({
	session,
	at,
}: {
	session: string;
	at: number;
}) {
	const query = useConversation(session, at);
	const go = useGo();
	const projects = useProjects().data;
	const names = useNames();
	const { q } = useSearch();
	const results = useSearchResults();
	const match = results.conversations.find((c) => c.session === session);
	const numbers = match ? matchNumbers(match) : [];
	const position = numbers.indexOf(at);

	const pages = query.data?.pages ?? [];
	const head = pages[0];
	const rows = pages.flatMap((p) => p.rows);

	// the typed words, and what the server marked in the passages it found
	const words = [
		...new Set([
			...q.trim().split(/\s+/),
			...(match ? [match.best, ...match.more] : []).flatMap((p) =>
				p.marks.map(([from, to]) => p.text.slice(from, to)),
			),
		]),
	].filter(Boolean);

	const list = useRef<HTMLDivElement>(null);
	// the address whose row was last scrolled to: a note or a match further on is another
	const scrolled = useRef<number | null>(null);
	// where the first row stood before earlier ones were put above it
	const kept = useRef<{ number: string; top: number } | null>(null);
	const first = rows[0]?.number;
	// the facts stand above the conversation: they are there before it is scrolled to its found row
	const factsDue = useFacts({ session }).isLoading;
	const notes = useConversationNotes(session);
	const notesDue = notes.isLoading;
	const noted = Boolean(notes.data?.summary || notes.data?.notes.length);

	/** Scrolls to the marked row; false while it is not there. */
	const toFound = () => {
		const found = list.current?.querySelector<HTMLElement>(".is-found");
		const box = found && scroller(found);
		if (!found || !box) return false;
		box.scrollTop +=
			found.getBoundingClientRect().top -
			box.getBoundingClientRect().top -
			ABOVE;
		return true;
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: toFound reads the list as it stands then
	useEffect(() => {
		if (factsDue || notesDue || scrolled.current === at) return;
		if (first === undefined || !list.current) return;
		scrolled.current = at;
		toFound();
	}, [first, factsDue, notesDue, at]);

	useLayoutEffect(() => {
		const before = kept.current;
		if (!before || first === undefined || String(first) === before.number)
			return;
		kept.current = null;
		const row = list.current?.querySelector<HTMLElement>(
			`[data-row="${before.number}"]`,
		);
		const box = row && scroller(row);
		if (row && box)
			box.scrollTop += row.getBoundingClientRect().top - before.top;
	}, [first]);

	const earlier = () => {
		const row = list.current?.querySelector<HTMLElement>("[data-row]");
		if (row)
			kept.current = {
				number: row.dataset.row ?? "",
				top: row.getBoundingClientRect().top,
			};
		void query.fetchPreviousPage();
	};

	const { origin } = useTimelineState();
	const section = origin === "timeline" ? "timeline" : "search";
	const back =
		origin === "timeline"
			? { label: "Timeline", href: "/memory/timeline" }
			: { label: "Search results", href: "/memory" };

	if (!head) {
		const gone = neoCode(query.error) === "NOT_FOUND";
		return (
			<MemoryFrame section={section} title="Conversation" back={back} narrow>
				{gone ? (
					<Empty
						icon="search-x"
						title="This conversation was deleted"
						text="It is no longer in neod."
						actions={
							<a className="btn" href="/memory">
								Back to search
							</a>
						}
					/>
				) : query.error ? (
					<Banner
						kind="error"
						title="The conversation cannot be read"
						action={
							<Button size="sm" onClick={() => void query.refetch()}>
								Try again
							</Button>
						}
					>
						{errorText(query.error)}
					</Banner>
				) : (
					<Skeleton kind="rows" />
				)}
			</MemoryFrame>
		);
	}

	const project = projects?.find((p) => p.id === head.project)?.name;
	const lastDay = formatDate(head.lastAt);
	const when = `${formatDate(head.startedAt)}, ${formatTime(head.startedAt)} to ${lastDay === formatDate(head.startedAt) ? "" : `${lastDay}, `}${formatTime(head.lastAt)}`;
	const step = (
		to: number,
		label: string,
		icon: "chevron-up" | "chevron-down",
	) => {
		const off = to === position;
		return (
			<a
				className={`btn btn-sm btn-icon${off ? " is-disabled" : ""}`}
				aria-label={label}
				aria-disabled={off || undefined}
				href={`/memory/c/${session}/${numbers[to]}`}
			>
				<Icon name={icon} />
			</a>
		);
	};

	return (
		<MemoryFrame
			section={section}
			title={visible(head.title) || "Untitled session"}
			phoneTitle="Conversation"
			subtitle={[project, nameOf(names, head.device), when]
				.filter(Boolean)
				.join(" · ")}
			back={back}
			narrow
		>
			{position >= 0 ? (
				<div className="mm-matchbar">
					<span className="mm-match-q">
						<Icon name="search" size="sm" />
						<bdi className="truncate">“{visible(q.trim())}”</bdi>
					</span>
					<span className="num t12">
						{position + 1} of {numbers.length}
					</span>
					{step(Math.max(0, position - 1), "Previous match", "chevron-up")}
					{step(
						Math.min(numbers.length - 1, position + 1),
						"Next match",
						"chevron-down",
					)}
				</div>
			) : null}
			{mapSource ? (
				<div className="row mm-gap">
					<Button
						size="sm"
						icon="network"
						onClick={() =>
							showInMap(
								{ id: session, project: head.project, date: head.lastAt },
								go,
							)
						}
					>
						Show in map
					</Button>
				</div>
			) : null}
			<ConversationNotes
				session={session}
				startedAt={head.startedAt}
				onJump={(row) => row === at && toFound()}
			/>
			<ConversationFacts session={session} />
			{noted ? <h2 className="mm-h3">Conversation</h2> : null}
			<div className="mm-conv" ref={list}>
				{query.hasPreviousPage ? (
					<div className="mm-next">
						<Button
							size="sm"
							loading={query.isFetchingPreviousPage}
							onClick={earlier}
						>
							Show earlier messages
						</Button>
					</div>
				) : null}
				{groupRows(rows).map((item) => (
					<Item
						key={
							item.type === "row" ? item.row.number : `r${item.rows[0]?.number}`
						}
						item={item}
						at={at}
						words={words}
					/>
				))}
				{query.hasNextPage ? (
					<div className="mm-next">
						<Button
							size="sm"
							loading={query.isFetchingNextPage}
							onClick={() => void query.fetchNextPage()}
						>
							Show later messages
						</Button>
					</div>
				) : (
					<p className="mm-end">End of the conversation</p>
				)}
			</div>
		</MemoryFrame>
	);
}
