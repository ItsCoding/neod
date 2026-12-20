import {
	ClearEndedInput,
	ClipboardHistory,
	CreateSessionInput,
	DetachSessionInput,
	HistoryInput,
	HistoryResult,
	NeoError,
	PushSessionInput,
	RemoveSessionInput,
	RenameSessionInput,
	SessionIdInput,
	type TerminalEvent,
	TerminalSession,
	TerminalSettings,
	TerminalSettingsPatch,
	TerminalTarget,
} from "@neo/shared";
import { z } from "zod";
import { devProofOf, reachesHostOf } from "../access/container-risk.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { TerminalError, type TerminalRegistry } from "../terminal/registry.js";
import {
	readTerminalSettings,
	writeTerminalSettings,
} from "../terminal/settings.js";
import {
	authedProcedure,
	router,
	sessionActive,
	terminalShellProcedure,
} from "../trpc.js";
import { Ok } from "./stub.js";

const HOST: TerminalTarget = { id: "host", label: "This host", kind: "host" };

/**
 * The host; with `terminal.vms` the machines whose VM user got neo's key; with `docker` the running containers (a shell in
 * one is `docker exec -it`, judged as the host's terminal by `terminalAppOf`, except an app's proven dev container: the shells app). A machine whose last listing failed shows as
 * unreachable (its sessions are kept; see the registry).
 */
async function targetsOf(ctx: Context): Promise<TerminalTarget[]> {
	const features = ctx.deps.config.features;
	const machines = features.includes("terminal.vms");
	const containers = features.includes("docker");
	if (!machines && !containers) return [HOST];
	const listed = (await ctx.deps.host.terminal.targets?.()) ?? [HOST];
	const unreachable = ctx.terminal?.unreachable();
	return listed
		.filter(
			(target) =>
				target.kind === "host" ||
				(target.kind === "vm" ? machines : containers),
		)
		.map((target) =>
			target.kind === "vm" &&
			target.state === "available" &&
			unreachable?.has(target.id)
				? { ...target, state: "unreachable" as const }
				: target,
		);
}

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

/** Yields `read()` now and again every time `signal` fires, until the client leaves; the session is re-checked on each. */
async function* changes<T>(
	ctx: Context,
	signal: AbortSignal | undefined,
	subscribe: (notify: () => void) => () => void,
	read: () => T[],
): AsyncGenerator<T> {
	let dirty = true;
	let wake = () => {};
	const unsubscribe = subscribe(() => {
		dirty = true;
		wake();
	});
	signal?.addEventListener("abort", () => wake());
	try {
		while (!signal?.aborted) {
			if (dirty) {
				dirty = false;
				// The context was built when the socket opened: a revoked or expired session must not keep receiving.
				if (!ctx.session || !sessionActive(ctx, ctx.session)) {
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				}
				yield* read();
				continue;
			}
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}
	} finally {
		unsubscribe();
	}
}

export const terminalRouter = router({
	targets: router({
		list: authedProcedure
			.output(z.array(TerminalTarget))
			.query(async ({ ctx }) => withContainerLabels(ctx, await targetsOf(ctx))),
	}),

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
						title: session.name,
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
			.query(({ ctx }) => readTerminalSettings(ctx.deps.db)),
		set: authedProcedure
			.input(TerminalSettingsPatch)
			.output(TerminalSettings)
			.mutation(({ ctx, input }) =>
				writeTerminalSettings(ctx.deps.db, input, ctx.deps.clock()),
			),
	}),
});
