import type { DockerStoreView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

export const DOCKER_STORE_KEY = ["disk", "docker"] as const;
const STORE_MS = 10_000;

export function useDockerStore() {
	return useQuery({
		queryKey: DOCKER_STORE_KEY,
		queryFn: () => trpcClient.disk.docker.get.query(),
		refetchInterval: useInFrontInterval(STORE_MS, DOCKER_STORE_KEY),
		retry: false,
	});
}

/** With one disk there is nothing to choose and nothing to know. */
export const showsDockerStore = (view: DockerStoreView): boolean =>
	view.place !== "system" || view.places.length > 0 || view.copies.length > 0;

/** "about 20 minutes": a guess, so it is never exact. */
export function aboutText(seconds: number): string {
	const minutes = Math.max(5, Math.ceil(seconds / 300) * 5);
	if (minutes < 60) return `about ${minutes} minutes`;
	const hours = Math.ceil(minutes / 60);
	return hours === 1 ? "about an hour" : `about ${hours} hours`;
}
