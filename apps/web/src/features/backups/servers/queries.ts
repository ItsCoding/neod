import type {
	RemoteContainerView,
	RemoteProjectView,
	ScanEntry,
	ServerAddInput,
	ServerItemsInput,
	ServerListing,
	ServerPublicKey,
	ServerRef,
	ServerStats,
	ServerTestResult,
	ServerUpdateInput,
	ServerView,
} from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { refreshBackups } from "../queries";

// The data of the other servers (`backups.servers.*`, B6). Every key starts with "backups", so one invalidation after an action
// refreshes the sidebar and the items too. The private key is never in any answer: the key is only shown as its public half.

export const serversKey = ["backups", "servers", "list"] as const;
export const serverKey = (id: string) =>
	["backups", "servers", "server", id] as const;
export const serverStatsKey = (id: string) =>
	["backups", "servers", "stats", id] as const;
export const publicKeyKey = ["backups", "servers", "public-key"] as const;

const LIST_MS = 60_000;

export type ServersAnswer = {
	servers: ServerView[];
	localRsync: boolean;
	keyAvailable: boolean;
};

export function useServers() {
	return useQuery({
		queryKey: serversKey,
		queryFn: (): Promise<ServersAnswer> =>
			trpcClient.backups.servers.list.query(),
		refetchInterval: useInFrontInterval(LIST_MS, serversKey),
	});
}

export function useServer(id: string, enabled = true) {
	return useQuery({
		queryKey: serverKey(id),
		enabled,
		queryFn: (): Promise<ServerView> =>
			trpcClient.backups.servers.get.query({ id }),
		retry: false,
	});
}

/**
 * The disks of a server (one read-only `df` over SSH on the server's side, at most once a minute). The page does not wait for it:
 * the numbers show a dash until it has answered, and a server that cannot be asked says why in the answer.
 */
export function useServerStats(id: string, enabled = true) {
	return useQuery({
		queryKey: serverStatsKey(id),
		enabled,
		queryFn: (): Promise<ServerStats> =>
			trpcClient.backups.servers.stats.query({ id: id as never }),
		refetchInterval: useInFrontInterval(LIST_MS, serverStatsKey(id)),
		retry: false,
	});
}

/** neo's public key and the one-line command that adds it to a server; `available: false` while the key vault is off. */
export function usePublicKey(enabled = true) {
	return useQuery({
		queryKey: publicKeyKey,
		enabled,
		queryFn: (): Promise<ServerPublicKey> =>
			trpcClient.backups.servers.publicKey.query(),
		retry: false,
	});
}

/** The folders of a server, one level at a time. */
export function useRemoteListing(
	ref: ServerRef | null,
	path: string | undefined,
) {
	return useQuery({
		queryKey: ["backups", "servers", "browse", ref, path ?? null] as const,
		enabled: ref !== null,
		queryFn: (): Promise<ServerListing> =>
			trpcClient.backups.servers.browse.query({
				ref: ref as ServerRef,
				...(path ? { path } : {}),
			}),
		retry: false,
		gcTime: 0,
	});
}

/** The compose projects of a server, with what they hold. */
export function useRemoteProjects(ref: ServerRef | null) {
	return useQuery({
		queryKey: ["backups", "servers", "projects", ref] as const,
		enabled: ref !== null,
		queryFn: (): Promise<RemoteProjectView[]> =>
			trpcClient.backups.servers.projects.query({ ref: ref as ServerRef }),
		retry: false,
		gcTime: 0,
	});
}

/** The containers of a server that Compose did not start, with what they hold. */
export function useRemoteContainers(ref: ServerRef | null) {
	return useQuery({
		queryKey: ["backups", "servers", "containers", ref] as const,
		enabled: ref !== null,
		queryFn: (): Promise<RemoteContainerView[]> =>
			trpcClient.backups.servers.containers.query({ ref: ref as ServerRef }),
		retry: false,
		gcTime: 0,
	});
}

/** The actions on servers. Each refreshes the app when it is done; a confirmation of the owner's password is asked for when needed. */
export function useServerActions() {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const done = () => void refreshBackups(queryClient);
	const test = useMutation({
		mutationFn: (ref: ServerRef): Promise<ServerTestResult> =>
			retry(() => trpcClient.backups.servers.test.mutate(ref)),
		// a saved server keeps what its last test said
		onSuccess: (_result, ref) => {
			if ("id" in ref) done();
		},
	});
	const trustHostKey = useMutation({
		mutationFn: (input: { id: string; fingerprint: string }) =>
			retry(() =>
				trpcClient.backups.servers.trustHostKey.mutate(input as never),
			),
		onSuccess: done,
	});
	const add = useMutation({
		mutationFn: (input: ServerAddInput) =>
			retry(() => trpcClient.backups.servers.add.mutate(input)),
		onSuccess: done,
	});
	const update = useMutation({
		mutationFn: (input: ServerUpdateInput) =>
			retry(() => trpcClient.backups.servers.update.mutate(input)),
		onSuccess: done,
	});
	const addItems = useMutation({
		mutationFn: (input: ServerItemsInput) =>
			retry(() => trpcClient.backups.servers.addItems.mutate(input)),
		onSuccess: done,
	});
	const remove = useMutation({
		mutationFn: (input: { id: string; confirm: string }) =>
			retry(() => trpcClient.backups.servers.remove.mutate(input as never)),
		onSuccess: done,
	});
	// "Scan now": what the server has that is not backed up; a server that says no is told in the answer, not thrown
	const scan = useMutation({
		mutationFn: (id: string): Promise<ServerView> =>
			retry(() => trpcClient.backups.servers.scan.mutate({ id } as never)),
		onSuccess: done,
	});
	const ignore = useMutation({
		mutationFn: (input: { id: string; entry: ScanEntry; ignore: boolean }) =>
			retry(() => trpcClient.backups.servers.ignore.mutate(input as never)),
		onSuccess: done,
	});
	// names left out: everything that is not backed up and not ignored
	const backUpFound = useMutation({
		mutationFn: (input: { id: string; names?: ScanEntry[] }) =>
			retry(() =>
				trpcClient.backups.servers.backUpFound.mutate({
					...input,
					backupNow: true,
				} as never),
			),
		onSuccess: done,
	});
	return {
		test,
		trustHostKey,
		add,
		update,
		addItems,
		remove,
		scan,
		ignore,
		backUpFound,
	};
}

/** Whether an item of another server belongs to a server that was removed (the item and its backups stay, switched off). */
export function useServerRemoved(item: { group: string }): boolean {
	const servers = useServers();
	if (!item.group.startsWith("server:") || !servers.data) return false;
	return !servers.data.servers.some((s) => item.group === `server:${s.id}`);
}

/** Why nothing is restored onto a server that was removed (the server refuses it too); its backups stay open to Browse and download. */
export const SERVER_GONE_RESTORE =
	"This server was removed, so its backups cannot be restored to it. You can still browse them and download from them";

/** The reason Restore is not offered for an item of a removed server, or undefined. Asked before the sheet, not at its end. */
export function useRestoreGoneReason(item: {
	group: string;
}): string | undefined {
	return useServerRemoved(item) ? SERVER_GONE_RESTORE : undefined;
}

/** Deletes the item of a removed server (its full name typed): its backups are forgotten. */
export function useRemoveServerItem() {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	return useMutation({
		mutationFn: (input: { id: string; confirm: string }) =>
			retry(() => trpcClient.backups.servers.removeItem.mutate(input as never)),
		onSuccess: () => void refreshBackups(queryClient),
	});
}
