import type { Machine } from "@neo/shared";
import type { QueryClient } from "@tanstack/react-query";
import { machinesKey } from "@/features/machines/queries";

/** What of a machine's entry in the list decides whether it is worth asking again. */
export type MachineFacts = Pick<Machine, "id" | "state" | "ip" | "offline">;

export const stampFacts = (machine: MachineFacts) =>
	`${machine.state}|${machine.ip ?? ""}|${machine.offline}`;

/** The stamp of a machine of the list as it is now; "" while the list is not there. */
export function stampOf(client: QueryClient, machineId: string): string {
	const machine = client
		.getQueryData<Machine[]>(machinesKey)
		?.find((m) => m.id === machineId);
	return machine ? stampFacts(machine) : "";
}
