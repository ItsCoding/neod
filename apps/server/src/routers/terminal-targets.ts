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
 * unreachable (its sessions are kept; see the registry). Saved ssh servers only with `terminal.servers`.
 */
export async function targetsOf(ctx: Context): Promise<TerminalTarget[]> {
	const features = ctx.deps.config.features;
	const machines = features.includes("terminal.vms");
	const containers = features.includes("docker");
	// the boxes the panel runs (the driver lists one only while its terminal is switched on)
	const boxes = ctx.services?.boxes !== undefined;
	// added boxes, also one whose own terminal is switched off
	const second = (ctx.services?.boxes?.terminalBoxes().length ?? 0) > 0;
	const servers = features.includes("terminal.servers");
	if (!machines && !containers && !boxes && !servers) return [HOST];
	const listed = (await ctx.deps.host.terminal.targets?.()) ?? [HOST];
	const unreachable = ctx.terminal?.unreachable();
	const shown = {
		host: true,
		vm: machines,
		box: boxes,
		container: containers,
		server: servers,
	};
	return listed
		.filter((target) => shown[target.kind])
		.map((target) => {
			if (target.kind === "host" && second)
				return { ...target, secondBox: true as const };
			return target.kind !== "host" &&
				target.kind !== "container" &&
				target.state === "available" &&
				// of a box that is away, `available` says that neod still has an address: the list says "away" whatever a listing did
				!target.away &&
				unreachable?.has(target.id)
				? { ...target, state: "unreachable" as const }
				: target;
		});
}
