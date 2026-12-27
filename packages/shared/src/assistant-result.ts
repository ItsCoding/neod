// The readable form of an Assistant tool's result. The server builds it from the text the model reads (already scrubbed and
// cut), it is stored with the call and drawn by the page. The model never gets it: it gets the text alone.
import { z } from "zod";
import type { JobView } from "./jobs.js";

/** The kinds of card a tool's result can have; `none` keeps the plain row. */
export const RESULT_KINDS = [
	"command",
	"log",
	"read",
	"change",
	"web",
	"find",
	"list",
	"job",
	"pairs",
	"none",
] as const;
export type ResultKind = (typeof RESULT_KINDS)[number];

/** The most one view holds: characters of one string, lines, rows, columns, nested pairs, and characters in all. */
export const RESULT_CAPS = {
	string: 2_000,
	lines: 400,
	rows: 200,
	columns: 8,
	depth: 3,
	total: 40_000,
} as const;

const Text = z.string().max(RESULT_CAPS.string);
const Lines = z.array(Text).max(RESULT_CAPS.lines);
const Count = z.number().int().min(0);

const common = {
	/** Sentences of the result that are not part of its table or lines. */
	notes: z.array(Text).max(20).optional(),
	/** What the view leaves out: whole lines (or rows), and characters of long lines. */
	cut: z
		.object({ lines: Count.optional(), chars: Count.optional() })
		.optional(),
	/** How long the call ran. */
	ms: Count.optional(),
};

/**
 * What a card of a change or a job says to a person under its lines: neod's own short sentences, what is to be looked
 * at, and the stack it is about, for a link. The sentences the tool wrote for the model are not among them.
 */
const spoken = {
	said: z.array(Text).max(4).optional(),
	warnings: z.array(Text).max(20).optional(),
	stack: Text.optional(),
};

export type JobViewState = Extract<ToolResultView, { kind: "job" }>["state"];

/** What a background job does now, as a view names it. */
export function jobViewState(
	job: Pick<JobView, "state" | "result">,
): JobViewState {
	if (job.state === "succeeded" && job.result?.result === "needs-approval")
		return "approval";
	const states = {
		queued: "waiting",
		running: "running",
		succeeded: "done",
		failed: "failed",
		interrupted: "failed",
		cancelled: "stopped",
	} as const;
	return states[job.state];
}

export interface ResultPair {
	name?: string;
	value?: string;
	pairs?: ResultPair[];
}
const Pair: z.ZodType<ResultPair> = z.lazy(() =>
	z.object({
		name: Text.optional(),
		value: Text.optional(),
		pairs: z.array(Pair).max(RESULT_CAPS.rows).optional(),
	}),
);

export const ToolResultView = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("command"),
		command: Text.optional(),
		/** The machine or container the command ran in; absent: the server itself. */
		on: Text.optional(),
		exit: z.number().int().nullable().optional(),
		end: z.enum(["exit", "timeout", "stopped", "flooded", "running"]),
		out: Lines,
		err: Lines,
		...common,
	}),
	z.object({ kind: z.literal("log"), lines: Lines, ...common }),
	z.object({
		kind: z.literal("read"),
		path: Text.optional(),
		lines: z
			.array(z.object({ no: Count.optional(), text: Text }))
			.max(RESULT_CAPS.lines),
		...common,
	}),
	z.object({
		kind: z.literal("change"),
		path: Text.optional(),
		added: Count,
		removed: Count,
		/** Ids of what the lines are a copy of (Memory's facts), never drawn: a deletion finds the call by them. */
		refs: z.array(Text).optional(),
		lines: z
			.array(
				z.object({
					type: z.enum(["ctx", "add", "del"]),
					no: Count,
					text: Text,
				}),
			)
			.max(RESULT_CAPS.lines),
		...spoken,
		...common,
	}),
	z.object({
		kind: z.literal("web"),
		hits: z.array(z.object({ title: Text, site: Text })).max(RESULT_CAPS.rows),
		...common,
	}),
	z.object({
		kind: z.literal("find"),
		hits: z
			.array(
				z.object({
					file: Text.optional(),
					line: Count.optional(),
					text: Text,
					/** A line around a hit, not a hit itself. */
					around: z.boolean().optional(),
					/** The note a hit of `notes_search` is, for the page to open it. */
					id: z.string().optional(),
				}),
			)
			.max(RESULT_CAPS.rows),
		...common,
	}),
	z.object({
		kind: z.literal("list"),
		columns: z.array(z.string().max(40)).max(RESULT_CAPS.columns),
		rows: z.array(z.array(Text).max(RESULT_CAPS.columns)).max(RESULT_CAPS.rows),
		...common,
	}),
	z.object({
		kind: z.literal("job"),
		state: z.enum([
			"running",
			/** Not started yet. */
			"waiting",
			/** It ended well without doing its work: the owner has to approve something first. */
			"approval",
			"done",
			"failed",
			"stopped",
		]),
		id: Text.optional(),
		pct: z.number().min(0).max(100).optional(),
		steps: z
			.array(
				z.object({
					label: Text,
					state: z.enum(["pending", "running", "done", "failed", "skipped"]),
				}),
			)
			.max(RESULT_CAPS.rows),
		/** Where what the job made is reached. */
		address: Text.optional(),
		...spoken,
		...common,
	}),
	z.object({
		kind: z.literal("pairs"),
		pairs: z.array(Pair).max(RESULT_CAPS.rows),
		...common,
	}),
]);
export type ToolResultView = z.infer<typeof ToolResultView>;

/** What an item costs beside its strings, about what holds them in the stored view. */
const ITEM_COST = 16;

/** Counts what is left out while a view is brought within the caps. */
class Budget {
	lines = 0;
	chars = 0;
	private used = 0;

	constructor(private readonly clean: (value: string) => string) {}

	text(raw: string): string {
		const value = this.clean(raw);
		const kept = value.slice(0, RESULT_CAPS.string);
		this.chars += value.length - kept.length;
		this.used += kept.length;
		return kept;
	}

	/**
	 * The items that fit: at most `max`, and no more than the budget of characters holds. `newest` keeps the end of the list
	 * (the end of a log says what went wrong).
	 */
	take<T, R>(
		items: readonly T[],
		max: number,
		each: (item: T) => R,
		newest = false,
	): R[] {
		const order = newest ? [...items].reverse() : items;
		const out: R[] = [];
		for (const item of order) {
			if (out.length >= max || this.used >= RESULT_CAPS.total) break;
			this.used += ITEM_COST;
			out.push(each(item));
		}
		this.lines += items.length - out.length;
		return newest ? out.reverse() : out;
	}

	pairs(items: readonly ResultPair[], depth: number): ResultPair[] {
		return this.take(items, RESULT_CAPS.rows, (pair) => {
			const out: ResultPair = {};
			if (pair.name !== undefined) out.name = this.text(pair.name);
			if (pair.value !== undefined) out.value = this.text(pair.value);
			if (pair.pairs) {
				if (depth < RESULT_CAPS.depth)
					out.pairs = this.pairs(pair.pairs, depth + 1);
				else this.lines += pair.pairs.length;
			}
			return out;
		});
	}
}

/** A change too long to keep whole: half for the lines that went and half for those that came, where both have as many. */
function shared<T extends { type: "ctx" | "add" | "del" }>(lines: T[]): T[] {
	const max = RESULT_CAPS.lines;
	if (lines.length <= max) return lines;
	const count = (type: T["type"]) =>
		lines.filter((line) => line.type === type).length;
	const del = Math.min(count("del"), Math.max(max / 2, max - count("add")));
	const add = Math.min(count("add"), max - del);
	const left = { del, add, ctx: max - del - add };
	return lines.filter((line) => left[line.type]-- > 0);
}

/**
 * The view within the caps, with `cut` saying what is left out. `clean` is what every string that is kept goes through
 * before it is cut: a string that is cut first may have lost the shape it was to be known by.
 */
export function capResultView(
	view: ToolResultView,
	clean: (value: string) => string = (value) => value,
): ToolResultView {
	const budget = new Budget(clean);
	const text = (value: string) => budget.text(value);
	const optional = (value: string | undefined) =>
		value === undefined ? undefined : budget.text(value);
	const notes = view.notes?.slice(0, 20).map(text);
	budget.lines += Math.max(0, (view.notes?.length ?? 0) - 20);
	let out: ToolResultView;
	switch (view.kind) {
		case "command": {
			const command = optional(view.command);
			const on = optional(view.on);
			// what went wrong is said on stderr: it is taken first, so output cannot push it out
			const err = budget.take(view.err, RESULT_CAPS.lines, text, true);
			const stdout = budget.take(view.out, RESULT_CAPS.lines, text, true);
			out = {
				...view,
				...(command !== undefined && { command }),
				...(on !== undefined && { on }),
				out: stdout,
				err,
			};
			break;
		}
		case "log":
			out = {
				...view,
				lines: budget.take(view.lines, RESULT_CAPS.lines, text, true),
			};
			break;
		case "read":
		case "change": {
			const path = optional(view.path);
			const all = view.kind === "change" ? shared(view.lines) : view.lines;
			budget.lines += view.lines.length - all.length;
			const lines = budget.take(
				all as { text: string }[],
				RESULT_CAPS.lines,
				(line) => ({ ...line, text: text(line.text) }),
			);
			out = {
				...view,
				...(path !== undefined && { path }),
				lines,
			} as ToolResultView;
			break;
		}
		case "web":
			out = {
				...view,
				hits: budget.take(view.hits, RESULT_CAPS.rows, (hit) => ({
					title: text(hit.title),
					site: text(hit.site),
				})),
			};
			break;
		case "find":
			out = {
				...view,
				hits: budget.take(view.hits, RESULT_CAPS.rows, (hit) => ({
					...hit,
					...(hit.file !== undefined && { file: text(hit.file) }),
					text: text(hit.text),
				})),
			};
			break;
		case "list":
			out = {
				...view,
				columns: view.columns.map(clean),
				rows: budget.take(view.rows, RESULT_CAPS.rows, (row) =>
					row.slice(0, RESULT_CAPS.columns).map(text),
				),
			};
			break;
		case "job": {
			const id = optional(view.id);
			out = {
				...view,
				...(id !== undefined && { id }),
				steps: budget.take(view.steps, RESULT_CAPS.rows, (step) => ({
					...step,
					label: text(step.label),
				})),
			};
			break;
		}
		case "pairs":
			out = { ...view, pairs: budget.pairs(view.pairs, 1) };
			break;
	}
	if (notes) out.notes = notes;
	if (out.kind === "change" || out.kind === "job") {
		if (out.said) out.said = out.said.slice(0, 4).map(text);
		if (out.warnings) {
			budget.lines += Math.max(0, out.warnings.length - 20);
			out.warnings = out.warnings.slice(0, 20).map(text);
		}
		if (out.stack !== undefined) out.stack = text(out.stack);
		if (out.kind === "job" && out.address !== undefined)
			out.address = text(out.address);
	}
	const lines = budget.lines + (view.cut?.lines ?? 0);
	const chars = budget.chars + (view.cut?.chars ?? 0);
	if (lines > 0 || chars > 0 || view.cut)
		out.cut = {
			...(lines > 0 && { lines }),
			...(chars > 0 && { chars }),
		};
	return out;
}
