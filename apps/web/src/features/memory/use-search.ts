import type { Passage } from "@neo/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import type { FactRow } from "./facts-api";
import { memoryKeys } from "./queries";
import { requestOf, useSearch } from "./search-store";

export type ChatHit = {
	chat: string;
	title: string;
	at: number;
	best: Passage;
	more: Passage[];
};

/** What the reply holds besides conversations, once neod searches facts and Assistant chats. */
export type SearchExtrasReply = { facts?: FactRow[]; chats?: ChatHit[] };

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
	const first = query.data?.pages[0] as SearchExtrasReply | undefined;
	return {
		...query,
		/** The text the answer is for. */
		asked: q.trim(),
		conversations: query.data?.pages.flatMap((p) => p.conversations) ?? [],
		/** Absent while neod does not search facts and chats. */
		facts: first?.facts,
		chats: first?.chats,
		rebuilding: query.data?.pages.some((p) => p.rebuilding) ?? false,
		meaning: query.data?.pages[0]?.meaning,
	};
}
