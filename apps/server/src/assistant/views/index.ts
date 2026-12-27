// The readable view of a tool's result (`ToolResultView`), built here and nowhere else.
//
// The rule of secrets: a view is a second way out for a result, so it is made of nothing but the result's text, which the tool
// has scrubbed and cut, and of the `facts` a few tools hand in. Facts are as the tool had them: the two texts of a change are
// masked in `mask.ts`, a command line by the pass over every string here. A builder has no input, no context and no database
// to read. What looks like a secret is taken out of every string of every view at the end.
import {
	capResultView,
	type JobView,
	type JobViewState,
	jobViewState,
	type ResultKind,
	type ResultPair,
	ToolResultView,
} from "@neo/shared";
import { redact, redactLines } from "../../jobs/redact.js";
import type { ToolResult } from "../registry.js";
import { changeView } from "./change.js";
import { commandView } from "./command.js";
import { findView } from "./find.js";
import { jobView } from "./job.js";
import { listView, type Table } from "./list.js";
import { logView } from "./log.js";
import { pairsView } from "./pairs.js";
import { readView } from "./read.js";
import { readableSizes } from "./size.js";

/**
 * What a card of a change or a job says to a person. `said` is neod's own fixed wording; a warning, the stack and an
 * address are shown only where the result's text has them too.
 */
export interface Spoken {
	said?: string[];
	warnings?: string[];
	stack?: string;
}

/** What a tool knows about its call that the text does not say. Nothing of it is stored as it is here. */
export interface ViewFacts {
	command?: { command: string; on?: string };
	/**
	 * The whole text before and after a change, as it was: `mask.ts` hides what is secret in them, and only the changed lines
	 * are kept. `hide` is how the tool that reads such a file masks it by name.
	 */
	change?: Spoken & {
		path: string;
		before: string;
		after: string;
		hide?: (text: string) => string;
		refs?: string[];
	};
	job?: Spoken & {
		state: JobViewState;
		id?: string;
		pct?: number;
		steps?: {
			label: string;
			state: "pending" | "running" | "done" | "failed" | "skipped";
		}[];
		address?: string;
	};
	/** The rows of a list, from the data its lines were written from. */
	table?: Table;
	/** Names and values of the result, from the data the text was written from. */
	pairs?: ResultPair[];
}

/** A background job as a view names it. Its step labels are neod's own and are seen to like every other string. */
export function jobFacts(
	job: Pick<JobView, "id" | "state" | "progress" | "steps"> &
		Partial<Pick<JobView, "result">>,
): NonNullable<ViewFacts["job"]> {
	// a job from another box may tell less: the view must never fail the call
	return {
		state: jobViewState({ state: job.state, result: job.result ?? null }),
		...(job.id !== undefined && { id: job.id }),
		...(typeof job.progress === "number" && { pct: job.progress }),
		steps: (job.steps ?? []).map(({ label, state }) => ({ label, state })),
	};
}

function draft(
	kind: ResultKind,
	tool: string,
	text: string,
	facts: ViewFacts,
): ToolResultView | undefined {
	switch (kind) {
		case "command":
			return commandView(tool, text, facts);
		case "log":
			return logView(tool, text);
		case "read":
			return readView(tool, text);
		case "change":
			return changeView(text, facts);
		case "find":
			return findView(tool, text);
		case "list":
			// a list's tool that made pairs of its result (an overview) is shown by them
			return facts.pairs
				? pairsView(text, facts)
				: (listView(tool, text, facts.table) ?? pairsView(text));
		case "job":
			return jobView(text, facts) ?? pairsView(text);
		case "pairs":
			return pairsView(text, facts);
		// a web search is run by the provider: its view is built where its result is stored (`messages.ts`)
		case "web":
		case "none":
			return undefined;
	}
}

/**
 * The view of one successful result, or undefined where there is none: the page then shows the plain row. `ms` is how long
 * the call ran.
 */
export function buildView(
	kind: ResultKind,
	tool: string,
	text: string,
	facts?: ViewFacts,
	ms?: number,
): ToolResultView | undefined {
	if (text === "") return undefined;
	const made = draft(kind, tool, text, facts ?? {});
	return made && sealView(made, ms);
}

/**
 * The result as it goes on to the model, the store and the page: with its view, and without the facts the view was made of.
 * A view that cannot be made is left out; it never fails the call.
 */
export function withView(
	kind: ResultKind,
	tool: string,
	result: ToolResult,
	ms: number,
	failed: (error: unknown) => void,
): ToolResult {
	const { facts, view: _view, ...rest } = result;
	try {
		const view = buildView(kind, tool, rest.text, facts, ms);
		return view ? { ...rest, view } : rest;
	} catch (error) {
		failed(error);
		return rest;
	}
}

/**
 * The lines of a view masked as the one text they were, before any of them is cut: a secret over several lines is known by
 * its first. A change is made of texts that were masked whole (`mask.ts`).
 */
function maskedLines(view: ToolResultView): ToolResultView {
	const notes = view.notes && { notes: redactLines(view.notes) };
	switch (view.kind) {
		case "command":
			return {
				...view,
				...notes,
				out: redactLines(view.out),
				err: redactLines(view.err),
			};
		case "log":
			return { ...view, ...notes, lines: redactLines(view.lines) };
		case "read": {
			const texts = redactLines(view.lines.map((line) => line.text));
			return {
				...view,
				...notes,
				lines: view.lines.map((line, at) => ({
					...line,
					text: texts[at] as string,
				})),
			};
		}
		case "find": {
			// the hits of one file are one text; a key in it says nothing about the next file
			const hits = [...view.hits];
			for (let from = 0, to = 0; from < hits.length; from = to) {
				const file = hits[from]?.file;
				while (to < hits.length && hits[to]?.file === file) to++;
				const texts = redactLines(hits.slice(from, to).map((hit) => hit.text));
				for (let at = from; at < to; at++)
					hits[at] = {
						...(hits[at] as (typeof hits)[number]),
						text: texts[at - from] as string,
					};
			}
			return { ...view, ...notes, hits };
		}
		default:
			return { ...view, ...notes };
	}
}

/** A view as it may be stored: secrets taken out by their shape, within the caps, and checked. */
export function sealView(
	view: ToolResultView,
	ms?: number,
): ToolResultView | undefined {
	// lines are masked before the cut; the other strings only where they are kept
	const capped = capResultView(maskedLines(readableSizes(view)), redact);
	if (ms !== undefined) capped.ms = Math.max(0, Math.round(ms));
	const checked = ToolResultView.safeParse(capped);
	return checked.success ? capped : undefined;
}
