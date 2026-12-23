import type { BoxView, HostCapacity, IsoImage } from "@neo/shared";
import { useQueries } from "@tanstack/react-query";
import { capacityKey, isoListKey } from "@/features/machines/queries";
import type { BoxRoom } from "@/features/machines/wizard/StepWhere";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

const REFRESH_MS = 30_000;

/**
 * Whether the install image is in a box's library: there, missing, or not known yet (the library is being read, or the read
 * failed). "Not known" is its own answer; it never reads as "there".
 */
function imageOf(
	image: string | null,
	library: { data?: IsoImage[]; isError: boolean } | undefined,
): Pick<BoxRoom, "missingImage" | "imageRead"> {
	if (image === null) return {};
	if (library?.data)
		return library.data.some((i) => i.name === image)
			? {}
			: { missingImage: image };
	return { imageRead: library?.isError ? "failed" : "reading" };
}

/**
 * What every box has free, for the Where step and for the steps after it (the networks and the guest systems of the box that was
 * picked). This box's own is the one the wizard already holds; each other box that answers is asked for its own capacity, and,
 * for a machine that installs from an image, for its library, to see that the image is there.
 */
export function useRooms(o: {
	boxes: readonly BoxView[];
	capacity: HostCapacity;
	/** The image the machine installs from (an ISO or a disk image of the library), when it has one. */
	image: string | null;
	enabled: boolean;
}): Map<string, BoxRoom> {
	const others = o.boxes.filter((b) => b.id !== "local");
	const interval = useInFrontInterval(REFRESH_MS, capacityKey);
	const capacities = useQueries({
		queries: others.map((box) => ({
			queryKey: [...capacityKey, box.id],
			queryFn: (): Promise<HostCapacity> =>
				trpcClient.machines.capacity.query({ box: box.id }),
			enabled: o.enabled && box.link === "online",
			refetchInterval: interval,
		})),
	});
	const libraries = useQueries({
		queries: others.map((box) => ({
			queryKey: [...isoListKey, box.id],
			queryFn: (): Promise<IsoImage[]> =>
				trpcClient.iso.list.query({ box: box.id }),
			enabled: o.enabled && box.link === "online" && o.image !== null,
		})),
	});
	const rooms = new Map<string, BoxRoom>([["local", { capacity: o.capacity }]]);
	others.forEach((box, i) => {
		const capacity = capacities[i];
		const library = libraries[i];
		rooms.set(box.id, {
			capacity: capacity?.data,
			error: capacity?.isError ? errorText(capacity.error) : undefined,
			...imageOf(o.image, library),
		});
	});
	return rooms;
}
