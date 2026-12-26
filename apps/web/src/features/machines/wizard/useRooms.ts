import type { BoxView, HostCapacity, IsoImage } from "@neo/shared";
import { useQueries } from "@tanstack/react-query";
import { boxOfImage } from "@/features/machines/library/image-boxes";
import { capacityKey, isoListKey } from "@/features/machines/queries";
import type { BoxRoom } from "@/features/machines/wizard/StepWhere";
import { imageFor, isUsable } from "@/features/machines/wizard/state";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

const REFRESH_MS = 30_000;

/** The image a machine is made from, as the Where step has to judge it. */
export type WantedImage = { name: string; kind: "iso" | "import" };

/**
 * What the image asks of a box: nothing (it is there), a copy or a read from another box, a broken copy in the way, no box that
 * has it, or not known yet (the library is being read, or the read failed). "Not known" never reads as "there".
 */
function imageAt(o: {
	image: WantedImage | null;
	box: BoxView;
	library: { data?: IsoImage[]; isError: boolean };
	all: readonly IsoImage[];
	boxName(id: string): string;
}): Pick<BoxRoom, "missingImage" | "bring" | "broken" | "imageRead"> {
	const { image, library } = o;
	if (image === null) return {};
	if (!library.data)
		return { imageRead: library.isError ? "failed" : "reading" };
	const here = library.data.filter((i) => i.name === image.name);
	if (here.some(isUsable)) return {};
	const half = here.find((i) => i.copying || i.incomplete);
	if (half)
		return {
			broken: {
				name: image.name,
				how: half.copying ? "copying" : "incomplete",
			},
		};
	const found = o.all.find(
		(i) => i.name === image.name && isUsable(i) && boxOfImage(i) !== o.box.id,
	);
	if (!found) return { missingImage: image.name };
	const from = imageFor(o.all, image.name, o.box.id).from ?? "local";
	return {
		bring: {
			name: image.name,
			from: o.boxName(from),
			bytes: found.sizeBytes,
			how: image.kind === "iso" ? "copy" : "read",
		},
	};
}

/**
 * What every box has free, for the Where step and for the steps after it (the networks and the guest systems of the box that was
 * picked). This box's own is the one the wizard already holds; each other box that answers is asked for its own capacity, and,
 * for a machine that is made from an image, for its library, to see whether the image is there.
 */
export function useRooms(o: {
	boxes: readonly BoxView[];
	capacity: HostCapacity;
	/** The image the machine is made from (an ISO or a disk image of the library), when it has one. */
	image: WantedImage | null;
	/** The images of every box, as the wizard lists them. */
	isos: IsoImage[];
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
	const boxName = (id: string) => o.boxes.find((b) => b.id === id)?.name ?? id;
	const rooms = new Map<string, BoxRoom>();
	const local = o.boxes.find((b) => b.id === "local");
	rooms.set("local", {
		capacity: o.capacity,
		...(local && o.enabled
			? imageAt({
					image: o.image,
					box: local,
					library: {
						data: o.isos.filter((i) => boxOfImage(i) === "local"),
						isError: false,
					},
					all: o.isos,
					boxName,
				})
			: {}),
	});
	others.forEach((box, i) => {
		const capacity = capacities[i];
		const library = libraries[i];
		rooms.set(box.id, {
			capacity: capacity?.data,
			error: capacity?.isError ? errorText(capacity.error) : undefined,
			...imageAt({
				image: o.image,
				box,
				library: {
					data: library?.data,
					isError: library?.isError ?? false,
				},
				all: o.isos,
				boxName,
			}),
		});
	});
	return rooms;
}
