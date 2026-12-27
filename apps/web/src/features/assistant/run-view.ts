import {
	AssistantDataPart,
	type AssistantMessage,
	type ChatState,
} from "@neo/shared";
import type { UIMessage } from "ai";
import { z } from "zod";

// What the page knows about a run, read from the chat stream. The stream's data parts (A0: run state, cost, step, console
// action) are folded into one `RunView`; nothing here trusts a part it cannot parse, and a part that names another chat is
// ignored. The thread itself is drawn from the message parts, not from this view.

export type StepView = {
	stepNo: number;
	machine: string;
	shotId: string | null;
	x: number | null;
	y: number | null;
	label: string;
};

export type ConsoleActionView = {
	machine: string;
	kind: string;
	x: number | null;
	y: number | null;
	label: string;
	at: number;
};

export type RunView = {
	/** The run state the stream last said; null before the stream said anything. */
	state: ChatState | null;
	costMicros: number | null;
	monthMicros: number | null;
	steps: StepView[];
	/** The Assistant's last action in a console. Cleared when the run is over: no marker without a run (mock note 4). */
	lastAction: ConsoleActionView | null;
	/** The machine the run last worked on. */
	machine: string | null;
	/** The job each call that waits for one has named, by the call's id. */
	jobs: Readonly<Record<string, string>>;
};

export const EMPTY_RUN_VIEW: RunView = {
	state: null,
	costMicros: null,
	monthMicros: null,
	steps: [],
	lastAction: null,
	machine: null,
	jobs: {},
};

/** A run that holds the one run slot of the server (a waiting run keeps it). */
export const isActiveState = (state: ChatState | null | undefined): boolean =>
	state === "running" ||
	state === "waiting" ||
	state === "paused" ||
	state === "stopping";

/** Folds one stream part into the view. Parts that are not Assistant data parts, do not parse, or name another chat change nothing. */
export function reduceDataPart(
	chatId: string,
	view: RunView,
	part: unknown,
): RunView {
	const parsed = AssistantDataPart.safeParse(part);
	if (!parsed.success) return view;
	const p = parsed.data;
	switch (p.type) {
		case "data-run-state": {
			if (p.data.chatId !== chatId) return view;
			return {
				...view,
				state: p.data.state,
				lastAction: isActiveState(p.data.state) ? view.lastAction : null,
			};
		}
		case "data-cost": {
			if (p.data.chatId !== chatId) return view;
			return {
				...view,
				costMicros: p.data.costMicros,
				monthMicros: p.data.monthMicros,
			};
		}
		case "data-step": {
			const known = view.steps.some(
				(step) =>
					step.stepNo === p.data.stepNo && step.shotId === p.data.shotId,
			);
			return {
				...view,
				machine: p.data.machine,
				steps: known ? view.steps : [...view.steps, p.data],
			};
		}
		case "data-console-action":
			// An action after the run ended (a late part) leaves no marker behind.
			if (view.state !== null && !isActiveState(view.state)) return view;
			return { ...view, machine: p.data.machine, lastAction: p.data };
		// The approvals reach the page through the watch (one source for every tab), not through this view.
		case "data-approval":
			return view;
		case "data-job":
			return {
				...view,
				jobs: { ...view.jobs, [p.data.toolCallId]: p.data.jobId },
			};
	}
}

type PartsOf = { role?: string; parts: readonly unknown[] };

const StepPart = z.object({
	type: z.literal("data-step"),
	data: z.object({
		stepNo: z.number().int().min(1),
		machine: z.string().min(1),
		shotId: z.string().min(1).nullable(),
		x: z.number().int().nonnegative().nullable(),
		y: z.number().int().nonnegative().nullable(),
		label: z.string(),
	}),
});

/** The view of a whole message list (a reload, or a tab that joins a run). Order is the stored order. */
export function foldMessages(
	chatId: string,
	messages: readonly PartsOf[],
	from: RunView = EMPTY_RUN_VIEW,
): RunView {
	let view = from;
	let lastStep: StepView | null = null;
	for (const message of messages) {
		// A run starts with the owner's message: a step before it belongs to an earlier run, and its point is no place of this one.
		if (message.role === "user") lastStep = null;
		for (const part of message.parts) {
			view = reduceDataPart(chatId, view, part);
			const step = StepPart.safeParse(part);
			if (step.success) lastStep = step.data.data;
		}
	}
	// The server stores each step's `data-step`, and the live `data-console-action` is not stored: after a reload the last stored
	// step of the run's own messages is the place of the last action (screenshot pixels), so the overlay has its ring while a run
	// drives a machine, and none at the start of a new run until its first step.
	if (view.lastAction === null && lastStep !== null) {
		view = {
			...view,
			lastAction: {
				machine: lastStep.machine,
				kind: "step",
				x: lastStep.x,
				y: lastStep.y,
				label: lastStep.label,
				at: 0,
			},
		};
	}
	return view;
}

/**
 * The parts of a message as the thread draws them: one `data-step` card per model step, numbered as the stored one is.
 *
 * Two sources make a step card. A VM tool emits its own `data-step` while it runs (with the tool's own counter), and when the step
 * is complete the server stores one `data-step` for the whole step (`stepPart`, numbered by the step of the run) and streams it too.
 * The stored one is what a reload shows, so it is the card: a live message holds both, and the thread draws only the last
 * `data-step` of each step, as the step's number. The stream marks a step with a `step-start` part, and the stored card is
 * the last part of its step (it follows the step's `finish-step` and comes before the next `step-start`). While a step is still
 * running its only card is the tool's own, drawn under the step's number until the stored one replaces it.
 * A stored message has no `step-start` parts and is returned as it is.
 */
export function settleSteps<P extends { type: string }>(
	parts: readonly P[],
): readonly P[] {
	if (!parts.some((part) => part.type === "step-start")) return parts;
	const lastOfStep = new Map<number, number>();
	let step = 0;
	parts.forEach((part, index) => {
		if (part.type === "step-start") step += 1;
		else if (part.type === "data-step") lastOfStep.set(step, index);
	});
	const out: P[] = [];
	step = 0;
	parts.forEach((part, index) => {
		if (part.type === "step-start") step += 1;
		if (part.type !== "data-step") {
			out.push(part);
			return;
		}
		if (lastOfStep.get(step) !== index) return;
		const data = (part as unknown as { data?: unknown }).data;
		out.push(
			step > 0 && typeof data === "object" && data !== null
				? ({ ...part, data: { ...data, stepNo: step } } as P)
				: part,
		);
	});
	return out;
}

/** The step limit the server reached, as a stored part of the last message (see `stepLimitNotice`). */
export const StepLimitPart = z.object({
	type: z.literal("data-step-limit"),
	data: z.object({
		steps: z.number().int().nonnegative(),
		limit: z.number().int().positive(),
	}),
});
export type StepLimitNotice = z.infer<typeof StepLimitPart>["data"];

/**
 * The step-limit notice of the chat, if its latest message holds one. A later message (the owner's next, or the run that
 * "continue with 30 more steps" starts) makes the notice old, so the banner goes away when the chat moves on.
 */
export function stepLimitNotice(
	messages: readonly PartsOf[],
): StepLimitNotice | null {
	const last = messages.at(-1);
	if (!last) return null;
	for (const part of last.parts) {
		const parsed = StepLimitPart.safeParse(part);
		if (parsed.success) return parsed.data.data;
	}
	return null;
}

/**
 * A stored message as the AI SDK's UI message (the `content` of a row is its parts, as the AI SDK stored them). System
 * messages are the harness's notes, not the owner's; the thread leaves them out.
 */
export function toUiMessages(rows: readonly AssistantMessage[]): UIMessage[] {
	return rows.map((row) => ({
		id: row.id,
		role: row.role,
		parts: row.content as unknown as UIMessage["parts"],
	}));
}
