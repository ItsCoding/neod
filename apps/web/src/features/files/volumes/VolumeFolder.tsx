import {
	VOLUME_FILES,
	type VolumeFilesListing,
	type VolumeTextResult,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { startDownload } from "@/features/files/useDownload";
import { trpcClient } from "@/lib/trpc";

/**
 * What looking into a volume is made of, for Files and for the dialog of Docker > Volumes: one folder read by a throwaway
 * container, and a file fetched through a one-time link.
 */

/** Runs a call again after a confirmation, where the server asks for one. */
export type Retry = <T>(run: () => Promise<T>) => Promise<T>;
const once: Retry = (run) => run();

export const joinPath = (dir: string, name: string) =>
	dir === "/" ? `/${name}` : `${dir}/${name}`;

// sent alone: a call that reads a file answers when the file is read, and only a call of its own is closed by an abort
const ALONE = { context: { skipBatch: true } };

/** The address a ticket stands for. */
const ticketHref = (ticket: string) =>
	`${VOLUME_FILES.DOWNLOAD_PATH}?ticket=${encodeURIComponent(ticket)}`;

/** The text of a file of a volume. The signal stops the container that reads it. */
export const volumeText = (
	volume: string,
	path: string,
	signal?: AbortSignal,
): Promise<VolumeTextResult> =>
	trpcClient.docker.volumes.files.openText.mutate(
		{ volume, path },
		{ ...ALONE, ...(signal ? { signal } : {}) },
	);

/** A link that shows a picture, a video, a sound or a PDF of a volume. The signal stops the check behind it. */
export const volumeLink = async (
	volume: string,
	path: string,
	signal?: AbortSignal,
) => {
	const prepared = await trpcClient.docker.volumes.files.prepareDownload.mutate(
		{ volume, path, show: true },
		{ ...ALONE, ...(signal ? { signal } : {}) },
	);
	return ticketHref(prepared.ticket);
};

export function useVolumeListing(
	volume: string,
	path: string,
	retry: Retry = once,
) {
	return useQuery({
		queryKey: ["docker", "volume-files", volume, path],
		// with the signal: leaving while it loads stops the container that reads
		queryFn: ({ signal }) =>
			retry(() =>
				trpcClient.docker.volumes.files.list.query(
					{ volume, path },
					{ signal, context: { skipBatch: true } },
				),
			),
		retry: false,
		// a folder is read by a container: not again on every focus
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});
}

export function useVolumeDownload(volume: string, retry: Retry = once) {
	const toast = useToast();
	/** The path being prepared. */
	const [busy, setBusy] = useState<string | null>(null);
	const download = async (path: string) => {
		setBusy(path);
		try {
			const prepared = await retry(() =>
				trpcClient.docker.volumes.files.prepareDownload.mutate({
					volume,
					path,
				}),
			);
			startDownload(ticketHref(prepared.ticket));
		} catch (error) {
			toast.error("Could not download that", error);
		} finally {
			setBusy(null);
		}
	};
	return { busy, download };
}

/** What a listing left out. */
export function ListingNotes({
	listing,
	className,
}: {
	listing: VolumeFilesListing | undefined;
	className: string;
}) {
	return (
		<>
			{listing?.truncated ? (
				<p className={className}>
					Only the first {VOLUME_FILES.LIST_MAX_ENTRIES.toLocaleString()}{" "}
					entries are shown.
				</p>
			) : null}
			{listing && listing.unshown > 0 ? (
				<p className={className}>
					{listing.unshown}{" "}
					{listing.unshown === 1 ? "entry has" : "entries have"} a name that
					cannot be shown here.
				</p>
			) : null}
		</>
	);
}
