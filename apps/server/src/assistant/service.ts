import {
	type AssistantApproval,
	type AssistantChat,
	type AssistantDataPart,
	type AssistantMessage,
	type AssistantModel,
	type AssistantSettings,
	type AssistantWatchEvent,
	type AttentionItem,
	type AutonomyLevel,
	type ChatState,
	NeoError,
	type RunState,
} from "@neo/shared";
import type { UIMessageChunk } from "ai";
import { checkAccess } from "../access/enforce.js";
import type { AuditEntry } from "../auth/audit.js";
import { OWNER_ID } from "../auth/sessions.js";
import type { Context } from "../context.js";
import type { Db } from "../db/open.js";
import type { ApiKeys } from "./apikey.js";
import {
	type Approvals,
	createApprovals,
	type PendingApproval,
} from "./approvals.js";
import { AttachRefused } from "./attachments/kinds.js";
import { attachmentPart, createUserContent } from "./attachments/model.js";
import type { Attachments } from "./attachments/store.js";
import { toolCaller } from "./caller.js";
import {
	createPreflightGate,
	createShellGate,
	type ShellGate,
} from "./gates.js";
import type { PastedPiece } from "./pasted.js";
import {
	errorDetail,
	type Logger,
	type Registry,
	withoutMemory,
} from "./registry.js";
import type { Runner } from "./runner.js";
import type { Shots } from "./shots.js";
import { createSlot, type Slot, type SlotView } from "./slot.js";
import type { Store, StoredChat, StoredMessage } from "./store.js";
import { createChannel } from "./stream.js";
import {
	startTurn,
	type TurnDeps,
	type TurnHandle,
	type TurnResult,
} from "./turn.js";
import type { Usage } from "./usage.js";

// The Assistant's service (spec 2.4, 4, 7): the chat operations, the run slot, the approvals and the watch stream, over the stores and
// the turn of A1. Everything the routes and the routers do goes through here, so each rule (one run, a waiting run keeps the slot,
// an approval is answered only by the chat it belongs to) is kept in one place.

/** The extra model calls "continue" allows after a run ended at the step limit (spec 2.5). */
export const CONTINUE_STEPS = 30;
const TITLE_CHARS = 60;

/** Who started a run: the owner's session, as the tools act through it. */
export interface RunOwner {
	ownerId: string;
	ip: string;
	/**
	 * Only for the call of an API token (`withExternalOwner`): whether this call is classed `shell` and its token may use the shell.
	 * The shell gate refuses a token call that reaches it from inside a tool unless this is true.
	 */
	shellAllowed?: boolean;
	/**
	 * A context of the owner's session for an in-process call. The session is looked up again each time, so a signed-out or revoked
	 * session ends the tool calls of the run and a login that was renewed counts at once. `session` is null when it is gone.
	 */
	context(): Context;
}

export interface AssistantDeps {
	db: Db;
	store: Store;
	usage: Usage;
	shots: Shots;
	attachments: Attachments;
	runner: Runner;
	registry: Registry;
	settings(): AssistantSettings;
	log: Logger;
	clock(): number;
	/** Told after a step was stored: what was deleted while it was made is taken from it then. */
	stepStored?: () => void;
	/** Told before a chat goes, so that what was drawn from it goes with it. Throws to keep the chat. */
	chatRemoved?: (chatId: string) => void;
	/** Writes an audit row (`writeAudit` of the app's database). */
	audit(entry: AuditEntry): void;
	/**
	 * A new router caller of a run's owner, for the chat's tools: the session is looked up again, and the context says the call comes
	 * from the Assistant (`assistant: { chatId }`, so the routers audit it as such). The service puts `toolCaller` in front of it.
	 */
	caller(owner: RunOwner, chatId: string): object;
	/** How often a run looks whether the session it runs in has ended (a logout or a revoked session stops it). */
	sessionPollMs?: number;
	/** Whether an Anthropic key is set. A run without one is refused before anything is stored. */
	hasKey(): boolean;
	/** The stored Anthropic key: status, set, remove, test. Only the owner's tRPC procedures reach it (`apikey-router.ts`). */
	keys: ApiKeys;
	/** For tests: how long a stop waits for a tool that ignores its signal. */
	stopGraceMs?: number;
}

export interface StartRunInput {
	chatId: string;
	text?: string;
	/** What of `text` was pasted or dropped; absent: the client did not say (`pasted.ts`). */
	pasted?: PastedPiece[];
	/** The message the new one answers; omitted: the chat's leaf. With neither text nor files, the run answers `parentId` again. */
	parentId?: string | null;
	attachmentIds?: string[];
	owner: RunOwner;
}

export type StartRunResult =
	| {
			ok: true;
			runId: string;
			/** What the browser reads; ends when the turn is stored. */
			stream: ReadableStream<UIMessageChunk>;
			done: Promise<TurnResult>;
			/** The browser left; the run goes on. */
			detach(): void;
	  }
	| {
			ok: false;
			status: 400 | 404 | 409 | 412 | 502;
			/** What the page switches on (see `SendRefusal`). */
			code: SendRefusal;
			error: string;
	  };

/**
 * Why a send was refused, the `error.code` of the chat stream route's JSON body (with `unauthorized`, `forbidden`, `csrf`, `invalid`
 * and `not_enabled`, which the route itself decides).
 */
export type SendRefusal =
	| "not_found"
	| "no_key"
	| "slot_busy"
	| "chat_busy"
	| "run_stopping"
	| "bad_attachment"
	| "invalid"
	| "conflict"
	| "could_not_start";

/** A refusal that carries its code to the route (a `NeoError` alone says only `INVALID`). */
class SendRefused extends NeoError {
	constructor(
		code: ConstructorParameters<typeof NeoError>[0],
		message: string,
		readonly refusal: SendRefusal,
	) {
		super(code, message);
	}
}

export const BUSY_TEXT = "Another chat is running. Open it or stop it first.";
export const ANSWERING_TEXT = "This chat is already answering.";
export const STOPPING_TEXT = "A run is still stopping. Try again in a moment.";
export const NO_KEY_TEXT =
	"No Anthropic API key is set. Add one in the Assistant settings.";

export const toChat = (row: StoredChat): AssistantChat => ({
	id: row.id,
	title: row.title,
	model: row.model as AssistantModel,
	level: row.level as AutonomyLevel,
	state: row.state as ChatState,
	costMicros: row.costMicros,
	needsYou: row.needsYou,
	grantedMachines: row.grantedMachines,
	webGranted: row.webGranted,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
});

const toMessage = (row: StoredMessage): AssistantMessage => ({
	id: row.id,
	chatId: row.chatId,
	parentId: row.parentId,
	role: row.role,
	content: row.content,
	status: row.status,
	runId: row.runId,
	createdAt: row.createdAt,
});

/** What `chats.get` and `chats.export` answer. */
export interface ChatDetail {
	chat: AssistantChat;
	/** The current branch, system notes included (the page hides them). */
	messages: AssistantMessage[];
	/** The cards that wait for the owner in this chat, with the exact input: a reload draws them from here. */
	approvals: AssistantApproval[];
	/** The machine this chat's running run drives; null when it is not running or has chosen none. */
	machine: string | null;
	/** The tokens of the chat's last request with its answer; null before the first. */
	context: number | null;
}

/** The run that holds the slot, with what the service keeps about it. */
interface ActiveRun {
	chatId: string;
	owner: RunOwner;
	runId: string | null;
	channel: ReturnType<typeof createChannel>;
	/** The owner took over: input tools are refused at once, the run holds at its next step boundary. */
	pauseRequested: boolean;
	/** Set while the run waits at the step boundary; calling it lets the run go on. */
	release?: () => void;
	/** The run's own session ended (a logout, a revoked session) and the run was stopped for it. */
	signedOut: boolean;
	/** Looks whether the run's session is still there, while the run holds the slot. */
	sessionWatch?: ReturnType<typeof setInterval>;
	/** The machine of each screenshot the run took, for the step parts. */
	shotMachine: Map<string, string>;
	/** The machine the run's tools act on (`machine_use`, or the machine of a console action), for the watch and `chats.get`. */
	machine?: string;
	/** The turn's listener for the chat's level (a switch to Ask ends the run's web grant at once). Dies with the run. */
	levelListener?: (level: AutonomyLevel) => void;
	/** The last thing the Assistant did in a console, until a step part takes it. */
	lastAction?: Extract<
		AssistantDataPart,
		{ type: "data-console-action" }
	>["data"];
}

/** Whether a run acts for the owner's own sign-in: not an API token's, not a guest's, not one that has ended. */
function ownRun(owner: RunOwner): boolean {
	const { session, apiToken } = owner.context();
	return (
		session !== null &&
		session.tokenId === undefined &&
		session.ownerId === OWNER_ID &&
		apiToken === undefined
	);
}

export function createService(deps: AssistantDeps) {
	const { store, usage, shots, attachments, registry, log } = deps;
	const listeners = new Set<(event: AssistantWatchEvent) => void>();
	let active: ActiveRun | null = null;

	/** Who wants to know that the Home attention list may have changed (the attention watch re-reads at once). */
	const attentionListeners = new Set<() => void>();
	/** The items as they were when a listener was last told (or added); `publish` compares against it. */
	let attentionKey = "";
	const ATTENTION_EVENTS: ReadonlySet<AssistantWatchEvent["type"]> = new Set([
		"chat",
		"chat-removed",
		"approval",
	]);

	const publish = (event: AssistantWatchEvent) => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch (error) {
				log("a watcher failed", errorDetail(error));
			}
		}
		if (ATTENTION_EVENTS.has(event.type) && attentionChanged())
			for (const listener of [...attentionListeners]) {
				try {
					listener();
				} catch (error) {
					log("an attention listener failed", errorDetail(error));
				}
			}
	};
	/**
	 * Whether the Assistant's attention items differ from the last time this was asked. Every step and cost update publishes the
	 * chat, and each wake of the attention watch costs a libvirt and a Docker call, so the watch is woken only by a real change:
	 * a needs-you chat that came or went, or whose title, detail or link changed.
	 */
	const attentionChanged = (): boolean => {
		if (attentionListeners.size === 0) return false;
		const key = JSON.stringify(attention());
		if (key === attentionKey) return false;
		attentionKey = key;
		return true;
	};
	const publishChat = (chatId: string) => {
		const row = store.getChat(chatId);
		if (row) publish({ type: "chat", chat: toChat(row) });
	};
	const slotEvent = (view: SlotView | null): AssistantWatchEvent => ({
		type: "slot",
		owner: view?.chatId ?? null,
		state: view?.state ?? "idle",
	});

	/** One audit row. A write that fails is logged and never stops what the owner asked (Stop above all). */
	const safeAudit = (entry: AuditEntry) => {
		try {
			deps.audit(entry);
		} catch (error) {
			log("an audit row could not be written", errorDetail(error));
		}
	};
	const ownerAudit = (
		owner: RunOwner,
		action: string,
		target: string | undefined,
	) =>
		safeAudit({
			actor: owner.ownerId,
			action,
			...(target !== undefined && { target }),
			ip: owner.ip,
		});

	const slot: Slot = createSlot((view) => {
		publish(slotEvent(view));
		// A stop is kept in the run row as it is asked for, whichever phase the turn is in.
		if (view?.state === "stopping" && view.runId) {
			store.updateRun(view.runId, { state: "stopping" });
			store.setChatState(view.chatId, "stopping");
			active?.channel.push(runStatePart(view.chatId, "stopping"));
		}
		if (view) publishChat(view.chatId);
	});

	const runStatePart = (
		chatId: string,
		state: RunState,
	): AssistantDataPart => ({
		type: "data-run-state",
		data: { chatId, state },
	});

	/** Moves the run to a state the service decides (paused, waiting for a sign-in, running again): row, slot, stream and watchers. */
	const setRunState = (run: ActiveRun, state: RunState) => {
		if (slot.current()?.state === "stopping") return;
		if (run.runId) store.updateRun(run.runId, { state });
		store.setChatState(run.chatId, state);
		slot.setState(run.chatId, state);
		run.channel.push(runStatePart(run.chatId, state));
		publishChat(run.chatId);
	};

	/** The card's data: the exact input and the machine go with it (the watch and `chats.get` need the owner's session). */
	const approvalInfo = (pending: PendingApproval): AssistantApproval => ({
		chatId: pending.chatId,
		approvalId: pending.approvalId,
		tool: pending.tool,
		summary: pending.summary,
		risk: pending.risk,
		...(pending.machine !== undefined && { machine: pending.machine }),
		input: pending.input === undefined ? null : pending.input,
		...(pending.card && { card: pending.card }),
	});
	const approvalPart = (
		pending: PendingApproval,
		state: "pending" | "allowed" | "denied" | "ended",
	): AssistantDataPart => ({
		type: "data-approval",
		id: pending.approvalId,
		data: { chatId: pending.chatId, approvalId: pending.approvalId, state },
	});

	const approvals: Approvals = createApprovals({
		asked(pending) {
			store.setNeedsYou(pending.chatId, true);
			if (active?.chatId === pending.chatId)
				active.channel.push(approvalPart(pending, "pending"));
			publishChat(pending.chatId);
			publish({ type: "approval", ...approvalInfo(pending) });
		},
		closed(pending, answer) {
			store.setNeedsYou(pending.chatId, false);
			if (active?.chatId === pending.chatId)
				active.channel.push(
					approvalPart(
						pending,
						answer === "allow"
							? "allowed"
							: answer === "deny"
								? "denied"
								: "ended",
					),
				);
			publish({
				type: "approval-closed",
				chatId: pending.chatId,
				approvalId: pending.approvalId,
				answer,
			});
			publishChat(pending.chatId);
		},
	});

	// The calls of API tokens (`withExternalOwner`): one entry per call, under the call's own chat id (`token:<id>:<call>`), which is never a chat.
	const externalOwners = new Map<string, RunOwner>();
	const ownerOf = (chatId: string): RunOwner | undefined =>
		externalOwners.get(chatId) ??
		(active?.chatId === chatId ? active.owner : undefined);
	const gateDeps = {
		owner: ownerOf,
		external: (chatId: string) => externalOwners.has(chatId),
	};
	/** The terminal's rules (transport, a live session): before every `control` or `shell` call, and for the host shell. */
	const shellGate: ShellGate = createShellGate(gateDeps);
	/** The same rules without the shell check, for the turn and the MCP adapter only: it is never in the tools' deps. */
	const preflightGate: ShellGate = createPreflightGate(gateDeps);

	const waitingOn = (chatId: string): "approval" | undefined =>
		approvals.pendingOf(chatId) ? "approval" : undefined;

	const attention = (): AttentionItem[] =>
		store
			.listChats()
			.filter((chat) => chat.needsYou)
			.map((chat): AttentionItem => {
				const waiting = waitingOn(chat.id);
				const detail =
					waiting === "approval"
						? "The Assistant waits for your answer."
						: chat.state === "idle" &&
								store.lastRun(chat.id)?.state === "failed"
							? "A run failed."
							: "The Assistant has an answer for you.";
				return {
					id: `assistant-needs-you:${chat.id}`,
					level: "warn",
					title: chat.title
						? `Assistant: ${chat.title}`
						: "The Assistant needs you",
					detail,
					href: `/assistant/${chat.id}`,
				};
			});

	/** The run drives another machine: the watchers are told (a page that connects later is told first thing). */
	function setMachine(run: ActiveRun, machine: string | undefined): void {
		if (run.machine === machine) return;
		run.machine = machine;
		publish({
			type: "machine",
			chatId: run.chatId,
			machine: machine ?? null,
		});
	}

	/** The step part of the page for a stored step: the screenshot it took and the place of the Assistant's last action. */
	function stepPart(
		run: ActiveRun,
		stepNo: number,
		content: StoredMessage["content"],
	): AssistantDataPart | undefined {
		let shotId: string | null = null;
		for (const part of content) {
			if (!part.type.startsWith("tool-")) continue;
			const output = part.output as { shotIds?: unknown } | undefined;
			const ids = Array.isArray(output?.shotIds) ? output.shotIds : [];
			for (const id of ids) if (typeof id === "string") shotId = id;
		}
		const action = run.lastAction;
		run.lastAction = undefined;
		if (!shotId && !action) return undefined;
		const machine =
			(shotId ? run.shotMachine.get(shotId) : undefined) ?? action?.machine;
		if (!machine) return undefined;
		return {
			type: "data-step",
			data: {
				stepNo,
				machine,
				shotId,
				x: action?.x ?? null,
				y: action?.y ?? null,
				label: action?.label ?? "",
			},
		};
	}

	/**
	 * Stops a run whose own session has ended (a logout, a revoked session): the model must not go on spending money in a session that
	 * is gone, and the tools would all be refused anyway. The reason is kept in the audit log (`assistant.run.stop signed-out`).
	 */
	function endIfSignedOut(run: ActiveRun): void {
		if (active !== run || run.signedOut) return;
		let ended: boolean;
		try {
			ended = run.owner.context().session === null;
		} catch (error) {
			log("the session of a run could not be looked at", errorDetail(error));
			return;
		}
		if (!ended) return;
		run.signedOut = true;
		log("the session of a run ended, so the run is stopped", {
			chatId: run.chatId,
		});
		safeAudit({
			actor: "assistant",
			action: "assistant.run.stop signed-out",
			target: run.chatId,
		});
		slot.stop(run.chatId);
	}

	function turnDepsFor(run: ActiveRun): TurnDeps {
		const emit = (chatId: string, part: AssistantDataPart) => {
			if (part.type === "data-console-action") {
				run.lastAction = part.data;
				setMachine(run, part.data.machine);
			}
			run.channel.push(part);
			if (part.type === "data-cost") {
				publish({
					type: "cost",
					chatId,
					costMicros: part.data.costMicros,
					monthMicros: part.data.monthMicros,
					contextTokens: part.data.contextTokens,
				});
				publishChat(chatId);
			}
		};
		return {
			store,
			usage,
			// The machine of each screenshot is kept for the step parts.
			shots: {
				...shots,
				save: async (png, meta) => {
					const saved = await shots.save(png, meta);
					run.shotMachine.set(saved.id, meta.machine);
					return saved;
				},
			},
			runner: deps.runner,
			// Memory is for the owner's own sign-in: a run of anyone else has none of its tools
			registry: ownRun(run.owner) ? registry : withoutMemory(registry),
			ownersRun: ownRun(run.owner),
			settings: () => deps.settings(),
			log,
			caller: ({ chatId }) =>
				toolCaller({
					make: () => {
						// A session that ended stops the run now, not at the next poll.
						endIfSignedOut(run);
						return deps.caller(run.owner, chatId);
					},
				}),
			// A tool that reaches a service or a driver itself: the policy of the network the run started on.
			access: (_chatId, apps, kind) => {
				endIfSignedOut(run);
				checkAccess(run.owner.context(), apps, kind);
			},
			// The gate of the `control` and `shell` classes: the transport rule and a live session, audited.
			preflight: ({ chatId, signal }) => preflightGate({ chatId, signal }),
			// The turn's row for every tool call, and a tool's own: actor `assistant`, never the chat's text or a tool's input.
			audit: (chatId, action, target) =>
				deps.audit({ actor: "assistant", action, target: target ?? chatId }),
			ownerControls: (chatId) =>
				active?.chatId === chatId && active.pauseRequested,
			emit,
			askOwner: (request, signal) => approvals.ask(request, signal),
			onState: ({ chatId, state }) => {
				slot.setState(chatId, state);
				run.channel.push(runStatePart(chatId, state));
				publishChat(chatId);
			},
			// The step part is stored with the step (a reload and another tab rebuild the screenshot cards from it) and then streamed.
			stepParts: ({ stepNo, parts }) => {
				const part = stepPart(run, stepNo, parts);
				return part ? [part] : [];
			},
			onMachine: (_chatId, machine) => setMachine(run, machine),
			onLevelChange: (_chatId, listener) => {
				run.levelListener = listener;
			},
			onStep: ({ chatId, message }) => {
				const part = message.content.find((item) => item.type === "data-step");
				if (part) run.channel.push(part as unknown as AssistantDataPart);
				deps.stepStored?.();
				publishChat(chatId);
			},
			userContent: createUserContent(attachments),
			stepBoundary: async () => {
				if (active !== run || !run.pauseRequested) return;
				if (slot.current()?.state === "stopping") return;
				setRunState(run, "paused");
				await new Promise<void>((resolve) => {
					run.release = resolve;
				});
				run.release = undefined;
				if (active === run) setRunState(run, "running");
			},
		};
	}

	/**
	 * What follows a turn: the slot is freed, the owner is told what needs them, the browser's stream ends. The order matters: the
	 * stream ends last, after everything is stored, so the page reloading the chat finds it complete.
	 */
	function finalize(run: ActiveRun, result: TurnResult) {
		approvals.endRun(result.runId);
		clearInterval(run.sessionWatch);
		const attached = run.channel.attached();
		// A failed run always needs the owner; a finished one only when nobody watched it end; a stopped one never.
		const needs =
			result.status === "failed"
				? true
				: result.status === "complete"
					? !attached
					: false;
		store.setNeedsYou(run.chatId, needs);
		// The run no longer drives a machine (the stored step parts say which one it was).
		setMachine(run, undefined);
		if (active === run) active = null;
		slot.release(run.chatId);
		publishChat(run.chatId);
		run.channel.close(
			result.reason === "store-error" ? result.error : undefined,
		);
	}

	/**
	 * Claims the slot, runs `begin` (which stores what the run starts from and starts the turn), and wires the run. Every refusal
	 * frees the slot again. `browser` says whether a browser reads the stream.
	 */
	async function launch(
		chatId: string,
		owner: RunOwner,
		browser: boolean,
		begin: (deps: TurnDeps) => Promise<TurnHandle>,
	): Promise<StartRunResult> {
		const claim = slot.claim(chatId);
		if (!claim.ok) {
			const [code, text]: [SendRefusal, string] =
				claim.reason === "stopping"
					? ["run_stopping", STOPPING_TEXT]
					: claim.reason === "answering"
						? ["chat_busy", ANSWERING_TEXT]
						: ["slot_busy", BUSY_TEXT];
			return { ok: false, status: 409, code, error: text };
		}
		const run: ActiveRun = {
			chatId,
			owner,
			runId: null,
			channel: createChannel({ attached: browser }),
			pauseRequested: false,
			signedOut: false,
			shotMachine: new Map(),
		};
		active = run;
		let turn: TurnHandle | undefined;
		try {
			turn = await begin(turnDepsFor(run));
		} catch (error) {
			if (error instanceof NeoError && error.code !== "INTERNAL") {
				slot.release(chatId);
				active = null;
				run.channel.close();
				return {
					ok: false,
					status:
						error.code === "NOT_FOUND"
							? 404
							: error.code === "INVALID"
								? 400
								: 409,
					code:
						error instanceof SendRefused
							? error.refusal
							: error.code === "NOT_FOUND"
								? "not_found"
								: error.code === "INVALID"
									? "invalid"
									: "conflict",
					error: error.message,
				};
			}
			log("a run could not start", errorDetail(error));
			slot.release(chatId);
			active = null;
			store.setChatState(chatId, "idle");
			run.channel.close();
			return {
				ok: false,
				status: 502,
				code: "could_not_start",
				error: "The Assistant could not start a run.",
			};
		}
		const started = turn;
		run.runId = started.runId;
		run.release = undefined;
		// Stop is carried out from here on, also one that came while the turn started (hooks and context providers run first).
		slot.start(chatId, started.runId, {
			stop: () => {
				started.stop();
				run.release?.();
			},
			done: started.done,
		});
		// A logout or a revoked session ends the run, whatever it is doing (a model call, a wait for an answer or a sign-in).
		run.sessionWatch = setInterval(
			() => endIfSignedOut(run),
			deps.sessionPollMs ?? 2_000,
		);
		run.sessionWatch.unref?.();
		void run.channel.pump(started.uiStream);
		void started.done.then((result) => finalize(run, result));
		return {
			ok: true,
			runId: started.runId,
			stream: run.channel.stream,
			done: started.done,
			detach: () => run.channel.detach(),
		};
	}

	/** The new owner's message under `parentId` with its files, or the message to answer again. Throws a `NeoError` for a refusal. */
	function storeMessage(input: StartRunInput, chat: StoredChat): string {
		const files = [...new Set(input.attachmentIds ?? [])];
		const parentId =
			input.parentId === undefined ? chat.leafId : input.parentId;
		const parent = parentId ? store.getMessage(chat.id, parentId) : undefined;
		if (parentId && !parent)
			throw new NeoError("NOT_FOUND", "No such message in this chat.");
		if (input.text === undefined && files.length === 0) {
			// Answer the owner's message again.
			if (parent?.role !== "user")
				throw new NeoError(
					"INVALID",
					"Only the owner's message can be answered again.",
				);
			return parent.id;
		}
		const found = files.map((id) => attachments.get(id));
		if (
			found.some(
				(file) => !file || file.chatId !== chat.id || file.messageId !== null,
			)
		)
			throw new SendRefused(
				"INVALID",
				"That file is not waiting for this message.",
				"bad_attachment",
			);
		const content = [
			...(input.text !== undefined
				? [
						{
							type: "text",
							text: input.text,
							...(input.pasted && { pasted: input.pasted }),
						},
					]
				: []),
			...found.flatMap((file) => (file ? [attachmentPart(file)] : [])),
		];
		// All of this is synchronous: no other request can take the files between the check above and their binding.
		const stored = store.append(chat.id, parentId ?? null, {
			role: "user",
			content,
		});
		try {
			attachments.bind(deps.db, files, chat.id, stored.id);
		} catch (error) {
			if (error instanceof AttachRefused)
				throw new SendRefused("INVALID", error.message, "bad_attachment");
			throw error;
		}
		if (!chat.title) {
			const title = (input.text ?? found[0]?.name ?? "")
				.replace(/\s+/g, " ")
				.slice(0, TITLE_CHARS);
			store.setTitle(chat.id, title);
		}
		return stored.id;
	}

	/** The chat, its branch, and what the page needs to draw a run in progress after a reload: the open cards, the sign-in wait, the machine. */
	const detailOf = (chatId: string): ChatDetail => {
		const fresh = need(chatId);
		const messages = fresh.leafId ? store.path(chatId, fresh.leafId) : [];
		const run = active?.chatId === chatId ? active : undefined;
		return {
			chat: toChat(fresh),
			messages: messages.map(toMessage),
			approvals: approvals
				.pending()
				.filter((pending) => pending.chatId === chatId)
				.map(approvalInfo),
			machine: run?.machine ?? null,
			context: usage.contextTokens(chatId),
		};
	};

	const need = (chatId: string): StoredChat => {
		const chat = store.getChat(chatId);
		if (!chat) throw new NeoError("NOT_FOUND", "No such chat.");
		return chat;
	};

	return {
		slot,
		approvals,

		/** The owner of the run that holds this chat's slot. */
		ownerOf,

		/**
		 * The terminal's two rules for the tools that act like a shell (transport, a live session). The turn applies it before
		 * every `control` and `shell` call; a tool module (the host shell) is given it in its deps and may call it again, which costs
		 * nothing while the login is recent.
		 */
		shellGate,

		/**
		 * The same rules without the shell check of a token call, for the callers that apply them before a tool runs (the turn, the MCP
		 * adapter). It is not given to the tools (`wiring.ts` hands them `shellGate` only), so a tool cannot skip that check.
		 */
		preflightGate,

		/**
		 * Runs `fn` (one call of an API token) while the gates' owner of `chatId` is `owner`, and removes it afterwards, also when `fn` throws.
		 * `chatId` is the call's own id, never a chat's. The owner of such a call is never asked to sign in again by the panel: the gates
		 * refuse a stale login with a sentence instead of waiting (`TOKEN_SIGN_IN_MESSAGE`). A second call with the same id is a bug.
		 */
		async withExternalOwner<T>(
			chatId: string,
			owner: RunOwner,
			fn: () => Promise<T>,
		): Promise<T> {
			if (externalOwners.has(chatId))
				throw new Error(`an external owner is already set for ${chatId}`);
			externalOwners.set(chatId, owner);
			try {
				return await fn();
			} finally {
				externalOwners.delete(chatId);
			}
		},

		/**
		 * A machine was deleted: every chat's "allow for this chat" for that name is dropped, so a machine made later with the same name
		 * starts as an unknown one. (A machine's name never changes; renaming sets its title only.)
		 */
		machineDeleted(name: string): void {
			for (const chat of store.listChats()) {
				if (!chat.grantedMachines.includes(name)) continue;
				store.revokeMachine(chat.id, name);
				publishChat(chat.id);
			}
		},

		// ---- chats ----

		listChats: (): AssistantChat[] => store.listChats().map(toChat),

		/**
		 * The chat with the messages of its current branch. Opening a chat is seeing it: "needs you" clears unless an approval or a
		 * sign-in is still waited for.
		 */
		getChat(chatId: string): ChatDetail {
			const row = need(chatId);
			if (row.needsYou && !waitingOn(chatId)) {
				store.setNeedsYou(chatId, false);
				publishChat(chatId);
			}
			return detailOf(chatId);
		},

		/**
		 * The same read for an export: it does not count as seeing the chat, so "needs you", the Dock badge and the Home items stay as
		 * they were, and no watcher is told.
		 */
		exportChat(chatId: string): ChatDetail {
			need(chatId);
			return detailOf(chatId);
		},

		createChat(input: {
			model?: AssistantModel;
			level?: AutonomyLevel;
		}): AssistantChat {
			const settings = deps.settings();
			const row = store.createChat({
				model: input.model ?? settings.defaultModel,
				level: input.level ?? settings.defaultLevel,
			});
			publishChat(row.id);
			return toChat(row);
		},

		/** Deletes a chat with its messages, runs, screenshots and files. A chat that holds the slot is refused. */
		async removeChat(chatId: string): Promise<void> {
			need(chatId);
			if (slot.holds(chatId))
				throw new NeoError("CONFLICT", "This chat is running. Stop it first.");
			// first: what cannot be noted down as deleted keeps its chat
			deps.chatRemoved?.(chatId);
			await shots.removeChat(chatId);
			await attachments.removeFilesOf(chatId);
			store.deleteChat(chatId);
			// again: a drawing that ended while the files went found the chat and may have stored a fact
			deps.chatRemoved?.(chatId);
			// The row leaves every open page's rail (a created or changed chat is a `chat` event).
			publish({ type: "chat-removed", chatId });
		},

		setModel(chatId: string, model: AssistantModel): AssistantChat {
			need(chatId);
			store.setModel(chatId, model);
			publishChat(chatId);
			return toChat(need(chatId));
		},

		setLevel(
			chatId: string,
			level: AutonomyLevel,
			owner: RunOwner,
		): AssistantChat {
			need(chatId);
			store.setLevel(chatId, level);
			if (active?.chatId === chatId) active.levelListener?.(level);
			ownerAudit(owner, `assistant.level ${level}`, chatId);
			publishChat(chatId);
			return toChat(need(chatId));
		},

		/** "Allow for this chat" taken back for one machine. */
		revokeGrant(
			chatId: string,
			machine: string,
			owner: RunOwner,
		): AssistantChat {
			need(chatId);
			store.revokeMachine(chatId, machine);
			ownerAudit(owner, "assistant.grant.revoke", machine);
			publishChat(chatId);
			return toChat(need(chatId));
		},

		/** "Allow for this conversation" taken back for web access. A run that was allowed once keeps its grant until it ends. */
		revokeWeb(chatId: string, owner: RunOwner): AssistantChat {
			need(chatId);
			store.setWebGranted(chatId, false);
			ownerAudit(owner, "assistant.web.revoke", chatId);
			publishChat(chatId);
			return toChat(need(chatId));
		},

		// ---- runs ----

		async startRun(input: StartRunInput): Promise<StartRunResult> {
			const chat = store.getChat(input.chatId);
			if (!chat)
				return {
					ok: false,
					status: 404,
					code: "not_found",
					error: "No such chat.",
				};
			if (!deps.hasKey())
				return {
					ok: false,
					status: 412,
					code: "no_key",
					error: NO_KEY_TEXT,
				};
			const result = await launch(
				input.chatId,
				input.owner,
				true,
				async (turnDeps) => {
					// Read after the claim: no other run can end on this chat between this read and the message under its leaf.
					const fresh = need(input.chatId);
					const leafId = storeMessage(input, fresh);
					store.setNeedsYou(input.chatId, false);
					return startTurn(turnDeps, input.chatId, leafId, {
						stopGraceMs: deps.stopGraceMs,
					});
				},
			);
			if (result.ok)
				ownerAudit(input.owner, "assistant.run.start", input.chatId);
			return result;
		},

		/** After a run ended at the step limit: 30 more model calls on the same chat. */
		async continueRun(
			chatId: string,
			owner: RunOwner,
		): Promise<{ runId: string }> {
			need(chatId);
			if (!deps.hasKey()) throw new NeoError("UNAVAILABLE", NO_KEY_TEXT);
			const result = await launch(chatId, owner, false, async (turnDeps) => {
				const chat = need(chatId);
				const leaf = chat.leafId
					? store.getMessage(chatId, chat.leafId)
					: undefined;
				const stopped = leaf?.content.some(
					(part) => part.type === "data-step-limit",
				);
				if (leaf?.role !== "assistant" || !stopped)
					throw new NeoError("CONFLICT", "There is nothing to continue.");
				store.setNeedsYou(chatId, false);
				return startTurn(turnDeps, chatId, leaf.id, {
					extraSteps: CONTINUE_STEPS,
					stopGraceMs: deps.stopGraceMs,
				});
			});
			if (!result.ok) {
				throw new NeoError(
					result.status === 404
						? "NOT_FOUND"
						: result.status === 502
							? "UNAVAILABLE"
							: "CONFLICT",
					result.error,
				);
			}
			ownerAudit(owner, "assistant.run.continue", chatId);
			return { runId: result.runId };
		},

		/** Stop in every phase. False when the chat holds no run. */
		stop(chatId: string, owner: RunOwner): boolean {
			need(chatId);
			const stopped = slot.stop(chatId);
			if (stopped) ownerAudit(owner, "assistant.run.stop", chatId);
			return stopped;
		},

		/** Take over: input tools are refused at once, the run holds at its next step boundary and the state becomes `paused`. */
		pause(chatId: string, owner: RunOwner): void {
			need(chatId);
			const run = active;
			if (!run || run.chatId !== chatId || !slot.holds(chatId))
				throw new NeoError("CONFLICT", "This chat is not running.");
			if (slot.current()?.state === "stopping")
				throw new NeoError("CONFLICT", STOPPING_TEXT);
			if (run.pauseRequested) return;
			run.pauseRequested = true;
			ownerAudit(owner, "assistant.run.pause", chatId);
			publishChat(chatId);
		},

		/** Hand back: the run goes on from where it holds. */
		resume(chatId: string, owner: RunOwner): void {
			need(chatId);
			const run = active;
			if (!run || run.chatId !== chatId || !run.pauseRequested) return;
			run.pauseRequested = false;
			ownerAudit(owner, "assistant.run.resume", chatId);
			run.release?.();
			publishChat(chatId);
		},

		/**
		 * The owner's answer to the call a card was shown for. Taken only for an approval of this chat that the run still waits on;
		 * another chat's approval id, or one that is no longer open, is refused with one sentence. "Allow for this chat" is for a call
		 * on a machine (the control class) and is stored before the call goes on, so the next call of the run sees it.
		 */
		approve(
			input: {
				chatId: string;
				approvalId: string;
				decision: "allow" | "deny";
				grantMachine?: boolean;
				/** "Allow for this conversation" for web access: only for an allowed `web_access` call, and only in Normal. */
				grantWeb?: boolean;
			},
			owner: RunOwner,
		): void {
			const pending: PendingApproval | undefined = approvals
				.pending()
				.find((item) => item.approvalId === input.approvalId);
			const current = slot.current();
			if (
				!pending ||
				pending.chatId !== input.chatId ||
				current?.chatId !== input.chatId ||
				current.runId !== pending.runId
			)
				throw new NeoError("NOT_FOUND", "That question is no longer open.");
			if (input.grantMachine) {
				if (input.decision !== "allow")
					throw new NeoError("INVALID", "Only an allowed call can be granted.");
				if (pending.risk !== "control" || !pending.machine)
					throw new NeoError(
						"INVALID",
						"This call cannot be allowed for the whole chat.",
					);
				store.grantMachine(input.chatId, pending.machine);
				ownerAudit(
					owner,
					`assistant.grant chat ${input.chatId}`,
					pending.machine,
				);
			}
			if (input.grantWeb) {
				if (input.decision !== "allow")
					throw new NeoError("INVALID", "Only an allowed call can be granted.");
				if (pending.risk !== "web" || need(input.chatId).level !== "normal")
					throw new NeoError(
						"INVALID",
						"Web access cannot be allowed for the whole conversation here.",
					);
				store.setWebGranted(input.chatId, true);
			}
			if (pending.risk === "web" && input.decision === "allow")
				ownerAudit(
					owner,
					`assistant.web.grant ${input.grantWeb ? "conversation" : "once"}`,
					input.chatId,
				);
			approvals.answer(
				input.chatId,
				input.approvalId,
				input.decision,
				input.grantWeb === true,
			);
			ownerAudit(
				owner,
				`assistant.${input.decision === "allow" ? "approve" : "deny"} ${pending.tool}`,
				input.chatId,
			);
			if (input.grantWeb) publishChat(input.chatId);
		},

		// ---- what the page watches ----

		/** The slot and the open approvals first (a page that connects late needs them), then every change. */
		watch(listener: (event: AssistantWatchEvent) => void): () => void {
			listeners.add(listener);
			listener(slotEvent(slot.current()));
			// The machine the run drives, so the console of a page that connects mid-run knows it.
			if (active?.machine)
				listener({
					type: "machine",
					chatId: active.chatId,
					machine: active.machine,
				});
			for (const pending of approvals.pending())
				listener({ type: "approval", ...approvalInfo(pending) });
			return () => listeners.delete(listener);
		},

		/** Called when the Home attention list may have changed (a chat changed or went, a card opened). Returns the way to stop. */
		onAttentionChange(listener: () => void): () => void {
			// The first listener starts from the items as they are now (nothing was compared while nobody listened).
			if (attentionListeners.size === 0)
				attentionKey = JSON.stringify(attention());
			attentionListeners.add(listener);
			return () => attentionListeners.delete(listener);
		},

		/** One item per chat that needs the owner (spec 2.6). */
		attention,

		monthMicros: () => usage.monthMicros(),
		settings: (): AssistantSettings => deps.settings(),
		hasKey: (): boolean => deps.hasKey(),
		keys: deps.keys,

		/** Stops the run and waits for it to be stored (the server shuts down). */
		stopAll: (waitMs?: number) => slot.stopAll(waitMs),

		/** The chat that has a run, if one has. */
		activeChat: () => slot.current()?.chatId ?? null,
	};
}

export type AssistantService = ReturnType<typeof createService>;
