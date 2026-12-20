import type { FlowOwnerKind } from "@neo/shared";
import type { IconName } from "@/components/icons";

// What an owner key (`stack:immich`, `vm:<uuid>`, `unit:caddy`, `container:<id>`, `host:other`) means to the tab.

export function ownerKindOf(owner: string): FlowOwnerKind {
	const kind = owner.slice(0, owner.indexOf(":"));
	return kind === "stack" ||
		kind === "container" ||
		kind === "vm" ||
		kind === "unit" ||
		kind === "host"
		? kind
		: "host";
}

export const OWNER_ICON: Record<FlowOwnerKind, IconName> = {
	stack: "layers",
	container: "container",
	vm: "monitor",
	unit: "server",
	host: "server",
};

/** The groups of the owner pickers, in order. */
export const OWNER_GROUPS: readonly [FlowOwnerKind, string][] = [
	["stack", "Stacks"],
	["container", "Containers"],
	["vm", "Machines"],
	["unit", "Host units"],
	["host", "Other"],
];

/**
 * Where the owner has its own page, or null (host units have none). A stack's key is its name; a VM's key is its id, so its page
 * is found from the label (its name); a lone container has no page of its own, only the list.
 */
export function ownerPage(
	owner: string,
	label: string,
): { href: string; text: string } | null {
	switch (ownerKindOf(owner)) {
		case "stack":
			return {
				href: `/docker/${encodeURIComponent(owner.slice("stack:".length))}`,
				text: `Open ${label} in Containers`,
			};
		case "container":
			return {
				href: "/docker/containers",
				text: `Open ${label} in Containers`,
			};
		case "vm":
			return {
				href: `/machines/${encodeURIComponent(label)}`,
				text: `Open ${label} in Machines`,
			};
		default:
			return null;
	}
}
