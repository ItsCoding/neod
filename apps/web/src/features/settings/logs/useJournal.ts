import {
	type BoxId,
	JOURNAL_LINES_DEFAULT,
	type JournalEntry,
	type JournalPage,
	type JournalReadArgs,
	type JournalSourceId,
} from "@neo/shared";
import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { errorText } from "@/lib/errors";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";
import { useInFront } from "@/lib/visible-interval";

// The log of a computer on the page: the newest lines first, older ones added below, newer ones above. All of it is one entry of the
// query cache by computer and filter, so two windows that show the same log share its lines, and one reading serves both.

/** The page keeps no more: older lines go first. */
export const LINES_MAX = 2000;
/** A box is asked over a new ssh connection each time. */
export const LIVE_MS = 2000;
export const LIVE_BOX_MS = 5000;
export const LIVE_FOR_MS = 15 * 60_000;
/** A search goes on by itself for so long; then the owner is asked. */
export const LOOK_FOR_MS = 3 * 60_000;

export type JournalTime = "15m" | "1h" | "24h" | "7d" | "boot" | "previous";
export interface JournalFilter {
	source: JournalSourceId;
	priority: JournalReadArgs["priority"];
	/** A stretch up to now, a start of the host, or from one moment to another (epoch seconds). */
	time: JournalTime | { from: number; to: number };
	search: string;
}

const SECONDS = {
	"15m": 900,
	"1h": 3600,
	"24h": 86_400,
	"7d": 7 * 86_400,
} as const;

/** What the server is asked. "The last hour" is counted from the first reading, for all the pages after it. */
export function argsOf(filter: JournalFilter, now: number): JournalReadArgs {
	const { source, priority, time, search } = filter;
	const base: JournalReadArgs = {
		source,
		priority,
		limit: JOURNAL_LINES_DEFAULT,
		...(search && { grep: search }),
	};
	if (typeof time === "object")
		return { ...base, since: time.from, until: time.to };
	if (time === "boot") return { ...base, boot: 0 };
	if (time === "previous") return { ...base, boot: -1 };
	// a search may reach back 7 days, by the clock of each of its readings: going on with it half an hour later is still allowed
	const back = SECONDS[time] - (search && time === "7d" ? 1800 : 0);
	return { ...base, since: Math.floor(now / 1000) - back };
}

/** Whether lines still come for this filter: not for a time that is over. */
export const goesOn = (filter: JournalFilter): boolean =>
	typeof filter.time === "string" && filter.time !== "previous";

export interface JournalView {
	args: JournalReadArgs;
	/** One for each reading, the newest first, with where the next older one begins. Never a row's own cursor. */
	chunks: { entries: JournalEntry[]; older: string | null }[];
	/** There are older ones, or the reading ended early. */
	more: boolean;
	stopped: JournalPage["stopped"];
	/** How far back was looked, also where nothing was found. */
	lookedTo: number | null;
	newer: string | null;
	/** Lines about neod's own connection, left out. */
	own: number;
	/** Older lines were taken from the page. */
	dropped: boolean;
}

export const journalKey = (box: BoxId, filter: JournalFilter) =>
	["ops", "journal", box, filter] as const;

// a reading may take seconds: it goes alone, or every call sent with it would wait for it
const read = (
	box: BoxId,
	args: JournalReadArgs,
	/** Ends the reading on the server too. */
	signal: AbortSignal,
): Promise<JournalPage> =>
	trpcClient.ops.journal.read.query(
		{ box, read: args },
		{ context: { skipBatch: true }, signal },
	);

const linesIn = (chunks: JournalView["chunks"]): number =>
	chunks.reduce((sum, chunk) => sum + chunk.entries.length, 0);

export function firstView(
	args: JournalReadArgs,
	page: JournalPage,
): JournalView {
	return {
		args,
		chunks: [{ entries: page.entries, older: page.older }],
		more: page.more,
		stopped: page.stopped,
		lookedTo: page.lookedTo,
		newer: page.newer,
		own: page.own,
		dropped: false,
	};
}

export function withOlder(view: JournalView, page: JournalPage): JournalView {
	return {
		...view,
		chunks: [...view.chunks, { entries: page.entries, older: page.older }],
		more: page.more,
		stopped: page.stopped,
		lookedTo: page.lookedTo ?? view.lookedTo,
		own: view.own + page.own,
	};
}

/** The newer lines above, and as many of the oldest readings away as are too many. The line it goes on from stays right. */
export function withNewer(view: JournalView, page: JournalPage): JournalView {
	const next = {
		...view,
		newer: page.newer ?? view.newer,
		own: view.own + page.own,
	};
	if (page.entries.length === 0) return next;
	const chunks = [{ entries: page.entries, older: page.older }, ...view.chunks];
	let dropped = view.dropped;
	while (chunks.length > 1 && linesIn(chunks) > LINES_MAX) {
		chunks.pop();
		dropped = true;
	}
	return {
		...next,
		chunks,
		dropped,
		...(dropped && { more: true, stopped: null }),
	};
}

interface Look {
	answer: Promise<boolean>;
	askers: number;
	stop: AbortController;
}
/**
 * One look for newer lines at a time for a log, whoever asks. Answers whether there are still more. It ends when the last one who
 * asked has gone.
 */
const looking = new Map<string, Look>();
function readNewer(
	queryClient: QueryClient,
	box: BoxId,
	filter: JournalFilter,
	signal: AbortSignal,
): Promise<boolean> {
	const key = journalKey(box, filter);
	const name = JSON.stringify(key);
	const look = async (stop: AbortSignal) => {
		const view = queryClient.getQueryData<JournalView>(key);
		// the first reading is still under way
		if (!view) return false;
		if (view.newer === null) {
			// nothing was there to go on from
			const page = await read(box, view.args, stop);
			queryClient.setQueryData(key, firstView(view.args, page));
			return false;
		}
		const page = await read(
			box,
			{ ...view.args, afterCursor: view.newer },
			stop,
		);
		queryClient.setQueryData<JournalView>(key, (now) =>
			// read anew meanwhile: these lines may be in it
			now?.newer === view.newer ? withNewer(now, page) : now,
		);
		return page.more;
	};
	let one = looking.get(name);
	const forget = (gone: Look) => {
		if (looking.get(name) === gone) looking.delete(name);
	};
	if (!one) {
		const stop = new AbortController();
		const mine: Look = { answer: look(stop.signal), askers: 0, stop };
		mine.answer = mine.answer.finally(() => forget(mine));
		looking.set(name, mine);
		one = mine;
	}
	const mine = one;
	mine.askers += 1;
	const leave = () => {
		mine.askers -= 1;
		if (mine.askers > 0) return;
		forget(mine);
		mine.stop.abort();
	};
	signal.addEventListener("abort", leave, { once: true });
	return mine.answer.finally(() => signal.removeEventListener("abort", leave));
}

/** The next older lines, below the others. Answers how many there were, or null when it cannot go further back. */
async function readOlder(
	queryClient: QueryClient,
	box: BoxId,
	filter: JournalFilter,
	signal: AbortSignal,
): Promise<number | null> {
	const key = journalKey(box, filter);
	const view = queryClient.getQueryData<JournalView>(key);
	const from = view?.chunks.at(-1)?.older;
	if (!view || !from) return null;
	const page = await read(box, { ...view.args, beforeCursor: from }, signal);
	queryClient.setQueryData<JournalView>(key, (now) =>
		now?.chunks.at(-1)?.older === from ? withOlder(now, page) : now,
	);
	return page.more && page.older !== null && page.older !== from
		? page.entries.length
		: null;
}

/** How a search that goes on by itself is doing: at work, or ended (`why`: a reading failed). */
type Search = { state: "off" | "over"; why?: string };
const SEARCH: Search = { state: "off" };

/** `off` until the first answer; `over` when it ran for as long as it may without somebody asking for it again. */
type Live = { state: "off" | "on" | "over" } | { state: "error"; why: string };
const OFF: Live = { state: "off" };

export function useJournal(box: BoxId, filter: JournalFilter, live: boolean) {
	const queryClient = useQueryClient();
	const front = useInFront();
	const key = journalKey(box, filter);
	const query = useQuery({
		queryKey: key,
		queryFn: async ({ signal }): Promise<JournalView> => {
			const args = argsOf(filter, Date.now());
			return firstView(args, await read(box, args, signal));
		},
		// read when it is asked for, never by itself: each reading works on the whole log
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 60_000,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		retry: false,
	});

	const following = useSharedSubscription<Live>(
		live && front && query.data ? `ops.journal ${JSON.stringify(key)}` : null,
		(set) => {
			const began = Date.now();
			let timer: ReturnType<typeof setTimeout>;
			let stopped = false;
			const stop = new AbortController();
			const look = async () => {
				if (Date.now() - began >= LIVE_FOR_MS) return set({ state: "over" });
				let more = false;
				try {
					more = await readNewer(queryClient, box, filter, stop.signal);
					if (!stopped) set({ state: "on" });
				} catch (error) {
					if (!stopped) set({ state: "error", why: errorText(error) });
				}
				if (stopped) return;
				const pause = box === "local" ? LIVE_MS : LIVE_BOX_MS;
				timer = setTimeout(() => void look(), more ? 250 : pause);
			};
			void look();
			return () => {
				stopped = true;
				stop.abort();
				clearTimeout(timer);
			};
		},
		OFF,
	);

	const asked = useRef(new AbortController());
	const older = useMutation({
		mutationFn: () => readOlder(queryClient, box, filter, asked.current.signal),
	});
	const newer = useMutation({
		mutationFn: () => readNewer(queryClient, box, filter, asked.current.signal),
	});
	// going on belongs to this filter: with another one, or without the page, it ends
	const { reset: resetOlder } = older;
	const { reset: resetNewer } = newer;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the key is a reason to end, not a value read
	useEffect(() => {
		const stop = new AbortController();
		asked.current = stop;
		return () => {
			stop.abort();
			resetOlder();
			resetNewer();
		};
	}, [JSON.stringify(key), resetOlder, resetNewer]);

	const view = query.data;
	// A search is read in steps, each of a few seconds at most. It goes on by itself, one step after the other, until a page of hits is
	// full, the time that was asked for ends, somebody stops it, or it has taken long enough. Nobody has to press a button forty times.
	const name = JSON.stringify(key);
	const [told, setTold] = useState<{
		log: string;
		go: boolean;
		why?: string;
	}>();
	const mine = told?.log === name ? told : undefined;
	const lines = view ? linesIn(view.chunks) : 0;
	const canGoOn =
		filter.search !== "" &&
		view !== undefined &&
		view.more &&
		Boolean(view.chunks.at(-1)?.older) &&
		lines < LINES_MAX;
	const searching =
		canGoOn &&
		front &&
		(mine?.go ?? (view.stopped !== null && lines < JOURNAL_LINES_DEFAULT));
	// shared, so that two windows with the same search do not read the same step twice
	const search = useSharedSubscription<Search>(
		searching ? `ops.journal.search ${name}` : null,
		(set) => {
			const stop = new AbortController();
			const began = Date.now();
			let room = JOURNAL_LINES_DEFAULT - (lines % JOURNAL_LINES_DEFAULT);
			const look = async () => {
				try {
					while (room > 0 && Date.now() - began < LOOK_FOR_MS) {
						const found = await readOlder(
							queryClient,
							box,
							filter,
							stop.signal,
						);
						if (stop.signal.aborted) return;
						if (found === null) break;
						room -= found;
					}
					set({ state: "over" });
				} catch (error) {
					if (!stop.signal.aborted)
						set({ state: "over", why: errorText(error) });
				}
			};
			void look();
			return () => stop.abort();
		},
		SEARCH,
	);
	useEffect(() => {
		if (search.state === "over")
			setTold({ log: name, go: false, why: search.why });
	}, [search, name]);
	// out of sight it ends, and does not begin again without being asked
	const wasSearching = useRef(false);
	useEffect(() => {
		if (!front && wasSearching.current) setTold({ log: name, go: false });
		wasSearching.current = searching;
	}, [front, searching, name]);

	return {
		view,
		/** A search that goes on by itself. `why`: what ended it, when that was an error. */
		search: {
			on: searching,
			why: mine?.why,
			go: () => setTold({ log: name, go: true }),
			stop: () => setTold({ log: name, go: false }),
		},
		entries: view ? view.chunks.flatMap((chunk) => chunk.entries) : [],
		query,
		older,
		newer,
		following,
	};
}
