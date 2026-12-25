import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import {
	isServerTarget,
	NeoError,
	NOTIFY_APPROVAL_MAX_PER_HOUR,
} from "@neo/shared";
import type { NotifyService } from "../../notify/service.js";
import type { SpoolEvent } from "../plugin/spool.js";
import type { RunScript } from "../probe.js";
import type { Timers } from "../service.js";
import { MESSAGE_BYTES } from "../wire.js";
import {
	ApprovalArms,
	type ApproveLinkPort,
	type ArmPlan,
	type DisarmReason,
} from "./arms.js";
import { displayOf, type FormField, shown } from "./display.js";
import {
	type ApprovalConnection,
	ApprovalInbox,
	INBOX_LIMITS,
	type InboxEntry,
} from "./inbox.js";
import { listenApprovals } from "./listener.js";
import {
	type ArmScope,
	classify,
	offeredSuggestions,
	pushLine,
	type SuggestionView,
} from "./policy.js";
import {
	type FormValue,
	type HookReply,
	parseHookRequest,
	replyLine,
} from "./request.js";
import type { ApprovalsMessage, ArmView } from "./wire.js";

// The approval service: what a machine's decision hook sends becomes a card (intake), what the owner taps becomes the one reply
// line to that hook (answer), and what Claude Code does meanwhile (the dialog answered in the terminal, an interrupt, the end of
// the session) closes the card (hook events). The rules that matter: a request counts only for a Claude session the owner armed on
// THAT machine (neo's record decides, never the arm file); the reply goes to the connection of the request it answers; the first
// answer wins in one synchronous step; every audit row holds ids and enums and an HMAC of the tool input, never the content.
// What a critical answer or an "Always" lets through is confirmed by the owner in the chat view's own dialog, not by a step-up here.

export interface AnswerInput {
	request: string;
	verdict: "allow" | "deny";
	message?: string;
	alwaysIndex?: number;
	answers?: Record<string, string>;
	content?: Record<string, FormValue>;
	deviceId?: string;
	deviceLabel?: string;
}

export interface AuditRow {
	action: string;
	/** The neo terminal session id, or the machine where no session is known. */
	target: string;
	detail: Record<string, unknown>;
	actor?: string | undefined;
	ip?: string | undefined;
}

export interface ApprovalServiceDeps {
	run: RunScript;
	/** The driver's `target` option for neo's target name: undefined for the host. */
	driverTarget(target: string): string | undefined;
	link: ApproveLinkPort;
	/** The hook events of a machine (the event hub's `subscribe`). Without it a dialog answered in the terminal closes its card when the hook's connection does. */
	hookEvents?: (target: string, cb: (event: SpoolEvent) => void) => () => void;
	/** neo's private socket folder (mode 0700); default: made on the first listen. */
	socketDir?: string;
	sessionName(terminalId: string): string | undefined;
	terminalEnded(terminalId: string): boolean;
	/** Pushes to the owner's devices (never mail); `send` does not throw. */
	notify?: Pick<NotifyService, "send">;
	audit(row: AuditRow): void;
	auditKey(): Buffer | undefined;
	clock: () => number;
	timers?: Timers;
}

const realTimers: Timers = {
	setTimeout(fn, ms) {
		const handle = globalThis.setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	},
	clearTimeout(handle) {
		globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
};

/** Main-agent events that end or start a turn: a Shift-Tab cycle can happen between them without any event. */
const TURN_BOUNDARY: ReadonlySet<string> = new Set([
	"Stop",
	"StopFailure",
	"Interrupt",
	"UserPromptSubmit",
	"SessionStart",
]);
const SKIP_AUDIT_MS = 60_000;
/**
 * What one saved server may ask, a computer neod does not manage: so many at once (all the inbox holds of one target, so a
 * burst of parallel agents is never refused that the inbox would take), then one every few seconds (more than a person
 * answers). Above it the dialog stays in the terminal.
 */
export const SERVER_ASK_LIMITS = {
	burst: INBOX_LIMITS.perTarget,
	refillMs: 3_000,
} as const;
/**
 * Approval pushes of saved servers in an hour, of the one budget of `NOTIFY_APPROVAL_MAX_PER_HOUR`: one server at most half,
 * all of them together three quarters, so that the host and the machines always keep a part.
 */
export const SERVER_PUSH_LIMITS = {
	perServerHour: NOTIFY_APPROVAL_MAX_PER_HOUR / 2,
	allServersHour: (NOTIFY_APPROVAL_MAX_PER_HOUR * 3) / 4,
} as const;
const HOUR_MS = 3_600_000;
/** The reminder push goes out this long before Claude Code shows its own dialog. */
const REMIND_BEFORE_MS = 120_000;
const NAME_MAX = 40;
const MAX_ANSWER = 500;
const MAX_FIELD = 2_000;

const invalid = (message: string) => new NeoError("INVALID", message);

/** `none`, `rule`, `directory` or `mode:<mode>`: what an "Always" widened (the mode that was set is recorded). */
function alwaysKind(suggestion: SuggestionView | undefined): string {
	if (!suggestion) return "none";
	if (suggestion.type === "addRules") return "rule";
	if (suggestion.type === "addDirectories") return "directory";
	return `mode:${suggestion.mode ?? "unknown"}`;
}

/** Why a tap on a request that is not pending is refused, in the owner's words. */
function refusal(entry: Readonly<InboxEntry>): NeoError {
	if (entry.state === "answered")
		return new NeoError(
			"CONFLICT",
			entry.answer?.deviceLabel
				? `Already answered on ${entry.answer.deviceLabel}.`
				: "Already answered.",
		);
	if (entry.endReason === "answered-elsewhere")
		return new NeoError(
			"CONFLICT",
			"This dialog was answered in the terminal.",
		);
	if (entry.endReason === "agent-ended")
		return new NeoError(
			"CONFLICT",
			"This agent has finished. Answer in the terminal if Claude Code still asks.",
		);
	if (entry.endReason === "disarmed" || entry.endReason === "shutdown")
		return new NeoError("CONFLICT", "neod stopped asking for this session.");
	return new NeoError(
		"CONFLICT",
		"This dialog has closed. Answer it in the terminal.",
	);
}

function checkField(field: FormField, value: unknown): void {
	const label = field.name;
	switch (field.type) {
		case "string":
			if (typeof value !== "string" || value.length > MAX_FIELD)
				throw invalid(`${label} must be text.`);
			if (field.maxLength !== undefined && value.length > field.maxLength)
				throw invalid(`${label} is too long.`);
			return;
		case "number":
		case "integer":
			if (typeof value !== "number" || !Number.isFinite(value))
				throw invalid(`${label} must be a number.`);
			if (field.type === "integer" && !Number.isInteger(value))
				throw invalid(`${label} must be a whole number.`);
			if (field.min !== undefined && value < field.min)
				throw invalid(`${label} is too small.`);
			if (field.max !== undefined && value > field.max)
				throw invalid(`${label} is too big.`);
			return;
		case "boolean":
			if (typeof value !== "boolean")
				throw invalid(`${label} must be yes or no.`);
			return;
		case "enum":
			if (typeof value !== "string" || !field.options?.includes(value))
				throw invalid(`${label} is not one of the choices.`);
	}
}

export class ApprovalService {
	readonly #deps: ApprovalServiceDeps;
	readonly #timers: Timers;
	readonly #inbox: ApprovalInbox;
	readonly #arms: ApprovalArms;
	readonly #listeners = new Map<
		string,
		Promise<{ path: string; close(): Promise<void> }>
	>();
	readonly #unsubscribe = new Map<string, () => void>();
	readonly #watchers = new Set<{ terminalId: string; cb: () => void }>();
	readonly #skipped = new Map<string, number>();
	/**
	 * The last permission mode of each Claude session that was not plan mode: what a plan approval brings back.
	 * `enteredPlan` is true only while neo saw the `EnterPlanMode` tool leave that mode and succeed in this turn: `PreToolUse` (or
	 * its permission request) sets `entering`, and only `PostToolUse` of the same tool, carrying plan mode, confirms it (a
	 * refused or failed tool is no entry). A main-agent turn boundary clears it in any mode, plan mode included, because a
	 * Shift-Tab cycle between turns fires no event. `at` is the newest event time (unix seconds on the machine) applied to the
	 * entry: a spooled event that arrives late (up to 30 s) and is older than it is dropped, because arrival order is not
	 * event order. A permission request has no `at` and is always live.
	 */
	readonly #priorModes = new Map<
		string,
		Map<
			string,
			{ mode: string; enteredPlan: boolean; entering: boolean; at?: number }
		>
	>();
	/** What a saved server may still ask at once (`SERVER_ASK_LIMITS`); kept over its connections. */
	readonly #asking = new Map<string, { tokens: number; at: number }>();
	/** The approval pushes of saved servers in the last hour (`SERVER_PUSH_LIMITS`). */
	#serverPushes: Array<{ at: number; target: string }> = [];
	readonly #reminders = new Set<unknown>();
	#dir: Promise<string> | undefined;
	#madeDir = false;
	#stopped = false;

	constructor(deps: ApprovalServiceDeps) {
		this.#deps = deps;
		this.#timers = deps.timers ?? realTimers;
		this.#inbox = new ApprovalInbox({
			clock: deps.clock,
			timers: this.#timers,
		});
		this.#inbox.onChange((terminalId) => this.#emit(terminalId));
		this.#arms = new ApprovalArms({
			run: deps.run,
			driverTarget: deps.driverTarget,
			link: deps.link,
			clock: deps.clock,
			timers: this.#timers,
			terminalEnded: deps.terminalEnded,
			onChange: (terminalId) => this.#emit(terminalId),
			onAudit: (action, terminalId, detail) =>
				deps.audit({ action, target: terminalId, detail }),
			onDisarm: (terminalId, reason) =>
				this.#inbox.endTerminal(
					terminalId,
					reason === "ended" ? "session-ended" : "disarmed",
				),
			onMove: (terminalId, from) => {
				const record = this.#arms.get(terminalId);
				if (record && from !== null)
					this.#inbox.supersede(record.target, from, "all", "session-ended");
			},
		});
	}

	// ---- arming ----------------------------------------------------------------------------------------------------

	prepareArm(target: string, terminalId: string): Promise<ArmPlan> {
		return this.#arms.prepare(target, terminalId);
	}

	async commitArm(plan: ArmPlan, scope: ArmScope): Promise<void> {
		await this.#arms.commit(plan, scope);
	}

	disarm(terminalId: string, reason: DisarmReason = "owner"): Promise<void> {
		return this.#arms.disarm(terminalId, reason);
	}

	// ---- the socket of a machine -----------------------------------------------------------------------------------

	#ensureDir(): Promise<string> {
		if (!this.#dir) {
			const given = this.#deps.socketDir;
			this.#madeDir = given === undefined;
			this.#dir =
				given !== undefined ? Promise.resolve(given) : mkdtemp("/tmp/cv-a-");
			this.#dir.catch(() => {
				this.#dir = undefined;
			});
		}
		return this.#dir;
	}

	/** The local socket of a target's approve forward; it listens from the first call on and stays until `stop`. */
	listen(target: string): Promise<string> {
		if (this.#stopped)
			return Promise.reject(new Error("The approval service is stopped"));
		let pending = this.#listeners.get(target);
		if (!pending) {
			pending = this.#ensureDir().then((dir) =>
				listenApprovals({
					dir,
					target,
					onRequest: (line, connection) =>
						this.#intake(target, line, connection),
				}),
			);
			this.#listeners.set(target, pending);
			pending.catch(() => {
				if (this.#listeners.get(target) === pending)
					this.#listeners.delete(target);
			});
			this.follow(target);
		}
		return pending.then((listener) => listener.path);
	}

	/** The hook events of a target steer its cards from now on (a dialog answered in the terminal, the permission mode). */
	follow(target: string): void {
		const subscribe = this.#deps.hookEvents;
		if (!subscribe || this.#stopped || this.#unsubscribe.has(target)) return;
		this.#unsubscribe.set(
			target,
			subscribe(target, (event) => this.#onHookEvent(target, event)),
		);
	}

	// ---- a saved server (`../server-listener.ts`: no forward, its listener passes the requests on) ------------------

	/** A request of a decision hook on `target`; the caller says which target, never the line. */
	take(target: string, line: string, connection: ApprovalConnection): void {
		if (!this.#mayTake(target)) {
			this.#skip(target, "flood", connection);
			return;
		}
		this.follow(target);
		this.#intake(target, line, connection);
	}

	/** Nothing of a target is answered from neod any more: its switch went off, it was removed or is reached another way. */
	endTarget(target: string): void {
		this.#arms.disarmTarget(target);
		this.#priorModes.delete(target);
		this.#inbox.forgetTarget(target);
	}

	/** One token of what a saved server may ask. */
	#mayTake(target: string): boolean {
		const { burst, refillMs } = SERVER_ASK_LIMITS;
		const now = this.#deps.clock();
		const held = this.#asking.get(target) ?? { tokens: burst, at: now };
		const tokens = Math.min(
			burst,
			held.tokens + Math.max(0, now - held.at) / refillMs,
		);
		const may = tokens >= 1;
		this.#asking.set(target, { tokens: may ? tokens - 1 : tokens, at: now });
		return may;
	}

	// ---- intake ----------------------------------------------------------------------------------------------------

	#skip(
		target: string,
		reason: string,
		connection: ApprovalConnection,
		terminalId?: string,
		claudeSession?: string,
	): void {
		connection.close();
		// a flood of refusals is one audit row a minute per machine and reason
		const key = `${target}\u0000${reason}`;
		const now = this.#deps.clock();
		const last = this.#skipped.get(key);
		if (last !== undefined && now - last < SKIP_AUDIT_MS) return;
		this.#skipped.set(key, now);
		for (const [other, at] of this.#skipped)
			if (now - at >= SKIP_AUDIT_MS) this.#skipped.delete(other);
		this.#deps.audit({
			action: `claude.approve.skipped ${reason}`,
			target: terminalId ?? target,
			detail: { machine: target, ...(claudeSession ? { claudeSession } : {}) },
		});
	}

	#intake(target: string, line: string, connection: ApprovalConnection): void {
		if (this.#stopped) {
			connection.close();
			return;
		}
		const request = parseHookRequest(line);
		if (!request) {
			this.#skip(target, "malformed", connection);
			return;
		}
		const record = this.#arms.recordFor(target, request.session);
		if (!record) {
			this.#skip(target, "unarmed", connection, undefined, request.session);
			return;
		}
		const { terminalId } = record;
		const skip = (reason: string) =>
			this.#skip(target, reason, connection, terminalId, request.session);
		if (this.#deps.terminalEnded(terminalId)) {
			skip("ended");
			return;
		}
		// a question or plan whose PreToolUse hook already waited its time out is on Claude Code's own dialog now: no second wait
		if (
			request.event === "PermissionRequest" &&
			request.toolUse !== undefined &&
			this.#inbox.givenUp(target, request.session, request.toolUse)
		) {
			skip("repeat");
			return;
		}
		const shown = displayOf(request);
		if (!shown.ok) {
			skip(shown.reason);
			return;
		}
		this.#noteMode(target, request.session, request);
		const prior = this.#priorModes.get(target)?.get(request.session);
		const classification = classify(request, {
			root: record.root,
			knownHosts: record.knownHosts,
			priorMode: prior?.mode,
			enteredPlan: prior?.enteredPlan === true,
		});
		if (record.scope === "read-only" && !classification.readOnly) {
			skip("scope");
			return;
		}
		const added = this.#inbox.add({
			target,
			terminalId,
			request,
			kind: shown.kind,
			display: shown.display,
			classification,
			suggestions: offeredSuggestions(request, record.scope),
			connection,
		});
		if (!added.ok) {
			skip(added.reason);
			return;
		}
		this.#deps.audit({
			action: "claude.approve.request",
			target: terminalId,
			detail: {
				machine: target,
				claudeSession: request.session,
				request: request.id,
				event: request.event,
				tool: request.tool ?? "Elicitation",
				class: classification.class,
				reasons: classification.reasons,
			},
		});
		this.#push(target, request.id, false);
		this.#remind(target, request.id);
	}

	// ---- the push --------------------------------------------------------------------------------------------------

	/** Title and body of the push for a request: the masked first line of a Bash command, otherwise fixed words. */
	#pushText(entry: Readonly<InboxEntry>): { title: string; body: string } {
		const clip = (text: string, max: number) =>
			Array.from(shown(text.slice(0, 200))?.text ?? "")
				.slice(0, max)
				.join("");
		const name = clip(
			this.#deps.sessionName(entry.terminalId) ?? "terminal",
			NAME_MAX,
		);
		const tool = clip(entry.request.tool ?? "Elicitation", 64);
		switch (entry.kind) {
			case "question":
				return {
					title: `Session ${name} has a question for you`,
					body: "Answer it in neod or in the terminal.",
				};
			case "plan":
				return {
					title: `Session ${name} has a plan for you to review`,
					body: "Approve once or keep planning.",
				};
			case "form":
				return {
					title: `Session ${name}: ${clip(entry.request.mcp ?? "a server", 64)} asks for input`,
					body: "Fill in the form in neod.",
				};
			default: {
				const command =
					entry.display.type === "bash"
						? entry.request.input.command
						: undefined;
				return {
					title: `Session ${name} needs approval (${tool})`,
					body:
						entry.display.type === "bash" && typeof command === "string"
							? pushLine(command)
							: `Claude wants to use ${tool}.`,
				};
			}
		}
	}

	#push(target: string, id: string, reminder: boolean): void {
		const notify = this.#deps.notify;
		const entry = this.#inbox.entry(target, id);
		if (!notify || !entry) return;
		if (isServerTarget(target) && !this.#mayPush(target)) return;
		const { title, body } = this.#pushText(entry);
		try {
			void Promise.resolve(
				notify.send(
					{
						key: `claude.approval:${entry.terminalId}`,
						kind: "claude.approval",
						title: reminder ? `Still waiting: ${title}` : title,
						body,
						href: `/terminal/${entry.terminalId}?view=chat`,
					},
					{ only: "push" },
				),
			).catch(() => {});
		} catch {
			// a push that cannot be sent is not a reason to fail the request
		}
	}

	/** Counts a push of a saved server against its share; false: the card waits in the chat view without one. */
	#mayPush(target: string): boolean {
		const now = this.#deps.clock();
		this.#serverPushes = this.#serverPushes.filter((p) => now - p.at < HOUR_MS);
		if (
			this.#serverPushes.length >= SERVER_PUSH_LIMITS.allServersHour ||
			this.#serverPushes.filter((p) => p.target === target).length >=
				SERVER_PUSH_LIMITS.perServerHour
		)
			return false;
		this.#serverPushes.push({ at: now, target });
		return true;
	}

	/** One reminder, two minutes before the deadline, and only while the request still waits. */
	#remind(target: string, id: string): void {
		if (!this.#deps.notify) return;
		const entry = this.#inbox.entry(target, id);
		if (!entry) return;
		const wait = entry.deadline - REMIND_BEFORE_MS - this.#deps.clock();
		if (wait <= 0) return;
		const handle = this.#timers.setTimeout(() => {
			this.#reminders.delete(handle);
			if (this.#inbox.entry(target, id)?.state === "pending")
				this.#push(target, id, true);
		}, wait);
		this.#reminders.add(handle);
		// answered, gone or given up: nothing is left to remind of
		entry.connection.onClose(() => {
			this.#timers.clearTimeout(handle);
			this.#reminders.delete(handle);
		});
	}

	// ---- what Claude Code does meanwhile ---------------------------------------------------------------------------

	#noteMode(
		target: string,
		session: string,
		e: {
			event: string;
			mode?: string;
			agent?: string;
			tool?: string;
			at?: number;
		},
	): void {
		// an event inside a subagent says nothing about the mode of the main session
		if (e.agent !== undefined) return;
		const modes = this.#priorModes.get(target) ?? new Map();
		const prior = modes.get(session);
		// a late spooled line is older than what a live event already stored: it must not undo it
		if (
			prior?.at !== undefined &&
			e.at !== undefined &&
			Number.isFinite(e.at) &&
			e.at < prior.at
		)
			return;
		const at =
			e.at !== undefined && Number.isFinite(e.at)
				? Math.max(e.at, prior?.at ?? e.at)
				: prior?.at;
		const boundary = TURN_BOUNDARY.has(e.event);
		if (e.mode === undefined || e.mode === "plan") {
			if (!prior) return;
			if (boundary) {
				modes.set(session, {
					...prior,
					...(at !== undefined ? { at } : {}),
					enteredPlan: false,
					entering: false,
				});
			} else if (e.tool === "EnterPlanMode") {
				if (e.event === "PostToolUse" && e.mode === "plan" && prior.entering)
					modes.set(session, {
						...prior,
						...(at !== undefined ? { at } : {}),
						enteredPlan: true,
						entering: false,
					});
				else if (
					e.event === "PostToolUseFailure" ||
					e.event === "PermissionDenied"
				)
					modes.set(session, {
						...prior,
						...(at !== undefined ? { at } : {}),
						enteredPlan: false,
						entering: false,
					});
			}
			return;
		}
		// (made here: only a mode that is stored makes the server's entry)
		this.#priorModes.set(target, modes);
		modes.delete(session);
		modes.set(session, {
			mode: e.mode,
			...(at !== undefined ? { at } : {}),
			enteredPlan: false,
			entering:
				e.tool === "EnterPlanMode" &&
				(e.event === "PreToolUse" || e.event === "PermissionRequest"),
		});
		// the oldest sessions of this target go first: one target cannot push out another's
		for (const old of modes.keys()) {
			if (modes.size <= 200) break;
			modes.delete(old);
		}
	}

	#onHookEvent(target: string, event: SpoolEvent): void {
		this.#noteMode(target, event.session, event);
		switch (event.event) {
			case "PostToolUse":
			case "PostToolUseFailure":
			case "PermissionDenied":
				// the tool ran or was refused: its dialog is over, whoever answered it
				if (event.toolUse !== undefined)
					this.#inbox.supersede(
						target,
						event.session,
						{ toolUse: event.toolUse },
						"answered-elsewhere",
					);
				return;
			case "UserPromptSubmit":
				// the owner typed in the terminal: a dialog still open on neo is stale (Claude Code does not end the hook itself)
				if (event.agent === undefined)
					this.#inbox.supersede(
						target,
						event.session,
						"all",
						"answered-elsewhere",
					);
				return;
			case "Interrupt":
				// an event inside a subagent says nothing about the dialog of the main session
				if (event.agent === undefined)
					this.#inbox.supersede(target, event.session, "all", "interrupted");
				return;
			case "Stop":
			case "StopFailure":
				// the main agent's turn is over, but a subagent in the background may still ask: its dialog stays
				if (event.agent === undefined)
					this.#inbox.supersede(target, event.session, "main", "interrupted");
				return;
			case "SubagentStop":
				// a subagent that ended has no dialog any more; Claude Code does not end the hook of a refused one by itself, so the card
				// would stay to its deadline and an Allow would be "delivered" to nothing
				if (event.agent !== undefined)
					this.#inbox.supersede(
						target,
						event.session,
						{ agent: event.agent, stoppedAt: event.at },
						"agent-ended",
					);
				return;
			case "SessionEnd":
				if (event.agent === undefined) {
					this.#inbox.supersede(target, event.session, "all", "session-ended");
					this.#priorModes.get(target)?.delete(event.session);
				}
				return;
			default:
		}
	}

	// ---- the view --------------------------------------------------------------------------------------------------

	/** Does this Claude session wait for an answer from the owner (the push for it comes from the approvals, not the notifier)? */
	hasPending(target: string, claudeSession: string): boolean {
		return this.#inbox.hasPending(target, claudeSession);
	}

	message(terminalId: string): ApprovalsMessage {
		const record = this.#arms.get(terminalId);
		const trusted = this.#deps.link.pluginTrusted?.(record?.target ?? "");
		const arm: ArmView | null = record
			? {
					scope: record.scope,
					armedAt: record.armedAt,
					expiresAt: record.expiresAt,
					claudeSession: record.claudeSession,
					socket: this.#arms.socket(record.target),
					hook:
						trusted === true
							? "ready"
							: trusted === false
								? "outdated"
								: "unknown",
					...(isServerTarget(record.target) ? { server: true as const } : {}),
				}
			: null;
		let requests = this.#inbox.views(terminalId);
		const answeredToolUses = this.#inbox.answeredToolUses(terminalId);
		const build = (): ApprovalsMessage => ({
			type: "approvals",
			arm,
			requests,
			answeredToolUses,
		});
		// one message is one frame: ended requests go first (oldest first), pending ones are kept whole (the inbox's byte budget)
		while (Buffer.byteLength(JSON.stringify(build())) > MESSAGE_BYTES) {
			const ended = requests.findIndex((view) => view.state !== "pending");
			if (ended < 0) break;
			requests = requests.filter((_, i) => i !== ended);
		}
		return build();
	}

	onChange(terminalId: string, cb: () => void): () => void {
		const watcher = { terminalId, cb };
		this.#watchers.add(watcher);
		return () => {
			this.#watchers.delete(watcher);
		};
	}

	#emit(terminalId: string): void {
		for (const watcher of [...this.#watchers]) {
			if (watcher.terminalId !== terminalId) continue;
			try {
				watcher.cb();
			} catch {
				// a watcher that throws does not stop the others
			}
		}
	}

	// ---- the answer ------------------------------------------------------------------------------------------------

	/** Checks the answer against the dialog it is for and builds the reply line; throws INVALID with a sentence. */
	#reply(
		entry: Readonly<InboxEntry>,
		input: AnswerInput,
		suggestion: SuggestionView | undefined,
	): string {
		const { verdict } = input;
		if (input.message !== undefined && verdict !== "deny")
			throw invalid("A reason only goes with Deny.");
		if (verdict === "deny") {
			if (input.alwaysIndex !== undefined)
				throw invalid("Always only goes with Allow.");
			if (input.answers !== undefined || input.content !== undefined)
				throw invalid("A denied dialog takes no answers.");
		}
		if (input.alwaysIndex !== undefined && !suggestion)
			throw invalid("That choice is not offered.");
		const reply: HookReply = { v: 1, id: entry.request.id, verdict };
		if (verdict === "deny" && input.message !== undefined)
			reply.message = input.message.slice(0, MAX_ANSWER);
		if (verdict === "allow") {
			if (entry.kind === "question") {
				if (input.content !== undefined)
					throw invalid("This question takes answers, not a form.");
				const display = entry.display;
				const asked =
					display.type === "question"
						? display.questions.map((q) => q.question)
						: [];
				const given = input.answers;
				if (
					!given ||
					Object.keys(given).length !== asked.length ||
					!asked.every((q) => Object.hasOwn(given, q))
				)
					throw invalid("Answer every question.");
				for (const q of asked) {
					const value = given[q];
					if (
						typeof value !== "string" ||
						value.length === 0 ||
						value.length > MAX_ANSWER
					)
						throw invalid("Each answer needs one to 500 characters.");
				}
				reply.answers = Object.fromEntries(
					asked.map((q) => [q, given[q] as string]),
				);
			} else if (entry.kind === "form") {
				if (input.answers !== undefined)
					throw invalid("This form takes values, not answers.");
				const display = entry.display;
				const fields = display.type === "form" ? display.fields : [];
				const given = input.content;
				if (!given) throw invalid("Fill in the form.");
				for (const key of Object.keys(given))
					if (!fields.some((f) => f.name === key))
						throw invalid(`${key} is not a field of this form.`);
				for (const field of fields) {
					const value = given[field.name];
					if (value === undefined) {
						if (field.required) throw invalid(`${field.name} is required.`);
						continue;
					}
					checkField(field, value);
				}
				reply.content = { ...given };
			} else if (input.answers !== undefined || input.content !== undefined)
				throw invalid("This dialog takes no answers.");
			if (suggestion) {
				reply.alwaysIndex = suggestion.index;
				if (suggestion.bypass) reply.confirmBypass = true;
			}
		}
		return replyLine(reply);
	}

	#hash(entry: Readonly<InboxEntry>): string | undefined {
		const key = this.#deps.auditKey();
		if (!key) return undefined;
		const { request } = entry;
		const material =
			request.event === "Elicitation"
				? { message: request.message, schema: request.schema }
				: request.input;
		return createHmac("sha256", key)
			.update(JSON.stringify(material))
			.digest("hex")
			.slice(0, 16);
	}

	/**
	 * The owner's answer to one request of a terminal session. Everything after the lookups is one synchronous step:
	 * the state check, the state change and the write to the hook's own connection.
	 */
	answer(
		terminalId: string,
		input: AnswerInput,
		who: { actor?: string | undefined; ip?: string | undefined } = {},
	): { outcome: "delivered" } {
		const entry = this.#inbox.find(terminalId, input.request);
		if (!entry) throw new NeoError("NOT_FOUND", "This request is not open.");
		if (entry.state !== "pending") throw refusal(entry);
		// the arm may have ended (24 h, /clear, a restart) up to one tick before the request was closed
		const live = this.#arms.recordFor(entry.target, entry.request.session);
		if (!live || live.terminalId !== terminalId)
			throw new NeoError("CONFLICT", "neod stopped asking for this session.");
		const suggestion =
			input.alwaysIndex !== undefined
				? entry.suggestions.find((s) => s.index === input.alwaysIndex)
				: undefined;
		const reply = this.#reply(entry, input, suggestion);
		const outcome = this.#inbox.answer(entry.target, entry.request.id, {
			verdict: input.verdict,
			always: alwaysKind(suggestion),
			reply,
			...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
			...(input.deviceLabel !== undefined
				? { deviceLabel: input.deviceLabel }
				: {}),
		});
		const reasons = [
			...entry.classification.reasons,
			...(suggestion ? ["always"] : []),
			...(suggestion?.bypass ? ["bypass"] : []),
		];
		const hash = this.#hash(entry);
		this.#deps.audit({
			action: "claude.approve",
			target: terminalId,
			actor: who.actor,
			ip: who.ip,
			detail: {
				machine: entry.target,
				claudeSession: entry.request.session,
				request: entry.request.id,
				event: entry.request.event,
				tool: entry.request.tool ?? "Elicitation",
				class: entry.classification.class,
				reasons,
				decision: input.verdict,
				always: alwaysKind(suggestion),
				outcome: outcome.ok ? "delivered" : outcome.reason,
				...(input.deviceId !== undefined ? { device: input.deviceId } : {}),
				...(hash !== undefined ? { hash } : {}),
			},
		});
		this.#emit(terminalId);
		if (!outcome.ok) {
			const now = this.#inbox.entry(entry.target, entry.request.id);
			throw now
				? refusal(now)
				: new NeoError("NOT_FOUND", "This request is not open.");
		}
		// a WebFetch the owner allowed makes its host known for the rest of this Claude session
		if (
			input.verdict === "allow" &&
			entry.classification.reasons.includes("new-domain")
		) {
			const url = entry.request.input.url;
			const record = this.#arms.recordFor(entry.target, entry.request.session);
			if (record && typeof url === "string") {
				try {
					const host = new URL(url).hostname.toLowerCase();
					if (host) record.knownHosts.add(host);
				} catch {
					// not a URL: nothing to remember
				}
			}
		}
		return { outcome: "delivered" };
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		for (const off of this.#unsubscribe.values()) off();
		this.#unsubscribe.clear();
		for (const handle of this.#reminders) this.#timers.clearTimeout(handle);
		this.#reminders.clear();
		this.#inbox.stop();
		await this.#arms.stop();
		const listeners = [...this.#listeners.values()];
		this.#listeners.clear();
		for (const pending of listeners) {
			const listener = await pending.catch(() => undefined);
			await listener?.close().catch(() => {});
		}
		const made = this.#madeDir ? this.#dir : undefined;
		this.#dir = undefined;
		const dir = await made?.catch(() => undefined);
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}
