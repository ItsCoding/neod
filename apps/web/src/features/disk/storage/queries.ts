import type { NasMount } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

export const MOUNTS_KEY = ["storage", "mounts"] as const;
/** The roles and display names of the shares, and the folder of each box (the storage rule's layout). */
export const LAYOUT_KEY = ["storage", "layout"] as const;
/** The folders neod uses and who uses them (Disk › Where things are). */
export const WHERE_KEY = ["storage", "where"] as const;
/** The server checks every share each minute; the page looks a little more often than that. */
const REFRESH_MS = 15_000;

export function useMounts(enabled = true) {
	return useQuery({
		queryKey: MOUNTS_KEY,
		queryFn: () => trpcClient.storage.mounts.list.query(),
		refetchInterval: REFRESH_MS,
		enabled,
	});
}

export function useLayout(enabled = true) {
	return useQuery({
		queryKey: LAYOUT_KEY,
		queryFn: () => trpcClient.storage.layout.get.query(),
		enabled,
	});
}

/** A share's state in words, and the kind of status dot for it. */
export function stateLabel(mount: NasMount): {
	kind: "running" | "stopped" | "warn" | "error";
	text: string;
} {
	switch (mount.status.state) {
		case "mounted":
			return { kind: "running", text: "Mounted" };
		case "unmounted":
			return { kind: "stopped", text: "Not mounted" };
		case "stalled":
			return { kind: "warn", text: "Not answering" };
		case "failed":
			return { kind: "error", text: "Failed" };
		case "missing":
			return { kind: "warn", text: "Unit missing" };
	}
}

export const sourceOf = (mount: NasMount): string =>
	`${mount.spec.server}:${mount.spec.export}`;

export const versionLabel = (version: string): string => `NFS v${version}`;
