import { NeoError, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { checkAccess } from "../access/enforce.js";
import type { Context } from "../context.js";
import { transportAllowed } from "../terminal/transport.js";
import { requireTokenSession, sessionActive } from "../trpc.js";
import { type ToolCtx, ToolFailure } from "./registry.js";
import type { RunOwner } from "./service.js";

// The gates of the tools that act like a shell (spec 7.2): host shell and VM control (screen input, guest exec, guest file write).
// They obey the rule of the terminal: the transport rule (judged on the TCP peer, as `requireTerminalShell` does), and the run's
// owner must be signed in (the session itself, or for an API token call some live session of the owner). Inside a session nothing
// asks for the password again. A refusal is audited like the terminal's (`terminal.refused <reason>`), with the actor `assistant` and
// the chat id as the target.

/**
 * What a gate needs of a tool call: the chat (whose run's owner is judged) and the signal that ends the call. A tool passes its
 * `ToolCtx`. Which gate is called decides whether it is the tool's (`createShellGate`) or the turn's and the MCP adapter's
 * (`createPreflightGate`): nothing in the call can change that.
 */
export type ShellGateCall = Pick<ToolCtx, "chatId" | "signal">;
/**
 * Which terminal app of the network access policy a shell-like tool acts in: the host's shell, or a machine's shell, console and
 * screen. A tool that does not say is judged on both.
 */
export type ShellApp = "hostTerminal" | "shells";
export type ShellGate = (call: ShellGateCall, app?: ShellApp) => Promise<void>;

/** What a token call is told when a tool that is not classed `shell` for it reaches the shell gate from inside its own code. */
export const TOKEN_SHELL_MESSAGE = "This token may not use the shell.";

/** Who a refusal of the gates is audited as: the token for a call of an API token, the Assistant for its own run. */
function refusalActor(ctx: Context): string {
	return ctx.apiToken ? `token:${ctx.apiToken.name}` : "assistant";
}

export interface ShellGateDeps {
	/** The owner of the run that holds the chat's slot (or, for a call of an API token, the token's owner: `external`). */
	owner(chatId: string): RunOwner | undefined;
	/**
	 * True when the chat id is the call of an API token (`AssistantService.withExternalOwner`), not a run of the Assistant. Nobody
	 * is in the panel to answer for it, so its call never waits: it is refused at once when no session of the owner is live.
	 */
	external?(chatId: string): boolean;
}

/**
 * The session of a context, or the refusal for a run whose session has ended. An API token call lives while its token does, and
 * needs some live session of the owner besides (`TOKEN_NEEDS_SESSION`).
 */
function liveSession(ctx: Context): NonNullable<Context["session"]> {
	if (!ctx.session || !sessionActive(ctx, ctx.session))
		throw new NeoError("UNAUTHENTICATED", "Sign in first");
	requireTokenSession(ctx);
	return ctx.session;
}

/**
 * The gate a tool is given (`deps.shellGate`): the terminal's rules, and for a token call one more: a tool that reaches the gate from
 * its own code acts like a shell, so it must have been classed `shell` for this token and the token must allow it (`shellAllowed`).
 */
export function createShellGate(deps: ShellGateDeps): ShellGate {
	return makeGate(deps, true);
}

/**
 * The same rules without the shell check, for the callers that apply them before a tool runs: the turn, and the MCP adapter for a
 * `control` call (which is not a shell). It is a separate function, never part of the tools' deps, so a tool cannot pass for it by
 * any field of the call (review m-11).
 */
export function createPreflightGate(deps: ShellGateDeps): ShellGate {
	return makeGate(deps, false);
}

function makeGate(deps: ShellGateDeps, fromTool: boolean): ShellGate {
	return async function shellGate(call, app) {
		const owner = deps.owner(call.chatId);
		if (!owner) throw new NeoError("FORBIDDEN", "No run holds this chat.");
		if (fromTool && deps.external?.(call.chatId) && owner.shellAllowed !== true)
			throw new ToolFailure(TOKEN_SHELL_MESSAGE);
		const ctx = owner.context();
		liveSession(ctx);
		if (
			!transportAllowed({
				peer: ctx.peer,
				forwardedProto: ctx.forwardedProto,
				listener: ctx.listener,
				ingress: ctx.ingress,
				gatePassed: ctx.gatePassed,
				mode: ctx.policy.transportMode(),
			})
		) {
			ctx.refusal("transport", ctx.ip, call.chatId, refusalActor(ctx));
			throw new NeoError("FORBIDDEN", TRANSPORT_REFUSED_MESSAGE);
		}
		// A tool that acts like a shell is a change in the terminal app it works in: the policy of the network the run came from
		// (an API token call is judged as the token it is).
		if (fromTool) {
			const apps: readonly ShellApp[] = app
				? [app]
				: ["hostTerminal", "shells"];
			for (const each of apps) {
				try {
					checkAccess(ctx, each, "change");
				} catch (error) {
					ctx.refusal(`access ${each}`, ctx.ip, call.chatId, refusalActor(ctx));
					throw error;
				}
			}
		}
	};
}

/**
 * The shell gate in the `deps` a tool module is given (`registerToolModules`): the host shell (A6) calls it before it acts, with its
 * `ToolCtx`. Control calls need not: the turn applies the same gate before it runs any call of class `control` or `shell`.
 */
export function shellGateOf(deps: Record<string, unknown>): ShellGate {
	const gate = deps.shellGate;
	if (typeof gate !== "function")
		throw new Error("the tool deps carry no shellGate");
	return gate as ShellGate;
}
