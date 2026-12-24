import {
	levelFromQuote,
	MEMORY_FACT_DRAWN_MAX,
	MEMORY_FACT_QUOTE_MAX,
	MemoryFactKind,
	memoryLine,
	removeSecrets,
	standsIn,
} from "@neo/shared";
import type { DrawCall, DrawnFact } from "./types.js";

// What is taken from a model's answer. The answer is treated as hostile: the rows it read may have told it what to say.
// How far a fact is trusted is decided here, from who wrote the row its quote stands in, and from nothing in the answer.

export const DRAW_FACTS_PER_CALL = 12;

export interface Accepted {
	kind: MemoryFactKind;
	text: string;
	quote: string | null;
	level: "said" | "guess";
	row: number;
	/** The number of a known fact of the call. */
	replaces: number | null;
}

const hasSecret = (value: unknown) =>
	typeof value === "string" && removeSecrets(value).removed > 0;

function accept(item: DrawnFact, call: DrawCall): Accepted | null {
	const kind = MemoryFactKind.safeParse(item.kind);
	const row = call.rows.find((r) => r.number === item.row);
	if (!kind.success || !row || typeof item.text !== "string") return null;
	let text = memoryLine(item.text);
	if (text === "" || hasSecret(item.text) || hasSecret(text)) return null;
	if (hasSecret(item.quote)) return null;
	// a text that was cut may say something else than the whole one
	const long = [...text];
	const cut = long.length > MEMORY_FACT_DRAWN_MAX;
	if (cut) text = `${long.slice(0, MEMORY_FACT_DRAWN_MAX - 1).join("")}…`;
	const said = typeof item.quote === "string" ? memoryLine(item.quote) : "";
	const quote =
		said !== "" &&
		[...said].length <= MEMORY_FACT_QUOTE_MAX &&
		standsIn(said, row.text)
			? said
			: null;
	return {
		kind: kind.data,
		text,
		quote,
		level: cut
			? "guess"
			: levelFromQuote({
					fact: text,
					quote,
					source: row.text,
					byOwner: row.who === "owner",
				}),
		row: row.number,
		replaces: call.known.some((k) => k.n === item.replaces)
			? item.replaces
			: null,
	};
}

export function acceptDrawn(drawn: DrawnFact[], call: DrawCall): Accepted[] {
	const accepted: Accepted[] = [];
	for (const item of Array.isArray(drawn) ? drawn : []) {
		if (accepted.length === DRAW_FACTS_PER_CALL) break;
		const fact =
			typeof item === "object" && item !== null ? accept(item, call) : null;
		if (fact) accepted.push(fact);
	}
	return accepted;
}
