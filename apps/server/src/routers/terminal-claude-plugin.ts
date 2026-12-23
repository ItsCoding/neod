import {
	ClaudePluginInput,
	ClaudePluginStatus,
	ClaudeReloadResult,
	NeoError,
	panelOrigin,
} from "@neo/shared";
import {
	InstallFailure,
	installPlugin,
	pluginStatus,
	removePlugin,
} from "../claude-view/install.js";
import { BUNDLE } from "../claude-view/plugin/bundle.gen.js";
import type { RunScript } from "../claude-view/probe.js";
import { reloadMachine } from "../claude-view/reload.js";
import type { Context } from "../context.js";
import { router } from "../trpc.js";
import { claudeAudit, claudeProcedure } from "./claude-procedure.js";
import { targetsOf } from "./terminal-targets.js";

// neo's Claude Code plugin per machine, from Settings. Nothing here runs by itself: an install, a removal and a load happen only
// when the owner presses the button. The calls are judged by the Terminal app of the machine they name, at
// level `change`, panel session only; none of them asks for a second factor.
// The audit rows carry the machine, the version, terminal session ids and enum outcomes, nothing else.

interface Machine {
	/** `host` or the machine's name. */
	target: string;
	/** What a person reads. */
	label: string;
	/** The driver's target: the host has none. */
	driverTarget: string | undefined;
	run: RunScript;
}

/** The host or a running machine with tmux; a container shell is refused and audited. */
async function machineOf(ctx: Context, name: string): Promise<Machine> {
	if (!ctx.deps.config.features.includes("terminal"))
		throw new NeoError("UNAVAILABLE", "The terminal is not enabled");
	const driver = ctx.deps.host.terminal;
	if (!driver.runScript)
		throw new NeoError(
			"UNAVAILABLE",
			"The plugin is not available on this host",
		);
	const target = (await targetsOf(ctx)).find(
		(candidate) => candidate.id === name,
	);
	if (!target) throw new NeoError("NOT_FOUND", "No such machine");
	if (target.kind === "container") {
		claudeAudit(ctx, "claude.plugin.refused container", name);
		throw new NeoError(
			"FORBIDDEN",
			"The Claude Code plugin is for the host and machines with tmux, not container shells.",
		);
	}
	if (target.kind === "server")
		throw new NeoError(
			"FORBIDDEN",
			"The Claude Code plugin is not for saved servers.",
		);
	if (target.kind === "vm" && target.state === "stopped")
		throw new NeoError("UNAVAILABLE", `${target.label} is not running`);
	const run = driver.runScript.bind(driver) as RunScript;
	return {
		target: target.id,
		label: target.label,
		driverTarget: target.kind === "host" ? undefined : target.id,
		run,
	};
}

/** The plugin's state on a machine; an ssh failure reads as `unreachable`. */
async function statusOf(
	ctx: Context,
	machine: Machine,
): Promise<ClaudePluginStatus> {
	const hub = ctx.services?.claudeEvents;
	const base = {
		target: machine.target,
		bundleVersion: BUNDLE.version,
		events: hub?.transport(machine.target) ?? ("off" as const),
	};
	try {
		const judged = await pluginStatus(
			machine.run,
			machine.driverTarget,
			hub?.seen(machine.target) ?? new Set(),
		);
		return {
			...base,
			state: judged.state,
			...(judged.installedVersion
				? { installedVersion: judged.installedVersion }
				: {}),
			running: judged.running,
			notLoaded: judged.notLoaded,
			jq: judged.jq,
			perl: judged.perl,
			...(judged.homeProblem ? { homeProblem: judged.homeProblem } : {}),
		};
	} catch {
		return {
			...base,
			state: "unreachable",
			running: 0,
			notLoaded: 0,
			jq: true,
			perl: true,
		};
	}
}

export const terminalClaudePluginRouter = router({
	status: claudeProcedure
		.input(ClaudePluginInput)
		.output(ClaudePluginStatus)
		.query(async ({ ctx, input }) =>
			statusOf(ctx, await machineOf(ctx, input.target)),
		),

	install: claudeProcedure
		.input(ClaudePluginInput)
		.output(ClaudePluginStatus)
		.mutation(async ({ ctx, input }) => {
			const machine = await machineOf(ctx, input.target);
			try {
				await installPlugin(machine.run, machine.driverTarget, machine.label);
			} catch (error) {
				claudeAudit(ctx, "claude.plugin.install", machine.target, {
					machine: machine.target,
					version: BUNDLE.version,
					outcome: "failed",
					...(error instanceof InstallFailure && error.step
						? { step: error.step }
						: {}),
				});
				throw error;
			}
			// the mod needs its machine's token and the owner's command list; a failure here does not fail the install
			const bridge = await ctx.services?.claudeBridge?.setup.configure(
				machine.target,
			);
			// with Memory on: neod's private address and a token of the machine's own, on the same terms
			const names = ctx.services?.gateway?.names();
			const memory = await ctx.services?.memory?.machines.connect(
				machine,
				names ? panelOrigin(names) : undefined,
			);
			claudeAudit(ctx, "claude.plugin.install", machine.target, {
				machine: machine.target,
				version: BUNDLE.version,
				outcome: "installed",
				...(bridge ? { bridge } : {}),
				...(memory ? { memory } : {}),
			});
			// events of this machine count only while its plugin is neo's installed one: look again now
			ctx.services?.claudeEvents?.invalidate(machine.target);
			return statusOf(ctx, machine);
		}),

	remove: claudeProcedure
		.input(ClaudePluginInput)
		.output(ClaudePluginStatus)
		.mutation(async ({ ctx, input }) => {
			const machine = await machineOf(ctx, input.target);
			try {
				await removePlugin(machine.run, machine.driverTarget);
			} catch (error) {
				claudeAudit(ctx, "claude.plugin.remove", machine.target, {
					machine: machine.target,
					outcome: "failed",
				});
				throw error;
			}
			ctx.services?.claudeBridge?.setup.forget(machine.target);
			ctx.services?.memory?.machines.forget(machine.target);
			claudeAudit(ctx, "claude.plugin.remove", machine.target, {
				machine: machine.target,
				outcome: "removed",
			});
			ctx.services?.claudeEvents?.invalidate(machine.target);
			return statusOf(ctx, machine);
		}),

	/** `/reload-plugins` into the running neo terminal sessions of the machine that are idle with an empty prompt. */
	reload: claudeProcedure
		.input(ClaudePluginInput)
		.output(ClaudeReloadResult)
		.mutation(async ({ ctx, input }) => {
			const machine = await machineOf(ctx, input.target);
			const status = await statusOf(ctx, machine);
			if (status.state !== "installed")
				throw new NeoError(
					"CONFLICT",
					`Install the plugin on ${machine.label} first`,
				);
			const ids = (ctx.terminal?.list() ?? [])
				.filter((s) => s.target === machine.target && s.state !== "ended")
				.sort((a, b) => b.createdAt - a.createdAt)
				.slice(0, 32)
				.map((s) => s.id);
			const results = await reloadMachine(
				machine.run,
				machine.driverTarget,
				ids,
				{
					hook: (sessionId) =>
						ctx.services?.claudeEvents?.hookState(machine.target, sessionId),
					// the chat's tmux worker types into the same panes: both go through one lock per pane
					...(ctx.services?.claudeTmux
						? {
								lock: (terminalId, fn) =>
									ctx.services?.claudeTmux?.withPane(
										machine.target,
										terminalId,
										fn,
									) ?? fn(),
							}
						: {}),
				},
			);
			claudeAudit(ctx, "claude.plugin.reload", machine.target, {
				machine: machine.target,
				sessions: results.map(({ id, outcome, pasted }) => ({
					id,
					outcome,
					...(pasted ? { pasted } : {}),
				})),
			});
			return { results };
		}),
});
