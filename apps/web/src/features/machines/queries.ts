import type {
	HostCapacity,
	Machine,
	MachinesEvent,
	PublicHostname,
	WebAddressEntry,
} from "@neo/shared";
import { type QueryClient, useQueries, useQuery } from "@tanstack/react-query";
import {
	machineHostnamesKey,
	pendingHostnames,
	pollWhileUnsettled,
} from "@/features/docker/tunnel";
import { neoCode } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { type RouterOutputs, trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

/** `machines.list` and the `machines.watch` cache share this key; the subscription writes into it. */
export const machinesKey = ["machines", "list"] as const;
export const capacityKey = ["machines", "capacity"] as const;
export const isoListKey = ["iso", "list"] as const;

export const webAddressListKey = ["machines", "webAddress"] as const;

/** The order of the cached list: by name, for the first paint and for every live change (P-50: one sort, not two). */
export const sortMachines = (list: Machine[]): Machine[] =>
	[...list].sort((a, b) => a.name.localeCompare(b.name));

export const fetchMachines = async (): Promise<
	RouterOutputs["machines"]["list"]
> => sortMachines(await trpcClient.machines.list.query());

/** How often the host's capacity is read again while the page is in front: what other tools assign is not on the watch. */
const CAPACITY_REFRESH_MS = 30_000;

export function useCapacity() {
	return useQuery({
		queryKey: capacityKey,
		queryFn: (): Promise<HostCapacity> => trpcClient.machines.capacity.query(),
		refetchInterval: useInFrontInterval(CAPACITY_REFRESH_MS, capacityKey),
	});
}

/**
 * The host's capacity (threads and memory assigned, room left) is read again. After every change that moves what is assigned
 * to machines: create, clone, delete, hardware, disk size (P-19). The sidebar, the list's capacity card and the wizard's
 * "Fits." check all read it.
 */
export function refreshCapacity(queryClient: QueryClient) {
	return queryClient.invalidateQueries({ queryKey: capacityKey });
}

/**
 * Whether one `machines.watch` event moves what is assigned to machines: a machine that appears or goes, or one whose threads,
 * memory or disk size changed. A usage reading (CPU, memory used) does not. A snapshot compares with the cached list.
 */
export function capacityChanged(
	before: Machine[] | undefined,
	event: MachinesEvent,
): boolean {
	if (before === undefined) return false;
	const assigned = (m: Machine) =>
		`${m.vcpus}|${m.memoryMiB}|${m.maxMemoryMiB}|${m.diskCapacityBytes}`;
	const known = new Map(before.map((m) => [m.name, assigned(m)]));
	switch (event.kind) {
		case "upsert":
			return known.get(event.machine.name) !== assigned(event.machine);
		case "remove":
			return known.has(event.name);
		case "snapshot":
			return (
				event.machines.length !== before.length ||
				event.machines.some((m) => known.get(m.name) !== assigned(m))
			);
	}
}

/** The web addresses of the machines by machine name; empty while the features are off (nothing is asked then). */
export function useWebAddresses(): Map<string, WebAddressEntry> {
	const features = useFeatures();
	const on =
		(features?.includes("gateway") ?? false) &&
		(features?.includes("machines.web-address") ?? false);
	const list = useQuery({
		queryKey: webAddressListKey,
		queryFn: () => trpcClient.machines.webAddress.list.query(),
		enabled: on,
	});
	// a machine can have several addresses: the table links the first one (the list is in creation order)
	const byMachine = new Map<string, WebAddressEntry>();
	for (const entry of on ? (list.data ?? []) : [])
		if (!byMachine.has(entry.name)) byMachine.set(entry.name, entry);
	return byMachine;
}

/** The library of every box that answers; each image says which box it is on (none: this server). */
export function useIsoList() {
	return useQuery({
		queryKey: isoListKey,
		queryFn: () => trpcClient.iso.list.query({ boxes: true }),
	});
}

/**
 * The boxes of `boxes` whose library could not be read. The list of every box leaves such a box out, so each is also asked by
 * itself (the same question the wizard asks): its library is then named as unread and never shown as empty.
 */
export function useUnreadLibraries(boxes: readonly string[]): Set<string> {
	const answers = useQueries({
		queries: boxes.map((box) => ({
			queryKey: [...isoListKey, box],
			queryFn: () => trpcClient.iso.list.query({ box }),
		})),
	});
	return new Set(boxes.filter((_, i) => answers[i]?.isError));
}

/** Applies one `machines.watch` event to the cached list (kept in the order of `sortMachines`, as the first read is). */
export function applyMachinesEvent(
	list: Machine[] | undefined,
	event: MachinesEvent,
): Machine[] {
	const current = list ?? [];
	switch (event.kind) {
		case "snapshot":
			return sortMachines(event.machines);
		case "upsert": {
			const { machine } = event;
			return sortMachines(
				current.some((m) => m.name === machine.name)
					? current.map((m) => (m.name === machine.name ? machine : m))
					: [...current, machine],
			);
		}
		case "remove":
			return current.filter((m) => m.name !== event.name);
	}
}

/** `machines.hostnames.list`: the public Cloudflare names of one machine. Asked for only when `enabled`. */
export function useMachineHostnames(name: string, enabled: boolean) {
	return useQuery({
		queryKey: machineHostnamesKey(name),
		queryFn: (): Promise<PublicHostname[]> =>
			trpcClient.machines.hostnames.list.query({ name }),
		enabled,
		refetchInterval: pollWhileUnsettled<PublicHostname[]>(pendingHostnames),
		// "publishing is off" does not get better by asking again
		retry: (count, error) => neoCode(error) !== "UNAVAILABLE" && count < 2,
	});
}
