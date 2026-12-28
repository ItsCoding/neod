import type { MemoryFactKind } from "@neo/shared";

// What goes into a call that draws facts and what comes out of it.

export interface DrawRow {
	/** The row's number in its session. */
	number: number;
	/** `owner`: a message a person typed. Decided from how the row arrived, never from its text. */
	who: "owner" | "agent" | "subagent" | "command" | "change";
	text: string;
}

/** A current fact the model may name as replaced, by its number `n` in the call. */
export interface KnownFact {
	n: number;
	kind: MemoryFactKind;
	text: string;
}

export interface DrawCall {
	rows: DrawRow[];
	known: KnownFact[];
	/** Names of topics this call may be told: a fact is put on one where it fits. */
	topics?: string[];
	/** The rows are notes and summaries imported from claude-mem, not those of a session. */
	imported?: true;
	/** Present when neod writes the running notes too: the summary of the session so far. */
	notes?: {
		summary: {
			asked: string;
			done: string;
			learned: string;
			next: string;
		} | null;
	};
}

/** One fact as the model answered it: nothing in it is trusted yet. */
export interface DrawnFact {
	kind: MemoryFactKind;
	text: string;
	quote: string | null;
	row: number | null;
	replaces: number | null;
	topics?: string[];
	/** False: it only matters for a few days. */
	lasting?: boolean;
	/** The number of a known fact that says the same. */
	same?: number | null;
}
