import type { DiskOwner } from "@neo/shared";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";

/** An owner in words: "gluetun › jdownloader at /output (rw)", "VM dev-host", "Docker images". */
export function ownerText(owner: DiskOwner): string {
	switch (owner.kind) {
		case "container": {
			const name =
				owner.stack && owner.service
					? `${owner.stack} › ${owner.service}`
					: (owner.container ?? owner.service ?? "container");
			const where = owner.target ? ` at ${owner.target}` : "";
			const mode = owner.rw === undefined ? "" : owner.rw ? " (rw)" : " (ro)";
			return `mounted by ${name}${where}${mode}`;
		}
		case "stack": {
			const name = owner.service
				? `${owner.stack} › ${owner.service}`
				: (owner.stack ?? "stack");
			const where = owner.target ? ` at ${owner.target}` : "";
			return owner.planned
				? `planned by ${name}${where} (not deployed)`
				: `used by ${name}${where}`;
		}
		case "machine":
			return `Machine ${owner.machine ?? ""}`.trim();
		case "machine-pool":
			return owner.area ? `Machine disks (${owner.area})` : "Machine disks";
		case "neo":
			return owner.stack && owner.area
				? `${owner.area} of ${owner.stack}`
				: (owner.area ?? "neod");
	}
}

const ICON: Record<DiskOwner["kind"], IconName> = {
	container: "container",
	stack: "layers",
	machine: "monitor",
	"machine-pool": "monitor",
	neo: "settings",
};

/** The owners of a folder as links to the app that owns it. */
export function OwnerChips({
	owners,
	limit = 3,
}: {
	owners: readonly DiskOwner[] | undefined;
	/** Chips shown before "+N more" (the full list is in the title). */
	limit?: number;
}) {
	if (!owners || owners.length === 0) return null;
	const shown = owners.slice(0, limit);
	const rest = owners.length - shown.length;
	return (
		<span className="dsk-owners">
			{shown.map((owner) => (
				<NavLink
					key={`${owner.kind}:${owner.link}:${owner.container ?? ""}:${owner.target ?? ""}:${owner.service ?? ""}:${owner.area ?? ""}`}
					className="dsk-owner"
					href={owner.link}
				>
					<Icon name={ICON[owner.kind]} size="xs" />
					{ownerText(owner)}
				</NavLink>
			))}
			{rest > 0 ? (
				<span
					className="dsk-owner dsk-owner-more"
					title={owners.map(ownerText).join("\n")}
				>
					+{rest} more
				</span>
			) : null}
		</span>
	);
}
