import type { BoxId, JobView } from "@neo/shared";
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

// Every key about a root holds the computer: `/` is a root of each, and two of them must not share an answer.
const filesystemsKey = (box: BoxId) => ["disk", "filesystems", box] as const;
export const DISK_KEY = ["disk"] as const;
const statusKey = (box: BoxId) => ["disk", "scan", "status", box] as const;

/** This server is not named to the server: it is what is meant without a name. */
const of = (box: BoxId): { box?: BoxId } => (box === "local" ? {} : { box });

/** The file systems are looked at again every half minute; a running scan is watched closer. */
const FILESYSTEMS_MS = 30_000;
const RUNNING_MS = 3_000;
const IDLE_MS = 20_000;

export function useFilesystems(box: BoxId = "local") {
	const key = filesystemsKey(box);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.disk.filesystems.query(of(box)),
		refetchInterval: useInFrontInterval(FILESYSTEMS_MS, key),
	});
}

/** The running scan of a computer (or null) and the last run of every root; faster while a scan runs. */
export function useScanStatus(box: BoxId) {
	const key = statusKey(box);
	const front = useRefetchOnFront(key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.disk.scan.status.query(of(box)),
		refetchInterval: (query) =>
			front ? (query.state.data?.running ? RUNNING_MS : IDLE_MS) : false,
	});
}

export function useLatestScan(box: BoxId, root: string | undefined) {
	const key = ["disk", "latest", box, root];
	return useQuery({
		queryKey: key,
		queryFn: () =>
			trpcClient.disk.latest.query({ ...of(box), root: root as string }),
		enabled: root !== undefined,
		refetchInterval: useInFrontInterval(IDLE_MS, key),
	});
}

export function useScanHistory(box: BoxId, root: string | undefined) {
	return useQuery({
		queryKey: ["disk", "history", box, root],
		queryFn: () =>
			trpcClient.disk.history.query({ ...of(box), root: root as string }),
		enabled: root !== undefined,
	});
}

/** One folder of a scan with `depth` levels below it. A scan is of one computer and never changes, so the answer is kept. */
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
	box: BoxId,
	root: string | undefined,
	fromScanId: number | undefined,
	toScanId: number | undefined,
	path: string | undefined,
) {
	return useQuery({
		queryKey: ["disk", "compare", box, root, fromScanId, toScanId, path],
		queryFn: () =>
			trpcClient.disk.compare.query({
				...of(box),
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
export function useOwners(box: BoxId, paths: readonly string[]) {
	const key = [...paths].sort();
	return useQuery({
		placeholderData: keepPreviousData,
		queryKey: ["disk", "owners", box, key],
		queryFn: () => trpcClient.disk.owners.query({ ...of(box), paths: key }),
		enabled: key.length > 0,
		staleTime: 60_000,
	});
}

/** Starts a scan of every local file system of a computer, or of one root, and refreshes the status; Stop ends the running one. */
export function useScanActions(box: BoxId) {
	const queryClient = useQueryClient();
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: ["disk"] });
	};
	const start = useMutation({
		mutationFn: (root?: string) =>
			trpcClient.disk.scan.start.mutate({
				...of(box),
				...(root === undefined ? {} : { root }),
			}),
		onSettled: refresh,
	});
	const stop = useMutation({
		mutationFn: () => trpcClient.disk.scan.stop.mutate(of(box)),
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
