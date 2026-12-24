import { parseRefusal, type VolumePlace } from "@neo/shared";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useAccess } from "@/features/access/useAccess";
import { volumePlacesKey, volumesKey } from "@/features/docker/queries";
import { errorText } from "@/features/settings/format";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";

// sent alone: a batch answers when its last call does, and only a call of its own is closed by an abort
const ALONE = { context: { skipBatch: true } };

/** How old the list may be where only rows are drawn from it, and where it decides about a download. */
const SHOWN_MS = 60_000;
const DECIDING_MS = 5_000;
/** How long a download waits for the list that decides about it. */
const DECIDING_WAIT_MS = 5_000;

const places = {
	queryKey: volumePlacesKey,
	queryFn: (): Promise<VolumePlace[]> =>
		trpcClient.docker.volumes.places.query(undefined, ALONE),
};

const read = (client: QueryClient, maxAge: number) =>
	client.fetchQuery({
		...places,
		staleTime: maxAge,
		// a browser that is offline gets an error at once, not a read that waits for the network
		networkMode: "always",
		retry: false,
	});

/** Reads the list again where it has grown old: a window that is left open keeps it for as long as it likes. */
export const readOldVolumePlaces = (client: QueryClient) =>
	// what goes wrong is shown by whoever draws the list
	void read(client, SHOWN_MS).catch(() => {});

/**
 * The list as it is now, a few seconds old at most. Undefined where it cannot be read or does not come in time: nobody then
 * knows who writes, which is not the same as nobody writing.
 * A read that began before is given up: it may tell of a time before the click.
 */
export const currentVolumePlaces = (
	client: QueryClient,
): Promise<VolumePlace[] | undefined> =>
	Promise.race([
		client
			.cancelQueries({ queryKey: volumePlacesKey, exact: true })
			.then(() => read(client, DECIDING_MS)),
		new Promise<undefined>((late) => setTimeout(late, DECIDING_WAIT_MS)),
	]).catch(() => undefined);

/** What stands where there is no list: a refusal of this network is said as it is, anything else is Docker not answering. */
export function placesTrouble(error: unknown): {
	title: string;
	text?: string;
} {
	const text = errorText(error);
	return parseRefusal(text)
		? { title: text }
		: { title: "Docker does not answer", text };
}

/** Docker is on and this network may at least see it; undefined while the server has not said. */
export function useVolumesOn(): boolean | undefined {
	const features = useFeatures();
	const level = useAccess()?.levels?.docker;
	if (level === "hidden") return false;
	return features?.includes("docker");
}

/** This server's volumes by owner. No polling. */
export function useVolumePlaces() {
	return useQuery({
		...places,
		enabled: useVolumesOn() === true,
		staleTime: SHOWN_MS,
		retry: false,
	});
}

/** The sizes by volume name: Docker walks every volume for them, so they are asked for only where they are shown. */
export function useVolumeSizes(): Map<string, number | null> {
	const volumes = useQuery({
		queryKey: volumesKey,
		queryFn: () => trpcClient.docker.volumes.list.query(undefined, ALONE),
		staleTime: 5 * 60_000,
		retry: false,
		refetchOnWindowFocus: false,
	});
	return new Map((volumes.data ?? []).map((v) => [v.name, v.sizeBytes]));
}
