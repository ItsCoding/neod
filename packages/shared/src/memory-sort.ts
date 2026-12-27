import { z } from "zod";

// "Sort in what is there": the facts from before topics, given topics and compared by Claude, once, when the owner asks
// for it. It has its own cap and stops there.

export const MEMORY_SORT_MODELS = [
	"claude-sonnet-5-6",
	"claude-haiku-5-5",
] as const;
export const MemorySortModel = z.enum(MEMORY_SORT_MODELS);
export type MemorySortModel = z.infer<typeof MemorySortModel>;

export interface MemorySortPrice {
	model: MemorySortModel;
	estimateMicros: number;
	/** The most it may cost: the run stops before it. */
	capMicros: number;
}

export interface MemorySortEstimate {
	/** Facts that would be sent. */
	facts: number;
	/** Facts that stay on this server: their computer says No, or their project is blocked. */
	stays: number;
	prices: MemorySortPrice[];
}

export type MemorySortState =
	"running" | "stopping" | "stopped" | "done" | "failed" | "undoing";

export interface MemorySortRun {
	state: MemorySortState;
	model: string;
	/** Facts there were to sort, and how many of them are through. */
	total: number;
	through: number;
	/** Of those through: judged, left on this server, and sent without an answer that could be used. */
	sorted: number;
	stayed: number;
	unanswered: number;
	costMicros: number;
	capMicros: number;
	/** Why it is not through: `cap`, `no-key`, `refused` or `restored`. */
	reason: string | null;
	/** What it made so far. */
	made: {
		topics: number;
		joined: number;
		replaced: number;
		asked: number;
		faded: number;
	};
}

export interface MemorySortView {
	/** Whether there is a key to send with. */
	key: boolean;
	/** Current facts that nothing has sorted in yet. */
	unsorted: number;
	run: MemorySortRun | null;
}
