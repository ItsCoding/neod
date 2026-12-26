import type { ActivityRow, BoxId, Color } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { stacksKey } from "@/features/docker/queries";
import { fetchMachines, machinesKey } from "@/features/machines/queries";
import { useMachineColour } from "@/features/machines/useMachineColours";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { useBoxId } from "./box-context";
import { hrefOf } from "./format";

/**
 * The colour of the machine a row is about. On a second box only a machine of that box counts: one of the same name here is
 * another machine.
 */
export function useRowColour(
	wanted: boolean,
	at?: BoxId,
): (name: string) => Color | undefined {
	const shown = useBoxId();
	const box = at ?? shown;
	const colour = useMachineColour(wanted);
	return useCallback(
		(name: string) =>
			colour(
				(machine) =>
					machine.name === name && (box === "local" || machine.box === box),
			),
		[colour, box],
	);
}

/**
 * Where the own page of a row's stack or machine is, or null. A box's row is linked only when the panel has that stack or
 * machine on that box: a link by name alone could open another computer's.
 */
export function useOwnerPage(at?: BoxId): (row: ActivityRow) => string | null {
	const shown = useBoxId();
	const box = at ?? shown;
	const features = useFeatures();
	const levels = useAccess()?.levels;
	const other = box !== "local";
	const stacks = useQuery({
		queryKey: stacksKey,
		queryFn: () => trpcClient.stacks.list.query(),
		enabled:
			other &&
			features?.includes("docker") === true &&
			mayOpen(levels, "docker"),
		staleTime: 15_000,
	}).data;
	const machines = useQuery({
		queryKey: machinesKey,
		queryFn: fetchMachines,
		enabled:
			other &&
			features?.includes("machines") === true &&
			mayOpen(levels, "machines"),
		staleTime: 15_000,
	}).data;
	return useCallback(
		(row: ActivityRow) => {
			const href = hrefOf(row);
			if (href === null || box === "local") return href;
			if (row.kind === "vm")
				return machines?.some((m) => m.name === row.name && m.box === box)
					? href
					: null;
			const stack = row.kind === "stack" ? row.key : row.stack;
			return stacks?.some((s) => s.name === stack && s.box === box)
				? href
				: null;
		},
		[box, stacks, machines],
	);
}
