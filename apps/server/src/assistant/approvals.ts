import type { ToolRisk } from "@neo/shared";
import { redact } from "../jobs/redact.js";
import type { ApprovalRequest, OwnerAnswer } from "./turn.js";

// The approvals of the owner (spec 2.3, 4). A call that needs the owner waits in `ask` (an in-process wait inside the tool call; A1's
// `TurnDeps.askOwner`) and the browser answers through `assistant.approve`. The pending approvals are in memory only: a restart ends
// the run that waited for one (`sweepInterrupted`), so nothing here needs to survive it.

/** What a pending approval shows the owner. The id is the tool call's id: it names this one call of this one run. */
export interface PendingApproval {
	approvalId: string;
	chatId: string;
	runId: string;
	tool: string;
	risk: ToolRisk;
	/** The machine the call acts on, when it acts on one. */
	machine?: string;
	/** One line for the card (the tool, the machine, the start of the input). */
	summary: string;
	/** The input the model gave, exactly (parsed). Only the owner's authenticated watch and `chats.get` carry it to the page. */
	input: unknown;
	/** The server's own lines about the call (`ToolDef.card`). */
	card?: ApprovalRequest["card"];
}

interface Entry {
	pending: PendingApproval;
	resolve(answer: OwnerAnswer): void;
}

const SUMMARY_INPUT_CHARS = 200;

/** Every text of an input with its secrets hidden, one by one: written out as JSON, a quote of a command is escaped. */
function hidden(value: unknown): unknown {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map(hidden);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, hidden(item)]),
	);
}

/**
 * The line of a card: what is asked, on which machine, and the start of the input, with what looks like a secret hidden.
 * The card's own parts keep the call exactly as it will run.
 */
export function summaryOf(request: ApprovalRequest): string {
	// a card the server composed says it all, uncut: the owner allows exactly what stands there
	const { card } = request;
	if (card)
		return [
			card.title,
			...card.lines.map((line) => `${line.label}: ${line.text}`),
		]
			.map(redact)
			.join(" · ");
	// the box a call names is on the card even when the input that names it is cut off below
	const box = (request.input as { box?: unknown } | null | undefined)?.box;
	const on =
		request.machine ?? (typeof box === "string" ? box.slice(0, 64) : "");
	const where = on ? ` on ${on}` : "";
	let input = "";
	try {
		// once more as a whole, which knows a value by the name beside it
		input = redact(JSON.stringify(hidden(request.input)) ?? "");
	} catch {
		input = "";
	}
	const cut =
		input.length > SUMMARY_INPUT_CHARS
			? `${input.slice(0, SUMMARY_INPUT_CHARS)}...`
			: input;
	return `${request.tool}${where}${cut && cut !== "{}" ? `: ${cut}` : ""}`;
}

export interface ApprovalEvents {
	/** An approval opened. */
	asked(pending: PendingApproval): void;
	/** An approval closed: answered, or its run ended or was stopped. `allowed` is the answer, false when nobody gave one. */
	closed(pending: PendingApproval, answer: "allow" | "deny" | "ended"): void;
}

export function createApprovals(events: ApprovalEvents) {
	const entries = new Map<string, Entry>();

	const close = (
		id: string,
		answer: "allow" | "deny" | "ended",
		grantWeb = false,
	) => {
		const entry = entries.get(id);
		if (!entry) return undefined;
		entries.delete(id);
		const allowed = answer === "allow";
		entry.resolve({ allowed, grantWeb: allowed && grantWeb });
		events.closed(entry.pending, answer);
		return entry.pending;
	};

	return {
		/**
		 * Waits for the owner's answer to one call. Resolves false when the signal fires (Stop), so a stopped run never keeps a card
		 * open. A call with an id that is already open is denied: an id names one call.
		 */
		ask(request: ApprovalRequest, signal: AbortSignal): Promise<OwnerAnswer> {
			if (signal.aborted || entries.has(request.toolCallId))
				return Promise.resolve({ allowed: false, grantWeb: false });
			const pending: PendingApproval = {
				approvalId: request.toolCallId,
				chatId: request.chatId,
				runId: request.runId,
				tool: request.tool,
				risk: request.risk,
				...(request.machine !== undefined && { machine: request.machine }),
				summary: summaryOf(request),
				input: request.input,
				...(request.card && { card: request.card }),
			};
			return new Promise<OwnerAnswer>((resolve) => {
				entries.set(pending.approvalId, { pending, resolve });
				signal.addEventListener(
					"abort",
					() => close(pending.approvalId, "ended"),
					{ once: true },
				);
				events.asked(pending);
			});
		},

		/**
		 * The owner's answer. It is taken only for the call the card was shown for: the approval must exist, belong to this chat and
		 * to the run that holds it (`runId`). Anything else answers nothing, and the caller reports the same sentence for all of it.
		 */
		answer(
			chatId: string,
			approvalId: string,
			decision: "allow" | "deny",
			/** "Allow for this conversation" (web access): the run then reads the grant from the chat, not as a run grant. */
			grantWeb = false,
		): PendingApproval | undefined {
			const entry = entries.get(approvalId);
			if (!entry || entry.pending.chatId !== chatId) return undefined;
			return close(approvalId, decision, grantWeb);
		},

		/** The approval a chat waits on, if any. */
		pendingOf(chatId: string): PendingApproval | undefined {
			for (const entry of entries.values())
				if (entry.pending.chatId === chatId) return entry.pending;
			return undefined;
		},

		pending(): PendingApproval[] {
			return [...entries.values()].map((entry) => entry.pending);
		},

		/** Ends every open approval of a run (the run is over); each resolves false. */
		endRun(runId: string): void {
			for (const [id, entry] of entries)
				if (entry.pending.runId === runId) close(id, "ended");
		},
	};
}

export type Approvals = ReturnType<typeof createApprovals>;
