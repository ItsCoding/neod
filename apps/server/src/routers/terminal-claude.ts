import {
	ClaudeArmState,
	ClaudeCancelInput,
	ClaudeCloseInput,
	ClaudeCloseResult,
	ClaudeFullInput,
	ClaudeHistoryInput,
	ClaudeImageInput,
	ClaudeLaneInput,
	ClaudePeek,
	ClaudeProbe,
	ClaudeSendInput,
	NeoError,
	type NeoErrorCode,
	SessionIdInput,
} from "@neo/shared";
import { auditActor } from "../auth/audit.js";
import type { SendContext } from "../claude-view/bridge/audit.js";
import {
	ClaudeSendRefused,
	type SendRefusal,
	type SendTarget,
} from "../claude-view/bridge/sender.js";
import type { ClaudeViewService } from "../claude-view/service.js";
import type { Context } from "../context.js";
import { consumeConfirmation, requirePanelSession, router } from "../trpc.js";
import { changes } from "./changes.js";
import {
	claudeAudit as audit,
	checked,
	claudeProcedure,
} from "./claude-procedure.js";
import { terminalClaudeApprovalsRouter } from "./terminal-claude-approvals.js";
import { terminalClaudePluginRouter } from "./terminal-claude-plugin.js";
import { targetsOf } from "./terminal-targets.js";

export { claudeProcedure };

// The chat view of a terminal session that runs Claude Code. A transcript gathers every secret of a session, so these calls are
// judged like `terminal.history` (the terminal app of the session's target at level `change`, the terminal transport rule) and,
// beyond that, only the panel may make them: never an API token, never an Assistant run. The audit rows say which session and
// which machine, never what was said.

/** A chat the owner closes and opens again (the toggle, a sleeping phone) is one opened chat: a row per five minutes at most. */
const REOPEN_MS = 5 * 60_000;
const recentViews = new WeakMap<object, Map<string, number>>();

function viewAudited(ctx: Context, key: string): boolean {
	let seen = recentViews.get(ctx.deps.db);
	if (!seen) {
		seen = new Map();
		recentViews.set(ctx.deps.db, seen);
	}
	const now = ctx.deps.clock();
	for (const [other, at] of seen) if (now - at > REOPEN_MS) seen.delete(other);
	const known = seen.has(key);
	seen.set(key, known ? (seen.get(key) as number) : now);
	return known;
}

/** A refused press is audited, but the same refusal of the same session only once a minute (a held-down key is not a log of its own). */
const REFUSAL_MS = 60_000;
const recentRefusals = new WeakMap<object, Map<string, number>>();

function refusalAudited(ctx: Context, key: string): boolean {
	let seen = recentRefusals.get(ctx.deps.db);
	if (!seen) {
		seen = new Map();
		recentRefusals.set(ctx.deps.db, seen);
	}
	const now = ctx.deps.clock();
	for (const [other, at] of seen)
		if (now - at >= REFUSAL_MS) seen.delete(other);
	if (seen.has(key)) return true;
	seen.set(key, now);
	return false;
}

// ---- sending (the mod sender): the unlock, a prompt, a command or a Stop -------------------------------------------------------
// Every call goes through `claudeProcedure` (panel session only, the terminal's access and transport rules) and `checked`. The
// machine and the Claude session are resolved on the server from the terminal session id; nothing about them comes from the client.

const REFUSALS: Record<SendRefusal, [NeoErrorCode, string]> = {
	"not-armed": ["FORBIDDEN", "Unlock sending first."],
	"no-claude": ["CONFLICT", "Claude Code is not running in this session."],
	"mod-not-loaded": [
		"CONFLICT",
		"The neod mod is not loaded in this Claude session.",
	],
	"mod-paused": [
		"CONFLICT",
		"Sending is paused in the terminal (/neo-resume).",
	],
	rate: ["CONFLICT", "Too many messages, wait a minute."],
	"queue-full": ["CONFLICT", "Too many messages are waiting."],
	"clear-pending": ["CONFLICT", "Wait until /clear has run."],
	"not-busy": ["CONFLICT", "Claude is not working right now."],
	empty: ["INVALID", "There is nothing to send."],
	"too-long": ["INVALID", "That message is too long."],
	slash: ["INVALID", "Commands go in as /name."],
	bang: ["INVALID", "Shell mode is not available from the chat."],
	"command-blocked": [
		"INVALID",
		"That command can only be run in the terminal.",
	],
	"command-not-allowed": ["INVALID", "Allow that command in Settings first."],
	"command-unknown": ["INVALID", "This session has no such command."],
	"command-version": [
		"INVALID",
		"neod hasn't checked this Claude Code version's commands. Use the terminal or load neod's plugin.",
	],
	"command-panel": [
		"INVALID",
		"This command opens a panel in the terminal. Run it there.",
	],
	"bad-name": ["INVALID", "That is not a command name."],
	"args-too-long": ["INVALID", "The arguments are too long."],
	"args-multi-line": ["INVALID", "Command arguments must be on one line."],
};

function bridgeOf(ctx: Context) {
	const bridge = ctx.services?.claudeBridge;
	if (!bridge)
		throw new NeoError("UNAVAILABLE", "Sending is not available on this host");
	return bridge;
}

/** The machine, the session's Claude session and the sender's view of both. */
async function sendTargetOf(
	ctx: Context,
	id: string,
): Promise<{ to: SendTarget; machine: string }> {
	const { service, target } = await checked(ctx, id);
	const claudeSession = await service.claudeSessionOf(target, id);
	return {
		to: { target, terminalId: id, claudeSession },
		machine: target,
	};
}

function tmuxOf(ctx: Context) {
	const tmux = ctx.services?.claudeTmux;
	if (!tmux)
		throw new NeoError(
			"UNAVAILABLE",
			"Typing through the terminal is not available on this host",
		);
	return tmux;
}

const ownerOf = (ctx: Context): string => requirePanelSession(ctx).id;

export const terminalClaudeRouter = router({
	/** Is Claude Code running in this session, and in what state. One look, nothing is kept. */
	probe: claudeProcedure
		.input(SessionIdInput)
		.output(ClaudeProbe)
		.query(async ({ ctx, input }) => {
			const found = await checked(ctx, input.id, true);
			if (found === "container") return { present: false, state: "none" };
			return found.service.probe(found.target, input.id);
		}),

	/** The snapshot of the thread, then its patches and the status, until the client leaves. */
	watch: claudeProcedure.input(SessionIdInput).subscription(async function* ({
		ctx,
		input,
		signal,
	}) {
		const { service, target } = await checked(ctx, input.id);
		let handle: Awaited<ReturnType<ClaudeViewService["open"]>>;
		try {
			handle = await service.open(target, input.id);
		} catch (error) {
			if (error instanceof NeoError && error.code === "CONFLICT")
				audit(ctx, "claude.view.refused too-many", input.id);
			throw error;
		}
		try {
			const claudeSession = handle.sessionId;
			const outcome = claudeSession ? "following" : "no-claude";
			if (
				!viewAudited(
					ctx,
					`${auditActor(ctx).actor}\u0000${input.id}\u0000${claudeSession}\u0000${outcome}`,
				)
			)
				audit(ctx, "claude.view", input.id, {
					machine: target,
					claudeSession,
					outcome,
				});
			yield* changes(
				ctx,
				signal,
				(notify) => {
					const off = handle.onChange(notify);
					return () => {
						off();
						handle.close();
					};
				},
				() => handle.drain(),
			);
		} finally {
			handle.close();
		}
	}),

	/**
	 * One agent's transcript of the open view (a subagent, or a teammate's own session): its snapshot, then patches, until the client
	 * leaves. Judged like `watch`; no audit row of its own (the opened chat is the row, and an agent id is a name the model chose).
	 */
	lane: claudeProcedure.input(ClaudeLaneInput).subscription(async function* ({
		ctx,
		input,
		signal,
	}) {
		const { service, target } = await checked(ctx, input.id);
		const handle = await service.openLane(
			target,
			input.id,
			input.sessionId,
			input.agentId,
		);
		try {
			yield* changes(
				ctx,
				signal,
				(notify) => {
					const off = handle.onChange(notify);
					return () => {
						off();
						handle.close();
					};
				},
				() => handle.drain(),
			);
		} finally {
			handle.close();
		}
	}),

	/** A page of items older than a cursor of the open view. */
	history: claudeProcedure
		.input(ClaudeHistoryInput)
		.query(async ({ ctx, input }) => {
			const { service, target } = await checked(ctx, input.id);
			return service.history(target, input.id, input.sessionId, input.cursor);
		}),

	/**
	 * The whole text, patch or saved output of one item of the open view: the item is named by the byte offset of its transcript
	 * line, which the server checks again. No audit row: reading what the chat already shows, in full.
	 */
	full: claudeProcedure.input(ClaudeFullInput).query(async ({ ctx, input }) => {
		const { service, target } = await checked(ctx, input.id);
		return service.full(
			target,
			input.id,
			input.sessionId,
			input.src,
			input.itemId,
			input.field,
		);
	}),

	/** One part of one image of an item of the open view, base64, only for allowlisted image types. */
	image: claudeProcedure
		.input(ClaudeImageInput)
		.query(async ({ ctx, input }) => {
			const { service, target } = await checked(ctx, input.id);
			return service.image(
				target,
				input.id,
				input.sessionId,
				input.src,
				input.itemId,
				input.index,
				input.part,
			);
		}),

	/** One confirmation (password and code) unlocks sending in this session, for this sign-in, for 10 minutes. */
	arm: claudeProcedure
		.input(SessionIdInput)
		.output(ClaudeArmState)
		.mutation(async ({ ctx, input }) => {
			const { target } = await checked(ctx, input.id);
			const bridge = bridgeOf(ctx);
			consumeConfirmation(ctx);
			const armedUntil = bridge.arms.arm(ownerOf(ctx), input.id);
			audit(ctx, "claude.arm", input.id, { machine: target });
			return { armedUntil };
		}),

	/** Lock again: the unlock ends and what waited is cancelled. */
	disarm: claudeProcedure
		.input(SessionIdInput)
		.mutation(async ({ ctx, input }) => {
			const { to, machine } = await sendTargetOf(ctx, input.id);
			const cancelled = bridgeOf(ctx).sender.disarm(ownerOf(ctx), to);
			audit(ctx, "claude.disarm", input.id, { machine, cancelled });
			return { armedUntil: null, cancelled };
		}),

	armed: claudeProcedure
		.input(SessionIdInput)
		.output(ClaudeArmState)
		.query(async ({ ctx, input }) => {
			await checked(ctx, input.id);
			return {
				armedUntil: bridgeOf(ctx).arms.armedUntil(ownerOf(ctx), input.id),
			};
		}),

	/** Queues a prompt, an allowed command or a Stop for the mod of the session. Delivery is reported through `watch`. */
	send: claudeProcedure
		.input(ClaudeSendInput)
		.mutation(async ({ ctx, input }) => {
			const { to, machine } = await sendTargetOf(ctx, input.id);
			const bridge = bridgeOf(ctx);
			const context: SendContext = {
				actor: auditActor(ctx).actor,
				ip: ctx.ip,
				terminalId: input.id,
				machine,
			};
			try {
				const sent = bridge.sender.send(
					ownerOf(ctx),
					to,
					input.kind === "prompt"
						? { kind: "prompt", text: input.text, clientId: input.clientId }
						: input.kind === "command"
							? {
									kind: "command",
									command: input.command,
									args: input.args,
									clientId: input.clientId,
								}
							: { kind: "stop", clientId: input.clientId },
					{ ...context },
				);
				// a retry of the same press is the same message: it is audited once
				if (!sent.duplicate)
					audit(ctx, "claude.send", input.id, {
						machine,
						claudeSession: to.claudeSession,
						kind: sent.audit.kind,
						...(sent.audit.command ? { command: sent.audit.command } : {}),
						length: sent.audit.length,
						source: sent.view.source,
						outcome: "queued",
						sendId: sent.view.id,
					});
				return { send: sent.view };
			} catch (error) {
				if (error instanceof ClaudeSendRefused) {
					if (!refusalAudited(ctx, `${input.id}\n${error.reason}`))
						audit(ctx, `claude.send.refused ${error.reason}`, input.id, {
							machine,
							kind: input.kind,
						});
					const [code, message] = REFUSALS[error.reason];
					throw new NeoError(code, message);
				}
				throw error;
			}
		}),

	/** Takes back a message that still waits. */
	cancel: claudeProcedure
		.input(ClaudeCancelInput)
		.mutation(async ({ ctx, input }) => {
			const { to } = await sendTargetOf(ctx, input.id);
			try {
				return {
					send: bridgeOf(ctx).sender.cancel(ownerOf(ctx), to, input.sendId),
				};
			} catch (error) {
				if (error instanceof ClaudeSendRefused) {
					const [code, message] = REFUSALS[error.reason];
					throw new NeoError(code, message);
				}
				throw error;
			}
		}),

	/** The commands of the session (the mod's own list) with whether neo lets the chat run each. */
	commands: claudeProcedure
		.input(SessionIdInput)
		.query(async ({ ctx, input }) => {
			const { to } = await sendTargetOf(ctx, input.id);
			return { commands: bridgeOf(ctx).sender.commands(to) };
		}),

	/**
	 * The pane of the session as text (the screen sheet: a TUI-only command's screen, or "Show terminal screen"). A read of the
	 * shell like `terminal.history`: no unlock, not audited, panel only through `claudeProcedure`.
	 */
	peek: claudeProcedure
		.input(SessionIdInput)
		.output(ClaudePeek)
		.query(async ({ ctx, input }) => {
			const { target } = await checked(ctx, input.id);
			return tmuxOf(ctx).peek(target, input.id);
		}),

	/** Escape for the screen the owner looked at, only while it still has the checksum they saw. Needs the unlock. */
	closeOverlay: claudeProcedure
		.input(ClaudeCloseInput)
		.output(ClaudeCloseResult)
		.mutation(async ({ ctx, input }) => {
			const { target } = await checked(ctx, input.id);
			const bridge = bridgeOf(ctx);
			if (bridge.arms.armedUntil(ownerOf(ctx), input.id) === null)
				throw new NeoError("FORBIDDEN", "Unlock sending first.");
			const closed = await tmuxOf(ctx).closeOverlay(
				target,
				input.id,
				input.sum,
			);
			audit(ctx, "claude.key", input.id, {
				machine: target,
				claudeSession: await ctx.services?.claudeView?.claudeSessionOf(
					target,
					input.id,
				),
				key: "close",
				outcome: closed.ok ? "ok" : closed.reason,
			});
			return closed.ok
				? { ok: true }
				: { ok: false, reason: closed.reason, hint: closed.hint };
		}),

	/** neo's plugin for Claude Code on the host and on each machine with tmux: status, install, remove, load into running sessions. */
	plugin: terminalClaudePluginRouter,

	/** Answering Claude Code's permission dialogs, questions and plans from the chat view, after the owner switched that on per session. */
	approvals: terminalClaudeApprovalsRouter,
});
