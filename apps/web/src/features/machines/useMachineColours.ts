import type { Color, Machine } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { useFeatures } from "@/lib/features";
import { machineColours } from "./MachineBox";
import { fetchMachines, machinesKey } from "./queries";
import { useMachineBoxes } from "./useMachineBoxes";

/**
 * The colour of a machine, for the places outside the Machines app that name one: the first machine `is` says yes to. The
 * machines are read only where they may be, and only while `wanted`; without them nothing is marked.
 */
export function useMachineColour(
	wanted = true,
): (is: (machine: Machine) => boolean) => Color | undefined {
	const feature = useFeatures()?.includes("machines") === true;
	const levels = useAccess()?.levels;
	const on = wanted && feature && mayOpen(levels, "machines");
	const data = useQuery({
		queryKey: machinesKey,
		queryFn: fetchMachines,
		enabled: on,
		staleTime: 15_000,
		meta: { persist: true },
	}).data;
	const boxes = useMachineBoxes(on, false);
	const colourOf = useMemo(
		() => machineColours(boxes, data ?? []),
		[boxes, data],
	);
	return useCallback(
		(is: (machine: Machine) => boolean) => {
			const machine = on ? data?.find(is) : undefined;
			return machine && colourOf(machine);
		},
		[on, data, colourOf],
	);
}

/** The colour of the machine of that name. */
export function useMachineColourByName(
	wanted = true,
): (name: string) => Color | undefined {
	const colour = useMachineColour(wanted);
	return useCallback(
		(name: string) => colour((machine) => machine.name === name),
		[colour],
	);
}
