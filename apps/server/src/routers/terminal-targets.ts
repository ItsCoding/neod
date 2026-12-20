import type { TerminalTarget } from "@neo/shared";
import type { Context } from "../context.js";

export const HOST: TerminalTarget = {
	id: "host",
	label: "This host",
	kind: "host",
};

/**
 * The host; with `terminal.vms` the machines whose VM user got neo's key; with `docker` the running containers (a shell in
 * one is `docker exec -it`, judged as the host's terminal by `terminalAppOf`, except an app's proven dev container: the shells app). A machine whose last listing failed shows as
 * unreachable (its sessions are kept; see the registry).
 */
export async function targetsOf(ctx: Context): Promise<TerminalTarget[]> {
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
