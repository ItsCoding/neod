import type {
	DockerBackupRun,
	DockerBackupSettings,
	NasMount,
	RestorePoint,
	Stack,
	StackBackupConfig,
} from "@neo/shared";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { stacksKey } from "@/features/docker/queries";
import { trpcClient } from "@/lib/trpc";

export const dockerSettingsKey = ["backups", "docker", "settings"] as const;
export const dockerRunsKey = ["backups", "docker", "runs"] as const;
export const dockerStackKey = (name: string) =>
	["backups", "docker", "stack", name] as const;
export const dockerPointsKey = (name: string) =>
	["backups", "docker", "points", name] as const;
export const mountsKey = ["storage", "mounts"] as const;

export function useDockerSettings(enabled = true) {
	return useQuery({
		queryKey: dockerSettingsKey,
		enabled,
		queryFn: (): Promise<DockerBackupSettings> =>
			trpcClient.backups.docker.get.query(),
	});
}

/** The runs of every stack, newest first. Refreshes quickly while one is running. */
export function useDockerRuns(enabled = true) {
	return useQuery({
		queryKey: dockerRunsKey,
		enabled,
		queryFn: (): Promise<DockerBackupRun[]> =>
			trpcClient.backups.docker.runs.query({ limit: 200 }),
		refetchInterval: (query) =>
			query.state.data?.some((run) => run.result === "running")
				? 3_000
				: 30_000,
	});
}

export function useStackBackupConfig(name: string) {
	return useQuery({
		queryKey: dockerStackKey(name),
		queryFn: (): Promise<StackBackupConfig> =>
			trpcClient.backups.docker.stack.get.query({ name }),
	});
}

export function useRestorePoints(name: string, enabled: boolean) {
	return useQuery({
		queryKey: dockerPointsKey(name),
		enabled,
		queryFn: (): Promise<RestorePoint[]> =>
			trpcClient.backups.docker.restorePoints.query({ stack: name }),
		gcTime: 0,
	});
}

/** The stacks (the same list the Docker pages use). */
export function useBackupStacks() {
	return useQuery({
		queryKey: stacksKey,
		queryFn: (): Promise<Stack[]> => trpcClient.stacks.list.query(),
	});
}

/** The NAS shares with their state: the target's share going away is a banner, not a surprise. */
export function useMounts() {
	return useQuery({
		queryKey: mountsKey,
		queryFn: (): Promise<NasMount[]> => trpcClient.storage.mounts.list.query(),
		refetchInterval: 30_000,
	});
}

export function refreshDockerBackups(queryClient: QueryClient) {
	return Promise.all([
		queryClient.invalidateQueries({ queryKey: dockerSettingsKey }),
		queryClient.invalidateQueries({ queryKey: dockerRunsKey }),
		queryClient.invalidateQueries({ queryKey: ["backups", "list"] }),
	]);
}
