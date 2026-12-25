import type { MemoryComputer, MemoryProjectSummary } from "@neo/shared";

// TODO(merge): the computer's view will carry what is held back until the owner confirms (a No or "Only facts" said over
// an older connection, a Yes now), with the day of the older answer. Until then this is the one place that reads it, from a
// field of our own naming; connect it here.

export interface HeldBack {
	project: MemoryProjectSummary["id"];
	/** What the older connection said. */
	answer: "no" | "facts";
	/** When it said so. */
	at: number;
}

export const heldBackOf = (computer: MemoryComputer): readonly HeldBack[] =>
	(computer as MemoryComputer & { heldBack?: HeldBack[] }).heldBack ?? [];
