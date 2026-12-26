import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { neoCode } from "@/lib/errors";
import { type RouterOutputs, trpcClient } from "@/lib/trpc";
import { memoryKeys } from "./queries";
import { requestOf, useSearch } from "./search-store";

export type ChatHit = NonNullable<
	RouterOutputs["memory"]["search"]["chats"]
>[number];
export type PageHit = NonNullable<
	RouterOutputs["memory"]["search"]["pages"]
>[number];

const TYPING_MS = 250;
const LOADING_MS = 3_000;

/** The server has no search index yet. */
/** The index process does not answer: nothing is searched, by words or by meaning. */
export const isNotRunning = (error: unknown) =>
	neoCode(error) === "UNAVAILABLE" &&
	error instanceof Error &&
	error.message === "Search is not running";

export const isNotReady = (error: unknown) =>
	neoCode(error) === "UNAVAILABLE" &&
	error instanceof Error &&
	error.message === "Search is not ready yet";

/**
 * The answer to the search as it stands. A search is a POST (a mutation of the server), so that the typed text is never part
 * of an address.
 */
export function useSearchResults() {
	const state = useSearch();
	const [q, setQ] = useState(state.q);
	useEffect(() => {
		if (state.q === "") return setQ("");
		const timer = setTimeout(() => setQ(state.q), TYPING_MS);
		return () => clearTimeout(timer);
	}, [state.q]);
	const request = requestOf(state, q);
	const query = useInfiniteQuery({
		queryKey: memoryKeys.search(request ?? { q: "-" }),
		queryFn: ({ pageParam }) =>
			trpcClient.memory.search.mutate({
				...(request as NonNullable<typeof request>),
				...(pageParam ? { cursor: pageParam } : {}),
			}),
		enabled: request !== null,
		initialPageParam: "",
		getNextPageParam: (last) => last.cursor,
		// asked again while the model is loading, so that the answer by meaning comes by itself
		refetchInterval: (query) =>
			query.state.data?.pages.some((p) => p.meaning === "loading")
				? LOADING_MS
				: false,
		retry: false,
		staleTime: 60_000,
		gcTime: 5 * 60_000,
	});
	// facts and Assistant chats come with the first page, and not when a kind of message is asked for
	const first = query.data?.pages[0];
	return {
		...query,
		/** The text the answer is for. */
		asked: q.trim(),
		conversations: query.data?.pages.flatMap((p) => p.conversations) ?? [],
		facts: first?.facts,
		chats: first?.chats,
		/** Pages neod wrote, the best paragraph of each: with the first page, as the facts are. */
		pages: first?.pages,
		/** All hits there are, of which the page may hold only the best. */
		total: first?.total,
		factsTotal: first?.factsTotal,
		/** Running notes and summaries, with the first page as the facts are. */
		notes: first?.notes,
		summaries: first?.summaries,
		notesTotal: first?.notesTotal,
		chatsTotal: first?.chatsTotal,
		rebuilding: query.data?.pages.some((p) => p.rebuilding) ?? false,
		meaning: query.data?.pages[0]?.meaning,
	};
}
