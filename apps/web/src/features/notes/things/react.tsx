// How the screen shows neod's things: the one feed of a page, and the parts that draw a thing and its state (a shape and a
// word, never colour alone).
import type { DbThingValue, NotesThing, NotesThingState } from "@neo/shared";
import clsx from "clsx";
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { formatTime } from "@/lib/format";
import { useInFront } from "@/lib/visible-interval";
import { useNotesApi } from "../queries";
import { createThingFeed, type ThingFeed } from "./feed";
import { isSelf, THING_INFO } from "./words";
import "./things.css";

const FeedContext = createContext<{ feed: ThingFeed; online: boolean } | null>(
	null,
);

export function ThingsProvider({
	online,
	children,
}: {
	online: boolean;
	children: ReactNode;
}) {
	const outer = useContext(FeedContext);
	// One feed for a page and what is in it: a database inside it asks through the page's.
	const joined = useMemo(
		() => outer && { feed: outer.feed, online: outer.online && online },
		[outer, online],
	);
	if (joined)
		return (
			<FeedContext.Provider value={joined}>{children}</FeedContext.Provider>
		);
	return <OwnFeed online={online}>{children}</OwnFeed>;
}

function OwnFeed({
	online,
	children,
}: {
	online: boolean;
	children: ReactNode;
}) {
	const api = useNotesApi().things;
	const [feed] = useState(() => createThingFeed(api, () => Date.now()));
	const front = useInFront();
	useEffect(() => {
		feed.setActive(front && online);
	}, [feed, front, online]);
	useEffect(() => () => feed.setActive(false), [feed]);
	const value = useMemo(() => ({ feed, online }), [feed, online]);
	return <FeedContext.Provider value={value}>{children}</FeedContext.Provider>;
}

export function useThingFeed() {
	const context = useContext(FeedContext);
	if (!context) throw new Error("no ThingsProvider");
	return context;
}

/** To tell the feed what was just picked. Undefined in a bare editor, which shows the stored names only. */
export const useFeedIfAny = () => useContext(FeedContext)?.feed;

const NOTHING = () => () => {};

/** What neod says about a thing that is on the screen; undefined until it has answered. */
export function useThing(
	ref: Pick<DbThingValue, "kind" | "id"> | null | undefined,
): NotesThing | undefined {
	const context = useContext(FeedContext);
	const feed = context?.feed;
	const kind = ref?.kind;
	const id = ref?.id;
	useEffect(() => {
		if (!feed || !kind || !id) return;
		return feed.watch({ kind, id });
	}, [feed, kind, id]);
	return useSyncExternalStore(feed?.subscribe ?? NOTHING, () =>
		kind && id ? feed?.get({ kind, id }) : undefined,
	);
}

/** When what is shown was read, once it may be old (offline, or the last read failed); else null. */
export function useStaleSince(): number | null {
	const context = useContext(FeedContext);
	const feed = context?.feed;
	const subscribe = feed?.subscribe ?? NOTHING;
	const at = useSyncExternalStore(subscribe, () => feed?.at() ?? null);
	const failed = useSyncExternalStore(subscribe, () => !!feed?.failed());
	return context && (!context.online || failed) ? at : null;
}

export const staleWords = (at: number) => `Status as of ${formatTime(at)}`;

/** A line of its own for a place that the database's "offline" notice does not reach. */
export function StaleLine() {
	const since = useStaleSince();
	return since === null ? null : <p className="dim t12">{staleWords(since)}</p>;
}

export function ThingDot({ state }: { state: NotesThingState }) {
	return <span aria-hidden="true" className={`th-dot th-${state}`} />;
}

/** Shape and word. */
export function ThingState({
	thing,
}: {
	thing: Pick<NotesThing, "state" | "word">;
}) {
	return (
		<span className="th-state">
			<ThingDot state={thing.state} />
			<span className="truncate">{thing.word}</span>
		</span>
	);
}

/** The name a thing has now, or else the one that was stored with it. */
export const nameNow = (
	value: DbThingValue,
	thing: NotesThing | undefined,
): string => thing?.name ?? value.name;

const aside = (state: NotesThingState | undefined) =>
	state === "gone"
		? "no longer there"
		: state === "hidden"
			? "not visible here"
			: null;

/** A thing in a cell: icon, name, state. */
export function ThingValue({ value }: { value: DbThingValue }) {
	const thing = useThing(value);
	const since = useStaleSince();
	const name = nameNow(value, thing);
	const note = aside(thing?.state);
	return (
		<span
			className={clsx("th-thing", thing?.state === "gone" && "is-gone")}
			data-copy={name}
			title={
				thing
					? `${name}: ${thing.word}${since === null ? "" : `. ${staleWords(since)}`}`
					: name
			}
		>
			<Icon
				name={isSelf(value) ? "monitor" : THING_INFO[value.kind].icon}
				size="xs"
			/>
			<span className="truncate th-name">{name}</span>
			{thing ? (
				<>
					<ThingDot state={thing.state} />
					{note ? (
						<small className="th-aside">{note}</small>
					) : (
						<span className="sr-only">{thing.word}</span>
					)}
				</>
			) : null}
		</span>
	);
}

/** The state of the thing a status column follows. */
export function ThingStatusValue({ value }: { value: DbThingValue }) {
	const thing = useThing(value);
	const since = useStaleSince();
	if (!thing) return <span className="dim">…</span>;
	return (
		<span
			className={clsx("th-thing", since !== null && "is-stale")}
			data-copy={thing.word}
			title={`${nameNow(value, thing)}: ${thing.word}${since === null ? "" : `. ${staleWords(since)}`}`}
		>
			<ThingState thing={thing} />
		</span>
	);
}

/** The small card of a thing: name, kind, state in words, and the way to it. */
export function ThingCard({
	value,
	autoFocus,
}: {
	value: DbThingValue;
	autoFocus?: boolean;
}) {
	const thing = useThing(value);
	const since = useStaleSince();
	const go = useGo();
	const href = thing?.href;
	return (
		// biome-ignore lint/a11y/useSemanticElements: a part of a popup, not a form
		<div aria-label={nameNow(value, thing)} className="th-card" role="group">
			<div className="th-card-h">
				<Icon
					name={isSelf(value) ? "monitor" : THING_INFO[value.kind].icon}
					size="sm"
				/>
				<b className="truncate">{nameNow(value, thing)}</b>
				<span className="dim t12">
					{isSelf(value) ? "This server" : THING_INFO[value.kind].label}
				</span>
			</div>
			<p className="th-card-s">
				{thing ? <ThingState thing={thing} /> : <span className="dim">…</span>}
			</p>
			{thing?.state === "gone" ? (
				<p className="dim t12">It was deleted. The name stays here.</p>
			) : thing?.state === "hidden" ? (
				<p className="dim t12">From this network neod shows the name only.</p>
			) : null}
			{since === null ? null : <p className="dim t12">{staleWords(since)}</p>}
			{href ? (
				<Button
					data-autofocus={autoFocus || undefined}
					icon="arrow-up-right"
					onClick={() => go(href)}
					size="sm"
					variant="primary"
				>
					Open
				</Button>
			) : null}
		</div>
	);
}
