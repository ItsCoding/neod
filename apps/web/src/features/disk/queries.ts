import type { JobView } from "@neo/shared";
import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { useInFrontInterval, useRefetchOnFront } from "@/lib/visible-interval";

export const FILESYSTEMS_KEY = ["disk", "filesystems"] as const;
export const DISK_KEY = ["disk"] as const;
export const STATUS_KEY = ["disk", "scan", "status"] as const;

/** The file systems are looked at again every half minute; a running scan is watched closer. */
const FILESYSTEMS_MS = 30_000;
const RUNNING_MS = 3_000;
const IDLE_MS = 20_000;

export function useFilesystems() {
	return useQuery({
		queryKey: FILESYSTEMS_KEY,
		queryFn: () => trpcClient.disk.filesystems.query(),
		refetchInterval: useInFrontInterval(FILESYSTEMS_MS, FILESYSTEMS_KEY),
	});
}

/** The running scan (or null) and the last run of every root; faster while a scan runs. */
export function useScanStatus() {
	const front = useRefetchOnFront(STATUS_KEY);
	return useQuery({
		queryKey: STATUS_KEY,
		queryFn: () => trpcClient.disk.scan.status.query(),
		refetchInterval: (query) =>
			front ? (query.state.data?.running ? RUNNING_MS : IDLE_MS) : false,
	});
}

export function useLatestScan(root: string | undefined) {
	return useQuery({
		queryKey: ["disk", "latest", root],
		queryFn: () => trpcClient.disk.latest.query({ root: root as string }),
		enabled: root !== undefined,
		refetchInterval: useInFrontInterval(IDLE_MS, ["disk", "latest", root]),
	});
}

export function useScanHistory(root: string | undefined) {
	return useQuery({
		queryKey: ["disk", "history", root],
		queryFn: () => trpcClient.disk.history.query({ root: root as string }),
		enabled: root !== undefined,
	});
}

/** One folder of a scan with `depth` levels below it. A scan never changes, so the answer is kept. */
export function useDiskNode(
	scanId: number | undefined,
	path: string | undefined,
	depth: number,
	enabled = true,
) {
	return useQuery({
		queryKey: ["disk", "node", scanId, path, depth],
		queryFn: () =>
			trpcClient.disk.node.query({
				scanId: scanId as number,
				path: path as string,
				depth,
			}),
		enabled: enabled && scanId !== undefined && path !== undefined,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

/** What changed under `path` between two scans of a root. */
export function useCompare(
	root: string | undefined,
	fromScanId: number | undefined,
	toScanId: number | undefined,
	path: string | undefined,
) {
	return useQuery({
		queryKey: ["disk", "compare", root, fromScanId, toScanId, path],
		queryFn: () =>
			trpcClient.disk.compare.query({
				root: root as string,
				fromScanId: fromScanId as number,
				toScanId: toScanId as number,
				path: path as string,
			}),
		enabled:
			root !== undefined &&
			fromScanId !== undefined &&
			toScanId !== undefined &&
			path !== undefined &&
			fromScanId !== toScanId,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

/** Who uses each of these folders, computed by the server now. */
export function useOwners(paths: readonly string[]) {
	const key = [...paths].sort();
	return useQuery({
		placeholderData: keepPreviousData,
		queryKey: ["disk", "owners", key],
		queryFn: () => trpcClient.disk.owners.query({ paths: key }),
		enabled: key.length > 0,
		staleTime: 60_000,
	});
}

/** Starts a scan of every local file system, or of one root, and refreshes the status; Stop ends the running one. */
export function useScanActions() {
	const queryClient = useQueryClient();
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: ["disk"] });
	};
	const start = useMutation({
		mutationFn: (root?: string) =>
			trpcClient.disk.scan.start.mutate(root === undefined ? {} : { root }),
		onSettled: refresh,
	});
	const stop = useMutation({
		mutationFn: () => trpcClient.disk.scan.stop.mutate(),
		onSettled: refresh,
	});
	return { start, stop };
}

export interface ScanLive {
	/** The scan that runs now, live (null when none). */
	running: JobView | null;
	/** A scan was asked for and its job is not here yet: the page shows "Starting" at once. */
	starting: boolean;
	/** How the scan that just ended ended (a failed or stopped one has a message to show; null while one runs or before any). */
	ended: JobView | null;
}

/**
 * What the scan is doing, live. The job of the scan is the one the server says runs (a nightly scan that is going when the page
 * opens) or the one this page just started (the answer of the start call carries its id, so there is no wait for the next
 * status poll). It is followed with `jobs.watch`; when it ends, every disk query is fetched again, so the new scan's pictures
 * are on the page without leaving it.
 */
export function useScanLive(
	start: { isPending: boolean; data?: { jobId: string } },
	status: { data?: { running: JobView | null } },
): ScanLive {
	const running = status.data?.running ?? null;
	const startedId = start.data?.jobId ?? null;
	const jobId = running?.id ?? startedId;
	const [finished, setFinished] = useState<JobView | null>(null);
	const watched = useWatchJob(jobId, {
		invalidate: [DISK_KEY],
		onDone: setFinished,
	});
	const followed = watched.job?.id === jobId ? watched.job : null;
	// The job the page follows has ended: the server's status may still say it runs until its next look.
	const over = followed !== null && watched.done;
	// A broken link (the session ended, the server restarted) shows nothing new: the status poll is the truth then, so a scan
	// that ended meanwhile does not stay on the screen as "Scanning".
	const linkBroken = watched.linkError !== null && !over;
	const live = over ? null : linkBroken ? running : (followed ?? running);
	const starting =
		start.isPending ||
		(live === null &&
			!over &&
			!linkBroken &&
			startedId !== null &&
			startedId === jobId);
	return {
		running: live,
		starting,
		ended:
			live !== null || start.isPending
				? null
				: finished !== null && (jobId === null || finished.id === jobId)
					? finished
					: null,
	};
}
