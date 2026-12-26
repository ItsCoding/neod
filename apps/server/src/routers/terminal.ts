import {
	ClearEndedInput,
	ClipboardHistory,
	CreateSessionInput,
	DetachSessionInput,
	HistoryInput,
	HistoryResult,
	NeoError,
	PushSessionInput,
	QuickStart,
	RemoveQuickStartInput,
	RemoveSessionInput,
	RenameQuickStartInput,
	RenameSessionInput,
	SessionGone,
	SessionIdInput,
	type TerminalEvent,
	TerminalSession,
	TerminalSettings,
	TerminalSettingsPatch,
	TerminalTarget,
} from "@neo/shared";
import { z } from "zod";
import {
	devProofOf,
	reachesHostOf,
	terminalAppOf,
} from "../access/container-risk.js";
import { mayReadSecrets } from "../access/enforce.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { TerminalError, type TerminalRegistry } from "../terminal/registry.js";
import {
	changeQuickStarts,
	readTerminalSettings,
	writeTerminalSettings,
} from "../terminal/settings.js";
import {
	authedProcedure,
	isPanelSession,
	requireTerminalShell,
	router,
	terminalShellProcedure,
} from "../trpc.js";
import { changes } from "./changes.js";
import { Ok } from "./stub.js";
import { terminalClaudeRouter } from "./terminal-claude.js";
import { targetsOf } from "./terminal-targets.js";

/** A quick start is a command that runs: the owner writes it in the panel, over a connection a shell is allowed on. */
const quickStartProcedure = authedProcedure.use(({ ctx, next }) => {
	if (!isPanelSession(ctx))
		throw new NeoError(
			"FORBIDDEN",
			"Quick starts are written in the panel only.",
		);
	requireTerminalShell(ctx);
	return next();
});

/** An API token and the Assistant get the preferences without the quick starts: their commands are the owner's. */
const forCaller = async (
	ctx: Context,
	settings: TerminalSettings,
): Promise<TerminalSettings> => {
	if (!isPanelSession(ctx)) return { ...settings, templates: [] };
	// a command can hold a password: it is given where the terminal of its target is full
	if (mayReadSecrets(ctx, "hostTerminal") && mayReadSecrets(ctx, "shells"))
		return settings;
	const templates = await Promise.all(
		settings.templates.map(async (quick) => {
			if (quick.command === undefined) return quick;
			const app = await terminalAppOf(
				ctx.deps.host.docker,
				quick.target,
				devProofOf(ctx.services?.apps),
				() => ctx.deps.host.dockers.boxes().length > 0,
			);
			if (mayReadSecrets(ctx, app)) return quick;
			const { command: _command, ...rest } = quick;
			return { ...rest, withheld: true as const };
		}),
	);
	return { ...settings, templates };
};

/**
 * The container targets with the access app a shell in them is judged as (`app`) and, for one that is not a dev container, the
 * information label "This container can reach the host" (`warning`). A container that cannot be inspected has no label.
 */
async function withContainerLabels(
	ctx: Context,
	targets: TerminalTarget[],
): Promise<TerminalTarget[]> {
	if (!targets.some((target) => target.kind === "container")) return targets;
	const docker = ctx.deps.host.docker;
	const apps = ctx.services?.apps;
	const proof = devProofOf(apps);
	return Promise.all(
		targets.map(async (target) => {
			if (target.kind !== "container") return target;
			const container = await docker.container(target.id).catch(() => null);
			// only a container named like a dev container is worth the proof
			const dev =
				container !== null &&
				apps?.appOfDevName(target.label) != null &&
				(await proof?.(container.id).catch(() => false)) === true;
			const warning =
				container && !dev
					? await reachesHostOf(docker, container).catch(() => null)
					: null;
			return {
				...target,
				app: dev ? ("shells" as const) : ("hostTerminal" as const),
				...(warning ? { warning } : {}),
			};
		}),
	);
}

/** The terminal of this request, unless the owner switched the feature off. */
function terminalOf(ctx: Context) {
	if (!ctx.deps.config.features.includes("terminal")) {
		throw new NeoError("UNAVAILABLE", "The terminal is not enabled");
	}
	return ctx.terminal;
}

/** The session, if it exists and has not ended. */
function runningSession(registry: TerminalRegistry, id: string): void {
	const session = registry.get(id);
	if (!session) throw new TerminalError("NO_SESSION", `no such session: ${id}`);
	if (session.state === "ended") {
		throw new TerminalError("ENDED", `session ${id} has ended`);
	}
}

const NEO_CODE = {
	NO_SESSION: "NOT_FOUND",
	NOT_ATTACHED: "NOT_FOUND",
	ENDED: "CONFLICT",
	TOO_MANY_ATTACHMENTS: "CONFLICT",
	RUNNING: "CONFLICT",
	KILL_FAILED: "INTERNAL",
	UNREACHABLE: "UNAVAILABLE",
} as const;

/** A registry error becomes the NeoError a client can act on. */
async function guard<T>(run: () => Promise<T> | T): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof TerminalError) {
			throw new NeoError(NEO_CODE[error.code], error.message);
		}
		throw error;
	}
}

const audit = (ctx: Context, action: string, target?: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

export const terminalRouter = router({
	targets: router({
		list: authedProcedure
			.output(z.array(TerminalTarget))
			.query(async ({ ctx }) => withContainerLabels(ctx, await targetsOf(ctx))),
	}),

	/** The chat view of a session that runs Claude Code. */
	claude: terminalClaudeRouter,

	sessions: router({
		list: authedProcedure
			.output(z.array(TerminalSession))
			.query(({ ctx }) => terminalOf(ctx).list()),

		/** Yields the full list now and again on every change. */
		watch: authedProcedure.subscription(({ ctx, signal }) => {
			const registry = terminalOf(ctx);
			return changes(
				ctx,
				signal,
				(notify) => {
					registry.events.on("change", notify);
					return () => registry.events.off("change", notify);
				},
				() => [registry.list()],
			);
		}),

		create: terminalShellProcedure
			.input(CreateSessionInput)
			.output(TerminalSession)
			.mutation(({ ctx, input }) => {
				const registry = terminalOf(ctx);
				return guard(async () => {
					const target = (await targetsOf(ctx)).find(
						(candidate) => candidate.id === input.target,
					);
					if (!target) {
						throw new NeoError("INVALID", `Unknown target: ${input.target}`);
					}
					if (target.state === "stopped") {
						throw new NeoError("CONFLICT", `${target.label} is not running`);
					}
					const session = await registry.create(input);
					audit(ctx, "terminal.create", session.id);
					return session;
				});
			}),

		rename: authedProcedure
			.input(RenameSessionInput)
			.output(TerminalSession)
			.mutation(({ ctx, input }) =>
				guard(() => terminalOf(ctx).rename(input.id, input.name)),
			),

		/** Whether the owner took a session off the list: asked by a tab that still shows it once its row is gone. */
		gone: authedProcedure
			.input(SessionIdInput)
			.output(SessionGone)
			.query(({ ctx, input }) => ({
				why: terminalOf(ctx).goneBy(input.id) ?? null,
			})),

		kill: authedProcedure
			.input(SessionIdInput)
			.output(Ok)
			.mutation(({ ctx, input }) =>
				guard(async () => {
					await terminalOf(ctx).kill(input.id);
					audit(ctx, "terminal.kill", input.id);
					return { ok: true as const };
				}),
			),

		/** Takes an ended session (or, with `forget`, a running one of an unreachable machine) out of the list. */
		remove: authedProcedure
			.input(RemoveSessionInput)
			.output(Ok)
			.mutation(({ ctx, input }) =>
				guard(async () => {
					await terminalOf(ctx).remove(input.id, { forget: input.forget });
					audit(
						ctx,
						input.forget ? "terminal.forget" : "terminal.remove",
						input.id,
					);
					return { ok: true as const };
				}),
			),

		/** Takes every ended session (of one target, or of all) out of the list. */
		clearEnded: authedProcedure
			.input(ClearEndedInput)
			.output(z.object({ removed: z.number().int().nonnegative() }))
			.mutation(({ ctx, input }) =>
				guard(() => {
					const removed = terminalOf(ctx).clearEnded(input.target);
					audit(ctx, "terminal.clear", input.target ?? "*");
					return { removed };
				}),
			),

		detach: authedProcedure
			.input(DetachSessionInput)
			.output(Ok)
			.mutation(({ ctx, input }) =>
				guard(() => {
					const registry = terminalOf(ctx);
					if (!registry.get(input.id)) {
						throw new TerminalError(
							"NO_SESSION",
							`no such session: ${input.id}`,
						);
					}
					registry.detach(input.id, input.deviceId);
					return { ok: true as const };
				}),
			),

		push: authedProcedure
			.input(PushSessionInput)
			.output(Ok)
			.mutation(({ ctx, input }) =>
				guard(() => {
					const registry = terminalOf(ctx);
					const session = registry.get(input.id);
					if (!session) {
						throw new TerminalError(
							"NO_SESSION",
							`no such session: ${input.id}`,
						);
					}
					const from = session.controller?.device;
					if (!from) {
						throw new NeoError("CONFLICT", "No device controls this session");
					}
					registry.events.emit("push", {
						type: "push",
						sessionId: input.id,
						title: registry.title(input.id)?.full ?? session.name,
						from,
						toDeviceId: input.toDeviceId,
					});
					return { ok: true as const };
				}),
			),
	}),

	events: authedProcedure.subscription(({ ctx, signal }) => {
		const registry = terminalOf(ctx);
		const queue: TerminalEvent[] = [];
		return changes(
			ctx,
			signal,
			(notify) => {
				const onPush = (event: TerminalEvent) => {
					queue.push(event);
					notify();
				};
				registry.events.on("push", onPush);
				return () => registry.events.off("push", onPush);
			},
			() => queue.splice(0),
		);
	}),

	history: terminalShellProcedure
		.input(HistoryInput)
		.output(HistoryResult)
		.query(({ ctx, input }) =>
			guard(async () => {
				const session = terminalOf(ctx).get(input.id);
				if (!session) {
					throw new TerminalError("NO_SESSION", `no such session: ${input.id}`);
				}
				if (session.state === "ended") {
					throw new TerminalError("ENDED", `session ${input.id} has ended`);
				}
				const text = await ctx.deps.host.terminal.capture(
					input.id,
					input.lines,
					session.target === "host" ? undefined : session.target,
				);
				// tmux hands out at most `lines` lines of scrollback; a full answer may have left older lines behind.
				const count =
					text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
				return {
					text,
					truncated: count >= input.lines,
					capturedAt: ctx.deps.clock(),
				};
			}),
		),

	/**
	 * The clipboard history of a session (what programs copied with OSC 52), kept in the server's memory. It is session
	 * output, so reading and clearing it obey the rule of `history` and of typing: transport and a signed-in session.
	 * Nothing here is audited or logged: the content is whatever the program copied.
	 */
	clipboard: router({
		list: terminalShellProcedure
			.input(SessionIdInput)
			.output(ClipboardHistory)
			.query(({ ctx, input }) =>
				guard(() => {
					const registry = terminalOf(ctx);
					runningSession(registry, input.id);
					return registry.clipboard.history(input.id);
				}),
			),

		clear: terminalShellProcedure
			.input(SessionIdInput)
			.output(Ok)
			.mutation(({ ctx, input }) =>
				guard(() => {
					const registry = terminalOf(ctx);
					runningSession(registry, input.id);
					registry.clipboard.clear(input.id);
					return { ok: true as const };
				}),
			),
	}),

	settings: router({
		get: authedProcedure
			.output(TerminalSettings)
			.query(({ ctx }) => forCaller(ctx, readTerminalSettings(ctx.deps.db))),
		set: authedProcedure
			.input(TerminalSettingsPatch)
			.output(TerminalSettings)
			.mutation(({ ctx, input }) =>
				forCaller(
					ctx,
					writeTerminalSettings(ctx.deps.db, input, ctx.deps.clock()),
				),
			),
		quickStarts: router({
			add: quickStartProcedure
				// the mark is the server's to set
				.input(QuickStart.omit({ withheld: true }))
				.output(TerminalSettings)
				.mutation(({ ctx, input }) =>
					forCaller(
						ctx,
						changeQuickStarts(ctx.deps.db, { add: input }, ctx.deps.clock()),
					),
				),
			rename: quickStartProcedure
				.input(RenameQuickStartInput)
				.output(TerminalSettings)
				.mutation(({ ctx, input }) =>
					forCaller(
						ctx,
						changeQuickStarts(ctx.deps.db, { rename: input }, ctx.deps.clock()),
					),
				),
			remove: quickStartProcedure
				.input(RemoveQuickStartInput)
				.output(TerminalSettings)
				.mutation(({ ctx, input }) =>
					forCaller(
						ctx,
						changeQuickStarts(
							ctx.deps.db,
							{ remove: input.id },
							ctx.deps.clock(),
						),
					),
				),
		}),
	}),
});
