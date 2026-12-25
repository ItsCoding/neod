import { type MemoryViewRow, removeSecrets } from "@neo/shared";
import { cleanRow, withoutOwnNotes } from "../clean.js";
import type { DrawCall, DrawRow, KnownFact } from "./types.js";

// What of a session goes into the calls that draw its facts. Every row goes through the server's second pass once more
// right before (what was stored may be older than the cleaning is now); files that were only read do not go at all. `who` is set from how a row arrived: nothing a row says about itself changes it.

export const DRAW_CHARS = 120_000;
export const DRAW_CALLS = 4;
const OUTPUT_MAX = 500;
const CHANGE_MAX = 1000;

interface Item {
	row: DrawRow;
	/** Without what a command printed. */
	short?: string;
	/** What goes first when a session is too long: 0 outputs, 1 changes, 2 answers, 3 messages. */
	rank: number;
}

const clean = (text: string) => removeSecrets(text).text;
/** At most `max` characters, never half of one. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const last = text.charCodeAt(max - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function itemOf(stored: MemoryViewRow, interactive: boolean): Item | null {
	const { number, ...values } = stored;
	const said = withoutOwnNotes(values);
	if (!said) return null;
	const row = cleanRow(said, values.at);
	const { kind } = row;
	switch (kind) {
		case "read":
			return null;
		case "command": {
			const line = clean(row.text);
			const output = row.output ? clip(clean(row.output), OUTPUT_MAX) : "";
			return {
				row: {
					number,
					who: "command",
					text: output ? `${line}\n--- printed\n${output}` : line,
				},
				short: line,
				rank: 1,
			};
		}
		case "change":
			return {
				row: {
					number,
					who: "change",
					text: `${clean(row.file ?? "")}\n${clip(clean(row.text), CHANGE_MAX)}`,
				},
				rank: 1,
			};
		default: {
			// a message that was cut may have lost the start of a pasted block: nobody's words then
			const typed =
				kind === "message" &&
				interactive &&
				!row.lane &&
				row.cut !== true &&
				row.typed === true;
			return {
				row: {
					number,
					who: row.lane ? "subagent" : typed ? "owner" : "agent",
					text: clean(row.text),
				},
				rank: kind === "message" && !row.lane ? 3 : 2,
			};
		}
	}
}

const cost = (row: DrawRow) => JSON.stringify(row).length + 1;

/** Fills calls in order; a row never goes over the budget of one. */
function pack(items: Item[], budget: number): DrawRow[][] {
	const calls: DrawRow[][] = [];
	let used = budget;
	for (const { row } of items) {
		const size = cost(row);
		if (used + size > budget) {
			calls.push([]);
			used = 0;
		}
		calls.at(-1)?.push(row);
		used += size;
	}
	return calls;
}

/** A row too large for a whole call is shortened; what is left is nobody's own words. */
function fit(item: Item, budget: number): Item {
	const row = { ...item.row };
	if (cost(row) <= budget) return item;
	if (row.who === "owner") row.who = "agent";
	while (row.text !== "" && cost(row) > budget)
		row.text = clip(row.text, row.text.length - (cost(row) - budget));
	return { ...item, row };
}

export function drawCalls(
	rows: MemoryViewRow[],
	known: KnownFact[],
	options: { interactive: boolean; chars?: number; calls?: number },
): DrawCall[] {
	const { interactive, chars = DRAW_CHARS, calls = DRAW_CALLS } = options;
	// the facts already known go into every call
	const budget = chars - JSON.stringify(known).length - 1;
	const items = rows
		.map((row) => itemOf(row, interactive))
		.filter((item) => item !== null)
		.map((item) => fit(item, budget));
	const kept = new Set(items);
	let total = items.reduce((sum, item) => sum + cost(item.row), 0);
	const fits = () =>
		total <= budget * calls && pack([...kept], budget).length <= calls;
	// from the middle: the start says what was wanted, the end what came of it
	const middle = (items.length - 1) / 2;
	const fromMiddle = items
		.map((item, at) => ({ item, at }))
		.sort((a, b) => Math.abs(a.at - middle) - Math.abs(b.at - middle))
		.map(({ item }) => item);
	const steps: { rank: number; shorten?: boolean }[] = [
		{ rank: 1, shorten: true },
		{ rank: 1 },
		{ rank: 2 },
		{ rank: 3 },
	];
	for (const { rank, shorten } of steps)
		for (const item of fromMiddle) {
			if (fits()) break;
			if (item.rank !== rank || !kept.has(item)) continue;
			total -= cost(item.row);
			if (shorten) {
				if (item.short !== undefined) item.row.text = item.short;
				total += cost(item.row);
			} else kept.delete(item);
		}
	return pack([...kept], budget).map((list) => ({ rows: list, known }));
}
