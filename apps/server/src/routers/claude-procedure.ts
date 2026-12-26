import { isServerTarget, NeoError } from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { ClaudeViewService } from "../claude-view/service.js";
import type { Context } from "../context.js";
import { TerminalError } from "../terminal/registry.js";
import { requirePanelSession, terminalShellProcedure } from "../trpc.js";
import { targetsOf } from "./terminal-targets.js";

// What the calls about Claude Code in a terminal share (the chat view and neo's plugin): the access rule and the audit row.

/** `terminal.history`'s procedure with the panel-only rule on top; the transport rule runs first. */
export const claudeProcedure = terminalShellProcedure.use(({ ctx, next }) => {
	requirePanelSession(ctx);
	return next();
});

/** The owner pressed something on a session of this target: a saved server that is away is tried now. */
export const pressed = (ctx: Context, target: string): void => {
	if (isServerTarget(target))
		ctx.services?.claudeServers?.wake?.(target, "press");
};

/** An audit row of the actor: ids, names and enum outcomes only, never what was said. */
export const claudeAudit = (
	ctx: Context,
	action: string,
	target: string,
	detail?: Record<string, unknown>,
) => {
	const actor = auditActor(ctx);
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		actor: actor.actor,
		action,
		target,
		ip: ctx.ip,
		...(detail || actor.detail
			? { detail: { ...detail, ...actor.detail } }
			: {}),
	});
};

export interface Checked {
	service: ClaudeViewService;
	/** `host` or the machine's name. */
	target: string;
}

/**
 * The session must exist, be running, and live on the host, on a machine or on a switched-on saved server; the feature and the
 * service must be on. A container shell is refused and audited, or (`quiet`, for the probe the page repeats every 15 s)
 * answered with `"container"` and no row. A saved server without the chat view reads as a container shell to the probe.
 * `glance` (a look from a list of sessions) leaves a server that is away as it is.
 */
export async function checked(ctx: Context, id: string): Promise<Checked>;
export async function checked(
	ctx: Context,
	id: string,
	quiet: true,
	glance?: boolean,
): Promise<Checked | "container">;
export async function checked(
	ctx: Context,
	id: string,
	quiet = false,
	glance = false,
): Promise<Checked | "container"> {
	if (!ctx.deps.config.features.includes("terminal"))
		throw new NeoError("UNAVAILABLE", "The terminal is not enabled");
	const service = ctx.services?.claudeView;
	if (!service)
		throw new NeoError("UNAVAILABLE", "The chat view is not available");
	const session = ctx.terminal?.get(id);
	if (!session)
		throw new NeoError(
			"NOT_FOUND",
			new TerminalError("NO_SESSION", `no such session: ${id}`).message,
		);
	if (session.state === "ended")
		throw new NeoError("CONFLICT", `session ${id} has ended`);
	// a saved server has the chat view while its "Claude Code" switch is on, and never for a session neod keeps itself
	if (isServerTarget(session.target)) {
		const servers = ctx.services?.claudeServers;
		if (!session.kept && servers?.chatOn(session.target) === true) {
			// a chat that is opened tries a server that is away now, not at the end of its pause
			if (!glance) servers.wake?.(session.target, "look");
			return { service, target: session.target };
		}
		if (quiet) return "container";
		throw new NeoError(
			"FORBIDDEN",
			session.kept
				? "neod keeps this session itself, so it has no chat view. Claude is seen only in sessions kept in tmux."
				: "Switch on “Claude Code” in the server's details to use the chat view.",
		);
	}
	if (session.target !== "host") {
		const target = (await targetsOf(ctx)).find(
			(candidate) => candidate.id === session.target,
		);
		if (!target)
			throw new NeoError("UNAVAILABLE", "The machine is not available");
		if (target.kind !== "vm") {
			if (quiet) return "container";
			claudeAudit(ctx, "claude.view.refused container", id);
			throw new NeoError(
				"FORBIDDEN",
				"The chat view works on the host and on machines with tmux, not in container shells.",
			);
		}
	}
	return { service, target: session.target };
}
