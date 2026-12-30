import { useGo } from "@/components/shell/nav";
import { FreeOnBoxes, useBoxCapacities } from "@/features/machines/BoxesFree";
import { CapacitySummary } from "@/features/machines/CapacitySummary";
import { stateKind } from "@/features/machines/format";
import { byRunningThenName } from "@/features/machines/list-model";
import { machineColours } from "@/features/machines/MachineBox";
import { originalRows } from "@/features/machines/move/model";
import { useOriginals } from "@/features/machines/move/queries";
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
	const capacities = useBoxCapacities(boxes);
	const originals = useOriginals(boxes.multi);
	const go = useGo();
	const colourOf = machineColours(boxes, machines);
	const boxName = (id: string) => boxes.byId.get(id)?.name ?? "another box";
	// the originals that moves keep, on the box they are on; they have no page of their own
	const kept = boxes.multi ? originalRows(originals.data, machines) : [];
	return [
		{
			id: "machines",
			title: "All machines",
			action: { label: "New machine", icon: "plus", href: "/machines/new" },
			loading: status === "loading",
			empty: status === "live" ? "No machines yet" : "Could not load machines",
			items: [
				...[...machines].sort(byRunningThenName).map((m) => ({
					id: `vm:${m.name}`,
					label: m.title ?? m.name,
					href: `/machines/${encodeURIComponent(m.name)}`,
					icon: "monitor" as const,
					colour: colourOf(m),
					// a machine of a box that is away is not known to be running: a grey dot and the word, not the state it had
					dot: m.offline ? ("neutral" as const) : stateKind(m.state),
					sub: [
						// with a second box each machine says which one it is on, in that box's own name
						boxes.multi ? boxes.byId.get(m.box)?.name : undefined,
						m.offline ? "offline" : undefined,
						m.ip && m.state !== "stopped" && !m.offline
							? `${m.os.label} · ${m.ip}`
							: m.os.label,
					]
						.filter(Boolean)
						.join(" · "),
				})),
				...kept.map((o) => ({
					id: `original:${o.uuid}`,
					label: o.name,
					icon: "lock" as const,
					dot: "neutral" as const,
					sub: `${boxName(o.fromBox)} · Original, moved to ${boxName(o.toBox)}`,
					onSelect: () => go("/machines"),
				})),
			],
		},
		// with a second box the room of each box, not of this one alone
		...(boxes.multi
			? [
					{
						id: "capacity",
						title: "Free on each box",
						items: [],
						footer: <FreeOnBoxes boxes={boxes.boxes} capacities={capacities} />,
					},
				]
			: capacity.data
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
			label: "Disk image library",
			href: "/machines/library",
			icon: "cd",
		},
	],
	useSidebar: useMachinesSidebar,
};
