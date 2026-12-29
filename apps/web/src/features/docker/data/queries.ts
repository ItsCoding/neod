import type { DockerVolume, StackDataView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { stackHref } from "@/features/docker/format";
import { hasChoice } from "@/features/machines/places";
import { trpcClient } from "@/lib/trpc";

/** The end of an address that opens "Move data" on an app's Storage tab. */
export const MOVE_HASH = "move-data";
export const moveDataHref = (stack: string) =>
	`${stackHref(stack, "storage")}#${MOVE_HASH}`;

/** Under the volumes' key: what makes or removes a volume changes these too. */
export const dataKey = (name: string) =>
	["docker", "volumes", "data", name] as const;
const placesKey = ["docker", "data-places"] as const;
export const copiesKey = ["docker", "volumes", "data-copies"] as const;

/** Said of data neod has placed and the compose file no longer names. */
export const UNUSED = "the compose file does not use it now";

/** Where the data of an app lies, what stays and why, and its old copies. */
export const useStackData = (name: string, on = true) =>
	useQuery({
		queryKey: dataKey(name),
		queryFn: () => trpcClient.stacks.data.get.query({ name }),
		enabled: on,
		retry: false,
		// nothing tells how far a comparison is
		refetchInterval: (query) => (query.state.data?.comparing ? 5000 : false),
	});

/** The disks apps' data can lie on; nothing to choose from (one place, or no answer) is an empty list. */
export function useDataPlaces(on = true): StackDataView["places"] {
	const places = useQuery({
		queryKey: placesKey,
		queryFn: () => trpcClient.stacks.data.places.query(),
		enabled: on,
		retry: false,
	}).data;
	return places && hasChoice(places) ? places : [];
}

/** Every copy no app uses any more. */
export const useDataCopies = () =>
	useQuery({
		queryKey: copiesKey,
		queryFn: () => trpcClient.stacks.data.copies.query(),
		retry: false,
	});

/** What a volume neod gave an app is, in the words of its owner; null for any other volume. */
export function dataText(v: Pick<DockerVolume, "data">): string | null {
	if (!v.data) return null;
	const { state, stack, name, placeName } = v.data;
	if (state === "used") return `${name} of ${stack} · on ${placeName}`;
	if (state === "kept")
		return `Kept from the deleted app ${stack}: ${name} · on ${placeName}`;
	const which = {
		moved: "Old",
		unused: "Unused",
		tried: "Second",
		unfinished: "Unfinished",
	}[state];
	return `${which} copy of ${name} of ${stack} · on ${placeName}`;
}
