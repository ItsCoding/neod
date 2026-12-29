import type {
	Container,
	Deployment,
	DockerNetwork,
	DockerVolume,
	EnvSummary,
	FilesStatus,
	ImageBuild,
	ImageInfo,
	ImageProject,
	Registry,
	Revision,
} from "@neo/shared";
import {
	keepPreviousData,
	type QueryClient,
	useQuery,
} from "@tanstack/react-query";
import { useFeatureIds } from "@/features/machines/detail/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval, useRefetchOnFront } from "@/lib/visible-interval";

/** `stacks.list` and the `stacks.watch` cache share this key; the subscription replaces the data on every snapshot. */
export const stacksKey = ["docker", "stacks"] as const;
export const stackDetailKey = (name: string) =>
	["docker", "stack", name] as const;
export const containersKey = ["docker", "containers"] as const;
export const imagesKey = ["docker", "images"] as const;
export const volumesKey = ["docker", "volumes"] as const;
/** The volumes by app that Files lists. Apart from `volumesKey`: what is under that one is rewritten as lists of volumes. */
export const volumePlacesKey = ["docker", "volume-places"] as const;
/** The Storage tab of every stack: it lists the stack's volumes. */
const storageKey = ["docker", "storage"] as const;
export const stackStorageKey = (name: string) => [...storageKey, name] as const;
/** After what makes or removes a volume, or changes which container uses one: every list of volumes is read again. */
export const refreshVolumes = (client: QueryClient) => {
	void client.invalidateQueries({ queryKey: volumesKey });
	void client.invalidateQueries({ queryKey: volumePlacesKey });
	void client.invalidateQueries({ queryKey: storageKey });
};
export const networksKey = ["docker", "networks"] as const;
export const registriesKey = ["docker", "registries"] as const;
export const cloudflareKey = ["docker", "cloudflare"] as const;
export const sharesKey = ["docker", "shares"] as const;

/** Containers refresh on a short timer: there is no Docker event stream on the wire, only `stacks.watch`. */
const LIST_REFRESH_MS = 5000;

/**
 * A list of the Docker app: of every box when there is another one, else of this server only. The merged list has its own key
 * (under `base`, so what refreshes `base` refreshes it too): a caller that asks about this server alone (`everywhere` off)
 * never reads a box's entries from the cache. Nothing is asked while the boxes are still being read.
 */
function useList<T>(
	base: readonly string[],
	ms: number,
	read: (input: { boxes: true } | undefined) => Promise<T[]>,
	{ everywhere = true, wanted = true } = {},
) {
	const { multi, pending } = useMachineBoxes(everywhere);
	const queryKey = multi ? [...base, "boxes"] : base;
	return useQuery({
		queryKey,
		queryFn: () => read(multi ? { boxes: true } : undefined),
		enabled: wanted && !pending,
		// the list of this server stays on screen while the one of every box is read
		placeholderData: multi ? keepPreviousData : undefined,
		refetchInterval: useInFrontInterval(ms, queryKey),
	});
}

/** `wanted` false: a caller that has nothing to do with the containers now. */
export function useContainers({ wanted = true } = {}) {
	return useList<Container>(
		containersKey,
		LIST_REFRESH_MS,
		(boxes) => trpcClient.docker.containers.list.query({ all: true, ...boxes }),
		{ wanted },
	);
}

/** This server's images; `everywhere` (the Docker app's own lists) adds those of the other boxes. */
export function useImages({ everywhere = false } = {}) {
	return useList<ImageInfo>(
		imagesKey,
		LIST_REFRESH_MS * 3,
		(boxes) => trpcClient.docker.images.list.query(boxes),
		{ everywhere },
	);
}

export function useVolumes() {
	return useList<DockerVolume>(volumesKey, LIST_REFRESH_MS * 3, (boxes) =>
		trpcClient.docker.volumes.list.query(boxes),
	);
}

export function useNetworks() {
	return useList<DockerNetwork>(networksKey, LIST_REFRESH_MS * 3, (boxes) =>
		trpcClient.docker.networks.list.query(boxes),
	);
}

export function useRegistries() {
	return useQuery({
		queryKey: registriesKey,
		queryFn: (): Promise<Registry[]> =>
			trpcClient.docker.registries.list.query(),
	});
}

/** The image projects; every project's own keys start with this one, so invalidating it refreshes them all. */
export const imageProjectsKey = ["docker", "image-projects"] as const;
export const imageProjectKey = (name: string) =>
	[...imageProjectsKey, name] as const;
export const imageBuildsKey = (name: string) =>
	[...imageProjectKey(name), "builds"] as const;

export function useImageProjects() {
	return useQuery({
		queryKey: imageProjectsKey,
		queryFn: (): Promise<ImageProject[]> =>
			trpcClient.imageProjects.list.query(),
		refetchInterval: useInFrontInterval(LIST_REFRESH_MS * 3, imageProjectsKey),
	});
}

/** One project; the stale-stack count and the base-image hint change by themselves, so it refreshes. */
export function useImageProject(name: string) {
	return useQuery({
		queryKey: imageProjectKey(name),
		queryFn: (): Promise<ImageProject> =>
			trpcClient.imageProjects.get.query({ name }),
		refetchInterval: useInFrontInterval(
			LIST_REFRESH_MS * 3,
			imageProjectKey(name),
		),
	});
}

/** The builds, newest first. Refreshes quickly while one is queued or running, so it ends on screen. */
export function useImageBuilds(name: string) {
	const front = useRefetchOnFront(imageBuildsKey(name));
	return useQuery({
		queryKey: imageBuildsKey(name),
		queryFn: (): Promise<ImageBuild[]> =>
			trpcClient.imageProjects.builds.query({ name }),
		refetchInterval: (query) =>
			front &&
			query.state.data?.some(
				(b) => b.state === "queued" || b.state === "running",
			)
				? 2000
				: false,
	});
}

/** The `docker.*` sub-features. Parts of the UI that need one are not rendered without it, never shown disabled. */
export function useDockerFeatures() {
	const ids = useFeatureIds().data;
	const has = (id: string) => ids?.some((f) => f === id) ?? false;
	return {
		loaded: ids !== undefined,
		git: has("docker.git"),
		tunnel: has("docker.tunnel"),
		nas: has("docker.nas"),
		backups: has("docker.backups"),
	};
}

export const composeKey = (name: string) =>
	["docker", "compose", name] as const;
export const envKey = (name: string) => ["docker", "env", name] as const;
export const revisionsKey = (name: string) =>
	["docker", "revisions", name] as const;
export const filesStatusKey = (name: string) =>
	["docker", "files-status", name] as const;
export const filesDiffKey = (name: string, rev: number, path: string) =>
	["docker", "files-diff", name, rev, path] as const;
export const filesRestorePlanKey = (name: string, rev: number) =>
	["docker", "files-restore-plan", name, rev] as const;

/** How often the Files tab compares the folder with the deployed snapshot while it is open. */
const FILES_STATUS_REFRESH_MS = 15_000;

/** `stacks.filesStatus`: the folder against the deployed revision's snapshot (inline stacks only). */
export function useFilesStatus(name: string, enabled: boolean) {
	return useQuery({
		queryKey: filesStatusKey(name),
		queryFn: (): Promise<FilesStatus> =>
			trpcClient.stacks.filesStatus.query({ name }),
		enabled,
		refetchInterval: useInFrontInterval(
			FILES_STATUS_REFRESH_MS,
			filesStatusKey(name),
		),
		refetchOnWindowFocus: true,
	});
}

/** `stacks.env.list`: variables (secrets without values), missing and unused names, the "applies on redeploy" flag. */
export function useStackEnv(name: string) {
	return useQuery({
		queryKey: envKey(name),
		queryFn: (): Promise<EnvSummary> =>
			trpcClient.stacks.env.list.query({ name }),
	});
}

/** `stacks.revisions`: the deploy history, newest first. */
export function useRevisions(name: string) {
	return useQuery({
		queryKey: revisionsKey(name),
		queryFn: (): Promise<Revision[]> =>
			trpcClient.stacks.revisions.query({ name, limit: 50 }),
	});
}

export const deploymentsKey = (name: string) =>
	["docker", "deployments", name] as const;

/**
 * `stacks.deployments.list`: the deploy history with the jobs behind it (newest first). Refreshes every few seconds
 * while an entry is running, so a deploy started elsewhere ends here too.
 */
export const DEPLOYMENTS_PAGE = 200;
export const DEPLOYMENTS_MAX = 1000;

export function useDeployments(name: string, limit = DEPLOYMENTS_PAGE) {
	const front = useRefetchOnFront(deploymentsKey(name));
	return useQuery({
		queryKey: [...deploymentsKey(name), limit],
		placeholderData: keepPreviousData,
		queryFn: (): Promise<Deployment[]> =>
			trpcClient.stacks.deployments.list.query({ name, limit }),
		refetchInterval: (query) =>
			front && query.state.data?.some((d) => d.state === "running")
				? 3000
				: false,
	});
}

/** The apps of the app builder (an image project with a template): state, share, preview and app addresses. */
export const appsKey = ["docker", "apps"] as const;
export type AppView = Awaited<
	ReturnType<typeof trpcClient.apps.list.query>
>[number];

export function useApps() {
	return useQuery({
		queryKey: appsKey,
		queryFn: () => trpcClient.apps.list.query(),
		refetchInterval: useInFrontInterval(LIST_REFRESH_MS * 3, appsKey),
	});
}
