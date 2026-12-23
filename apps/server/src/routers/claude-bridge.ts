import { ClaudeOwnerCommands, NeoError } from "@neo/shared";
import { z } from "zod";
import {
	BLOCKED_COMMANDS,
	SAFE_COMMANDS,
} from "../claude-view/bridge/commands.js";
import {
	readOwnerCommands,
	writeOwnerCommands,
} from "../claude-view/bridge/tokens.js";
import { pluginStatus } from "../claude-view/install.js";
import type { RunScript } from "../claude-view/probe.js";
import type { Context } from "../context.js";
import { authedProcedure, criticalProcedure, router } from "../trpc.js";
import { claudeAudit } from "./claude-procedure.js";
import { targetsOf } from "./terminal-targets.js";

// The commands the chat view may run in Claude Code beyond the safe built-ins. Reading the list needs the
// Settings app; changing it takes the critical confirmation, and the new list is written into every machine's config file (the
// mod re-reads it by itself, no /reload-plugins).

const Machines = z.record(
	z.string(),
	z.enum(["configured", "unreachable", "failed"]),
);

/** The host and the running machines whose plugin is neo's (installed or outdated): where the mod's config file is. */
async function machinesWithPlugin(ctx: Context): Promise<string[]> {
	const driver = ctx.deps.host.terminal;
	if (!driver.runScript) return [];
	const run = driver.runScript.bind(driver) as RunScript;
	const out: string[] = [];
	for (const target of await targetsOf(ctx)) {
		// nothing of neo's is installed in a container or on a saved server
		if (target.kind === "container" || target.kind === "server") continue;
		if (target.kind === "vm" && target.state === "stopped") continue;
		try {
			const status = await pluginStatus(
				run,
				target.kind === "host" ? undefined : target.id,
				new Set(),
			);
			if (status.state === "installed" || status.state === "outdated")
				out.push(target.id);
		} catch {
			// a machine that does not answer has nothing to write to now; its next install writes the file
		}
	}
	return out;
}

export const claudeBridgeRouter = router({
	commands: router({
		get: authedProcedure.query(({ ctx }) => ({
			commands: readOwnerCommands(ctx.deps.db),
			safe: [...SAFE_COMMANDS],
			blocked: [...BLOCKED_COMMANDS],
		})),

		set: criticalProcedure
			.input(ClaudeOwnerCommands)
			.output(z.object({ commands: z.array(z.string()), machines: Machines }))
			.mutation(async ({ ctx, input }) => {
				const bridge = ctx.services?.claudeBridge;
				if (!bridge)
					throw new NeoError(
						"UNAVAILABLE",
						"Sending is not available on this host",
					);
				const commands = writeOwnerCommands(
					ctx.deps.db,
					input.commands,
					ctx.deps.clock(),
				);
				const machines = await bridge.setup.configureAll(
					await machinesWithPlugin(ctx),
				);
				claudeAudit(ctx, "claude.commands.set", "claude", {
					count: commands.length,
				});
				for (const [machine, outcome] of Object.entries(machines))
					claudeAudit(ctx, "claude.bridge.configured", machine, {
						machine,
						outcome,
					});
				return { commands, machines };
			}),
	}),
});
