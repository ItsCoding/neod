import type { ToolResultView } from "@neo/shared";
import type { ViewFacts } from "./index.js";
import { quoted, spoken } from "./spoken.js";

/** A call that ran a job: its state and steps as the tool knows them, and what the tool says of it to a person. */
export function jobView(
	text: string,
	facts: ViewFacts,
): ToolResultView | undefined {
	if (!facts.job) return undefined;
	const { state, id, pct, steps } = facts.job;
	const address = quoted(text, facts.job.address);
	return {
		kind: "job",
		state,
		...(id !== undefined && { id }),
		...(pct !== undefined && { pct }),
		steps: steps ?? [],
		...(address !== undefined && { address }),
		...spoken(text, facts.job),
	};
}
