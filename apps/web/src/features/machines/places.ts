import {
	type Disk,
	type HostCapacity,
	type MachinePlace,
	type MachinePlaceView,
	placeOfPool,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { formatBytes } from "@/features/machines/format";
import { capacityKey } from "@/features/machines/queries";
import { trpcClient } from "@/lib/trpc";

/** Under the capacity's key: what changes the room of the machine storage changes the room of a data disk too. */
export const placesKey = [...capacityKey, "places"] as const;

/** Where the disks of this server's machines can lie. `on` is false for a machine of another box, which has one place only. */
export function usePlaces(on = true) {
	return useQuery({
		queryKey: placesKey,
		queryFn: (): Promise<MachinePlaceView[]> =>
			trpcClient.machines.places.query(),
		enabled: on,
	});
}

/** There is a data disk to choose: with the system disk alone nothing is asked. */
export const hasChoice = (places: MachinePlaceView[] | undefined): boolean =>
	(places?.length ?? 0) > 1;

const roomText = (p: MachinePlaceView): string =>
	!p.ready
		? "not connected"
		: p.freeBytes === null
			? "room not known"
			: `${formatBytes(p.freeBytes)} free`;

/** The places as choices; one that is not connected is shown and cannot be chosen. */
export const placeOptions = (
	places: MachinePlaceView[],
	without?: MachinePlace | null,
) =>
	places
		.filter((p) => p.place !== without)
		.map((p) => ({
			value: p.place,
			label: `${p.name} · ${roomText(p)}`,
			disabled: !p.ready,
		}));

/** The place a disk lies in, or null when neod does not manage the folder. */
export const placeOfDisk = (disk: Pick<Disk, "pool">): MachinePlace | null =>
	placeOfPool(disk.pool);

/** What the owner calls the place of a disk. */
export function placeText(
	place: MachinePlace,
	places: MachinePlaceView[] | undefined,
): string {
	const seen = places?.find((p) => p.place === place);
	const name =
		seen?.name ??
		(place === "system" ? "System disk" : `Disk ${place.slice(4)}`);
	return seen && !seen.ready ? `${name} (not connected)` : name;
}

/** neod can move it: a file in a format it copies, not a whole drive or a partition. */
export const movable = (
	disk: Pick<Disk, "path" | "format" | "readonly">,
): boolean =>
	!disk.readonly &&
	(disk.format === "qcow2" || disk.format === "raw") &&
	!disk.path.startsWith("/dev/");

/** The capacity as a machine on this place meets it: its processor and memory, and the room of that disk. */
export function capacityOn(
	capacity: HostCapacity,
	places: MachinePlaceView[] | undefined,
	place: MachinePlace,
): HostCapacity {
	if (place === "system") return capacity;
	const at = places?.find((p) => p.place === place);
	const total = at?.totalBytes ?? 0;
	const free = at?.ready ? (at.freeBytes ?? 0) : 0;
	return {
		...capacity,
		pool: {
			capacityBytes: total,
			allocationBytes: Math.max(0, total - free),
			availableBytes: free,
		},
	};
}
