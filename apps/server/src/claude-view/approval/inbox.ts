import { isServerTarget } from "@neo/shared";
import type { Timers } from "../service.js";
import type { ApprovalDisplay, ApprovalKind } from "./display.js";
import type { Classification, SuggestionView } from "./policy.js";
import type { HookRequest } from "./request.js";
import type {
	ApprovalState,
	ApprovalsMessage,
	ApprovalView,
	EndReason,
} from "./wire.js";

// The requests of the machines' decision hooks and what became of them. A request is `pending` while its hook waits on its
// connection; it ends as `answered` (the owner's verdict was written to that connection), `expired` (the hook gave up, the
// connection closed, the deadline passed) or `superseded` (the dialog was answered in the terminal, the session was
// interrupted or ended, the arm was switched off). Requests only live in memory: a restart ends every connection, so
// every hook already fell through to its own dialog. A verdict goes to the connection of the request it answers and to no other
//, and the first answer wins by a state change in one synchronous step.

export type { ApprovalsMessage, ApprovalView, EndReason };

export const INBOX_LIMITS = {
	perTarget: 16,
	perSession: 4,
	keepEnded: 8,
	keepEndedMs: 600_000,
	graceMs: 2_000,
	/** Bytes of display and suggestions of the pending requests of one terminal session: what keeps a watch message under its cap. */
	pendingBytes: 440_000,
	answeredToolUses: 200,
	givenUpMs: 30 * 60_000,
	/** Given-up tool uses kept of one target. */
	givenUpUses: 200,
	waitCapSeconds: 900,
} as const;

/** The hook's own connection: a verdict is written to it once, and it is closed when the request ends. */
export interface ApprovalConnection {
	/** Writes the reply line; false when the connection is already closed. */
	reply(line: string): boolean;
	close(): void;
	/** Calls back once when the connection closes, whoever closed it. */
	onClose(cb: () => void): void;
}

export interface NewEntry {
	target: string;
	terminalId: string;
	request: HookRequest;
	kind: ApprovalKind;
	display: ApprovalDisplay;
	classification: Classification;
	suggestions: SuggestionView[];
	connection: ApprovalConnection;
}

export interface Answer {
	verdict: "allow" | "deny";
	/** `none`, `rule`, `directory` or `mode:<mode>`. */
	always: string;
	/** The reply line for the hook, already built and size-checked. */
	reply: string;
	deviceId?: string;
	deviceLabel?: string;
}

export interface InboxEntry extends NewEntry {
	key: string;
	receivedAt: number;
	deadline: number;
	state: ApprovalState;
	answer?: Omit<Answer, "reply"> & { at: number };
	endReason?: EndReason;
	endedAt?: number;
}

export type AnswerOutcome =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "unknown"
				| "already-answered"
				| "expired"
				| "superseded"
				| "undelivered";
			endReason?: EndReason;
			by?: string;
	  };

interface Held extends InboxEntry {
	timer: unknown;
	cleanup: unknown;
	bytes: number;
}

const keyOf = (target: string, id: string) => `${target}\u0000${id}`;

export class ApprovalInbox {
	readonly #clock: () => number;
	readonly #timers: Timers;
	readonly #entries = new Map<string, Held>();
	readonly #answered = new Map<string, string[]>();
	readonly #listeners = new Set<(terminalId: string) => void>();
	/** Tool uses whose first dialog (a PreToolUse hook) ran out its wait: the dialog that follows must not wait again. By target. */
	readonly #givenUp = new Map<string, Map<string, number>>();

	constructor(deps: { clock: () => number; timers: Timers }) {
		this.#clock = deps.clock;
		this.#timers = deps.timers;
	}

	#notify(terminalId: string): void {
		for (const listener of [...this.#listeners]) {
			try {
				listener(terminalId);
			} catch {
				// a listener that throws does not stop the inbox
			}
		}
	}

	add(
		entry: NewEntry,
	):
		| { ok: true; key: string }
		| { ok: false; reason: "full" | "duplicate" | "duplicate-tool-use" } {
		const { target, request } = entry;
		const key = keyOf(target, request.id);
		if (this.#entries.has(key)) return { ok: false, reason: "duplicate" };
		let perSession = 0;
		let perTarget = 0;
		let bytes = 0;
		for (const held of this.#entries.values()) {
			if (held.state !== "pending") continue;
			if (
				held.target === target &&
				held.request.session === request.session &&
				request.toolUse !== undefined &&
				held.request.toolUse === request.toolUse
			)
				return { ok: false, reason: "duplicate-tool-use" };
			if (held.target === target) perTarget += 1;
			if (held.target === target && held.request.session === request.session)
				perSession += 1;
			if (held.terminalId === entry.terminalId) bytes += held.bytes;
		}
		const size = Buffer.byteLength(
			JSON.stringify({ d: entry.display, s: entry.suggestions }),
		);
		if (
			perSession >= INBOX_LIMITS.perSession ||
			perTarget >= INBOX_LIMITS.perTarget ||
			bytes + size > INBOX_LIMITS.pendingBytes
		)
			return { ok: false, reason: "full" };
		const receivedAt = this.#clock();
		const waitMs =
			Math.min(
				request.waitSeconds ?? INBOX_LIMITS.waitCapSeconds,
				INBOX_LIMITS.waitCapSeconds,
			) * 1_000;
		const held: Held = {
			...entry,
			key,
			receivedAt,
			deadline: receivedAt + waitMs,
			state: "pending",
			timer: null,
			cleanup: null,
			bytes: size,
		};
		held.timer = this.#timers.setTimeout(
			() => this.#end(held, "expired", "timeout"),
			waitMs + INBOX_LIMITS.graceMs,
		);
		this.#entries.set(key, held);
		entry.connection.onClose(() => this.#end(held, "expired", "closed"));
		this.#notify(entry.terminalId);
		return { ok: true, key };
	}

	entry(target: string, id: string): Readonly<InboxEntry> | undefined {
		return this.#entries.get(keyOf(target, id));
	}

	/** The request of a terminal session by its id, whatever machine it came from (a request id is never reused). */
	find(terminalId: string, id: string): Readonly<InboxEntry> | undefined {
		for (const held of this.#entries.values())
			if (held.terminalId === terminalId && held.request.id === id) return held;
		return undefined;
	}

	/** Whether the PreToolUse hook of this tool use already waited its time out: the PermissionRequest hook after it is not asked. */
	givenUp(target: string, claudeSession: string, toolUse: string): boolean {
		const until = this.#givenUp
			.get(target)
			?.get(`${claudeSession}\u0000${toolUse}`);
		return until !== undefined && until > this.#clock();
	}

	/** Ends a pending request; anything else is left as it is. */
	#end(held: Held, state: "expired" | "superseded", reason: EndReason): void {
		if (held.state !== "pending") return;
		held.state = state;
		held.endReason = reason;
		if (
			state === "expired" &&
			held.request.event === "PreToolUse" &&
			held.request.toolUse !== undefined
		) {
			const now = this.#clock();
			// kept by target: one target cannot push out another's
			const uses = this.#givenUp.get(held.target) ?? new Map<string, number>();
			this.#givenUp.set(held.target, uses);
			for (const [key, until] of uses) if (until <= now) uses.delete(key);
			if (uses.size >= INBOX_LIMITS.givenUpUses)
				uses.delete(uses.keys().next().value as string);
			uses.set(
				`${held.request.session}\u0000${held.request.toolUse}`,
				now + INBOX_LIMITS.givenUpMs,
			);
		}
		this.#finish(held);
		held.connection.close();
		this.#notify(held.terminalId);
	}

	/** What every ended request gets: its deadline timer is over, and it is forgotten after ten minutes (at most eight per session). */
	#finish(held: Held): void {
		held.endedAt = this.#clock();
		if (held.timer !== null) this.#timers.clearTimeout(held.timer);
		held.timer = null;
		held.cleanup = this.#timers.setTimeout(
			() => this.#forget(held),
			INBOX_LIMITS.keepEndedMs,
		);
		const ended = [...this.#entries.values()].filter(
			(other) =>
				other.terminalId === held.terminalId && other.state !== "pending",
		);
		for (const old of ended.slice(
			0,
			Math.max(0, ended.length - INBOX_LIMITS.keepEnded),
		))
			this.#forget(old);
	}

	#forget(held: Held): void {
		if (held.cleanup !== null) this.#timers.clearTimeout(held.cleanup);
		held.cleanup = null;
		if (held.timer !== null) this.#timers.clearTimeout(held.timer);
		held.timer = null;
		this.#entries.delete(held.key);
	}

	/**
	 * One synchronous step: look the request up, check it is pending, mark it answered and write the reply to its own
	 * connection.
	 */
	answer(target: string, id: string, answer: Answer): AnswerOutcome {
		const held = this.#entries.get(keyOf(target, id));
		if (!held) return { ok: false, reason: "unknown" };
		if (held.state === "answered")
			return {
				ok: false,
				reason: "already-answered",
				...(held.answer?.deviceLabel !== undefined
					? { by: held.answer.deviceLabel }
					: {}),
			};
		if (held.state !== "pending")
			return {
				ok: false,
				reason: held.state,
				...(held.endReason ? { endReason: held.endReason } : {}),
			};
		held.state = "answered";
		const { reply, ...kept } = answer;
		held.answer = { ...kept, at: this.#clock() };
		this.#finish(held);
		const delivered = held.connection.reply(reply);
		if (!delivered) {
			held.state = "expired";
			held.endReason = "undelivered";
			held.answer = undefined;
		} else if (held.request.toolUse !== undefined)
			this.#remember(held.terminalId, held.request.toolUse);
		held.connection.close();
		this.#notify(held.terminalId);
		return delivered ? { ok: true } : { ok: false, reason: "undelivered" };
	}

	#remember(terminalId: string, toolUse: string): void {
		const list = (this.#answered.get(terminalId) ?? []).filter(
			(known) => known !== toolUse,
		);
		list.push(toolUse);
		while (list.length > INBOX_LIMITS.answeredToolUses) list.shift();
		this.#answered.set(terminalId, list);
	}

	/** Does a Claude session of a target have a request that waits for the owner's answer? */
	hasPending(target: string, claudeSession: string): boolean {
		for (const held of this.#entries.values())
			if (
				held.state === "pending" &&
				held.target === target &&
				held.request.session === claudeSession
			)
				return true;
		return false;
	}

	/**
	 * Ends the pending requests of a Claude session of a target: those of one tool use, all of them, or those of the main agent
	 * (`main`: a subagent that runs in the background has its own dialog, which the main agent's Stop does not answer), or those of one subagent.
	 * Returns how many.
	 */
	supersede(
		target: string,
		claudeSession: string,
		which:
			| { toolUse: string }
			| { agent: string; stoppedAt?: number }
			| "all"
			| "main",
		reason: EndReason,
	): number {
		let count = 0;
		for (const held of [...this.#entries.values()]) {
			if (
				held.state !== "pending" ||
				held.target !== target ||
				held.request.session !== claudeSession
			)
				continue;
			if (which === "main") {
				if (held.request.agent !== undefined) continue;
			} else if (which !== "all" && "agent" in which) {
				if (held.request.agent !== which.agent) continue;
				// a stop that is read late (a spool line) is older than a card the same agent id asked after it was resumed: the id of a
				// request starts with the machine's time in seconds, the stop's `at` is the machine's time as well
				if (
					which.stoppedAt !== undefined &&
					Number(held.request.id.split("-")[0]) > which.stoppedAt
				)
					continue;
			} else if (which !== "all" && held.request.toolUse !== which.toolUse)
				continue;
			this.#end(held, "superseded", reason);
			count += 1;
		}
		return count;
	}

	/** What was remembered of a target that is another computer now. */
	forgetTarget(target: string): void {
		this.#givenUp.delete(target);
	}

	endTerminal(terminalId: string, reason: EndReason): void {
		for (const held of [...this.#entries.values()])
			if (held.terminalId === terminalId) this.#end(held, "superseded", reason);
	}

	views(terminalId: string): ApprovalView[] {
		const now = this.#clock();
		return [...this.#entries.values()]
			.filter(
				(held) =>
					held.terminalId === terminalId &&
					(held.state === "pending" ||
						now - (held.endedAt ?? now) < INBOX_LIMITS.keepEndedMs),
			)
			.sort((a, b) => a.receivedAt - b.receivedAt)
			.map((held): ApprovalView => {
				const { request } = held;
				return {
					id: request.id,
					terminalId: held.terminalId,
					claudeSession: request.session,
					event: request.event,
					kind: held.kind,
					tool: request.tool ?? "Elicitation",
					...(request.toolUse !== undefined
						? { toolUse: request.toolUse }
						: {}),
					...(request.agent !== undefined
						? {
								agent: {
									id: request.agent,
									...(request.agentType !== undefined
										? { type: request.agentType }
										: {}),
								},
							}
						: {}),
					...(request.mode !== undefined ? { mode: request.mode } : {}),
					receivedAt: held.receivedAt,
					deadline: held.deadline,
					state: held.state,
					...(held.answer
						? {
								answer: {
									verdict: held.answer.verdict,
									always: held.answer.always,
									...(held.answer.deviceLabel !== undefined
										? { deviceLabel: held.answer.deviceLabel }
										: {}),
									at: held.answer.at,
								},
							}
						: {}),
					...(held.endReason ? { endReason: held.endReason } : {}),
					class: held.classification.class,
					reasons: held.classification.reasons,
					...(held.classification.readsOutside ? { readsOutside: true } : {}),
					...(isServerTarget(held.target) ? { server: true as const } : {}),
					display: held.display,
					suggestions: held.suggestions,
				};
			});
	}

	answeredToolUses(terminalId: string): string[] {
		return [...(this.#answered.get(terminalId) ?? [])];
	}

	onChange(cb: (terminalId: string) => void): () => void {
		this.#listeners.add(cb);
		return () => {
			this.#listeners.delete(cb);
		};
	}

	stop(): void {
		for (const held of [...this.#entries.values()])
			this.#end(held, "superseded", "shutdown");
	}
}
