import {
	MEMORY_FACT_DRAWN_MAX,
	MEMORY_FACT_QUOTE_MAX,
	MEMORY_FACT_TOPICS,
	MemoryFactKind,
	memoryLine,
	removeSecrets,
	saidSentence,
	standsIn,
	topicKey,
	topicName,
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
	/** The model's wording of a `said` fact, whose `text` is the typed sentence. */
	title?: string;
	row: number;
	/** The number of a known fact of the call. */
	replaces: number | null;
	/** The number of a known fact that says the same. */
	same?: number;
	topics?: string[];
	lasting?: boolean;
}

/** Names a topic may have, each once. */
function topicsOf(value: unknown): string[] {
	const names = new Map<string, string>();
	for (const item of Array.isArray(value) ? value : []) {
		const name = topicName(item);
		if (name !== null) names.set(topicKey(name), name);
	}
	return [...names.values()].slice(0, MEMORY_FACT_TOPICS);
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
	const typed = cut
		? null
		: saidSentence({
				fact: text,
				quote,
				source: row.text,
				byOwner: row.who === "owner",
			});
	const known = call.known.some((k) => k.n === item.replaces)
		? item.replaces
		: null;
	const same = call.known.find((k) => k.n === item.same && k.n !== known)?.n;
	const topics = topicsOf(item.topics);
	const of = {
		kind: kind.data,
		row: row.number,
		replaces: known,
		...(same !== undefined && { same }),
		...(topics.length > 0 && { topics }),
		...(typeof item.lasting === "boolean" && { lasting: item.lasting }),
	};
	// the owner's: what they typed, never the model's wording, which is only its title
	if (typed !== null && !hasSecret(typed.told))
		return {
			...of,
			text: typed.told,
			quote: typed.sentence,
			title: text,
			level: "said",
		};
	return { ...of, text, quote, level: "guess" };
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
