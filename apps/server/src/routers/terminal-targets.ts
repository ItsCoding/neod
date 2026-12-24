import {
	type Color,
	LOCAL_DEFAULT_COLOR,
	type TerminalTarget,
} from "@neo/shared";
import type { Context } from "../context.js";
import { LookStore } from "../look/store.js";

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
	if (!machines && !containers && !boxes && !servers)
		return coloured(ctx, [HOST]);
	const listed = (await ctx.deps.host.terminal.targets?.()) ?? [HOST];
	const unreachable = ctx.terminal?.unreachable();
	const shown = {
		host: true,
		vm: machines,
		box: boxes,
		container: containers,
		server: servers,
	};
	const open = listed
		.filter((target) => shown[target.kind])
		.map((target) => {
			if (target.kind === "host" && second)
				return { ...target, secondBox: true as const };
			return target.kind !== "host" &&
				target.kind !== "container" &&
				target.state === "available" &&
				unreachable?.has(target.id)
				? { ...target, state: "unreachable" as const }
				: target;
		});
	return coloured(ctx, open);
}

/**
 * Puts the owner's name for this server and the colours on the targets. A colour is added once there is something to tell apart:
 * a second box, or a colour picked for this server or a machine. A saved server has its own already.
 */
function coloured(ctx: Context, targets: TerminalTarget[]): TerminalTarget[] {
	const local = new LookStore(ctx.deps.db).local();
	const boxes = ctx.services?.boxes?.list() ?? [];
	const machines = ctx.services?.machines?.list() ?? [];
	const marked =
		boxes.length > 1 ||
		local.color !== undefined ||
		machines.some((machine) => machine.color);
	const ofBox = (id: string): Color | undefined =>
		id === "local"
			? (local.color ?? LOCAL_DEFAULT_COLOR)
			: boxes.find((box) => box.id === id)?.color;
	const colourOf = (target: TerminalTarget): Color | undefined => {
		switch (target.kind) {
			case "host":
				return ofBox("local");
			case "box":
				return ofBox(target.id);
			case "container":
				return ofBox(target.box ?? "local");
			case "vm": {
				const machine = machines.find((m) => m.name === target.id);
				return machine && (machine.color ?? ofBox(machine.box));
			}
			default:
				return undefined;
		}
	};
	return targets.map((target) => {
		const named =
			target.kind === "host" && local.name
				? { ...target, label: local.name }
				: target;
		const colour = marked ? colourOf(target) : undefined;
		return colour ? { ...named, colour } : named;
	});
}
