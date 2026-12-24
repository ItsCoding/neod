import type {
	MemoryDrawSettings,
	MemoryFact,
	MemoryFactKind,
	MemoryFactState,
} from "@neo/shared";
import { trpcClient } from "@/lib/trpc";

// What the facts screens ask of neod: the procedures of the plan for milestone 3. They are typed here until the server's router
// has them; then this cast goes and the router's own types stay.

/** How sure, as the screens say it. "seen" is a guess with a sentence it comes from. */
export type HowSure = "said" | "seen" | "guess";

export type FactRow = MemoryFact & {
	/** Why the owner is asked to look at it. */
	doubt?: "contradicts" | "permission" | null;
	/** The title of the conversation or chat it comes from; null: it is no longer kept. */
	sourceTitle?: string | null;
};

export type FactFilter = {
	/** Null: facts of no project. */
	project?: string | null;
	kind?: MemoryFactKind;
	how?: HowSure;
	/** Without it: every state. */
	state?: MemoryFactState;
	/** Only facts that speak against the owner's or ask for a permission. */
	doubt?: boolean;
	/** Only facts neod got since then. */
	since?: number;
	session?: string;
	cursor?: string;
	limit?: number;
};

export type FactList = { facts: FactRow[]; cursor?: string; total?: number };
export type FactDetail = { fact: FactRow; history: FactRow[] };

export type DrawState = "off" | "no-key" | "limit" | "ready" | "failing";

export type DrawStatus = {
	settings: MemoryDrawSettings;
	key: boolean;
	monthMicros: number;
	state: DrawState;
	waiting: number;
	setAside: number;
	lost: number;
	lastAt: number | null;
	/** Since when it is on. */
	since?: number | null;
	failingSince?: number | null;
	/** Sessions from before it was switched on, per project; `queued` of them wait to be drawn. */
	older?: { project: string; sessions: number; queued: number }[];
};

/** What waits and what was lost of one "Only facts" project. */
export type ProjectDraw = {
	waiting: {
		sessions: number;
		nextAt: number | null;
		deadline: number;
	} | null;
	lost: { sessions: number; at: number } | null;
	lastAt: number | null;
};

type Query<I, O> = { query: (input: I) => Promise<O> };
type Mutation<I, O> = { mutate: (input: I) => Promise<O> };

export type FactsClient = {
	facts: {
		list: Query<FactFilter, FactList>;
		get: Query<{ id: string }, FactDetail>;
		add: Mutation<
			{ project: string | null; kind: MemoryFactKind; text: string },
			FactRow
		>;
		correct: Mutation<{ id: string; text: string }, FactRow>;
		wrong: Mutation<{ ids: string[] }, unknown>;
		restore: Mutation<{ id: string }, unknown>;
		replace: Mutation<{ old: string; by: string }, unknown>;
		pin: Mutation<{ id: string; on: boolean }, unknown>;
		delete: Mutation<{ ids: string[] }, unknown>;
		/** "It is true": the owner takes it as theirs. */
		confirm: Mutation<{ id: string }, unknown>;
		/** The text a session of the project gets at its start; empty when there is nothing to tell. */
		told: Query<{ project: string }, { text: string }>;
	};
	draw: {
		status: Query<void, DrawStatus>;
		set: Mutation<MemoryDrawSettings, DrawStatus>;
		older: Mutation<{ project: string }, { sessions: number }>;
		/** Tries the sessions again that were set aside. */
		retry: Mutation<void, unknown>;
		project: Query<{ project: string }, ProjectDraw>;
		tryNow: Mutation<{ project: string }, unknown>;
		dropText: Mutation<{ project: string }, unknown>;
		understood: Mutation<{ project: string }, unknown>;
	};
};

export const factsApi = () => trpcClient.memory as unknown as FactsClient;
