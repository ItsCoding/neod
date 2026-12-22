import { CapacitySummary } from "@/features/machines/CapacitySummary";
import { stateKind } from "@/features/machines/format";
import { byRunningThenName } from "@/features/machines/list-model";
import { useCapacity } from "@/features/machines/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useMachines } from "@/features/machines/useMachines";
import type { AppNav } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";

/** The sidebar below the two root sections: every machine with its state dot, then the host capacity. */
function useMachinesSidebar(): SidebarSection[] {
	const { machines, status } = useMachines();
	const capacity = useCapacity();
	const boxes = useMachineBoxes();
	return [
		{
			id: "machines",
			title: "All machines",
			action: { label: "New machine", icon: "plus", href: "/machines/new" },
			loading: status === "loading",
			empty: status === "live" ? "No machines yet" : "Could not load machines",
			items: [...machines].sort(byRunningThenName).map((m) => ({
				id: `vm:${m.name}`,
				label: m.title ?? m.name,
				href: `/machines/${encodeURIComponent(m.name)}`,
				icon: "monitor" as const,
				dot: stateKind(m.state),
				sub: [
					// with a second box each machine says which one it is on, in that box's own name
					boxes.multi ? boxes.byId.get(m.box)?.name : undefined,
					m.ip && m.state !== "stopped"
						? `${m.os.label} · ${m.ip}`
						: m.os.label,
				]
					.filter(Boolean)
					.join(" · "),
			})),
		},
		...(capacity.data
			? [
					{
						id: "capacity",
						title: "Host capacity",
						items: [],
						footer: <CapacitySummary capacity={capacity.data} />,
					},
				]
			: []),
	];
}

export const machinesNav: AppNav = {
	app: "machines",
	native: true,
	roots: [
		{ id: "machines", label: "Machines", href: "/machines", icon: "monitor" },
		{
			id: "library",
			label: "ISO library",
			href: "/machines/library",
			icon: "cd",
		},
	],
	useSidebar: useMachinesSidebar,
};
