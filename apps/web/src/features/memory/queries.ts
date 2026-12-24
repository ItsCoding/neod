import type { MemorySearchRequest } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

// What the Memory app reads. Nothing of it is kept across a reload: no query here is marked to be persisted.

export const memoryKeys = {
	all: ["memory"] as const,
	overview: ["memory", "overview"] as const,
	projects: ["memory", "projects"] as const,
	project: (id: string) => ["memory", "projects", id] as const,
	computers: ["memory", "computers"] as const,
	storage: ["memory", "storage"] as const,
	receiving: ["memory", "receiving"] as const,
	agentFiles: ["memory", "agentFiles"] as const,
	agentFile: (name: string) => ["memory", "agentFiles", name] as const,
	agentRights: ["memory", "agentRights"] as const,
	search: (input: MemorySearchRequest) => ["memory", "search", input] as const,
	conversation: (session: string, at: number) =>
		["memory", "conversation", session, at] as const,
};

/** How often the lists are read again while the app is on screen: computers send by themselves. */
const POLL_MS = 10_000;

export function useOverview() {
	const interval = useInFrontInterval(POLL_MS, memoryKeys.overview);
	return useQuery({
		queryKey: memoryKeys.overview,
		queryFn: () => trpcClient.memory.overview.query(),
		refetchInterval: interval,
	});
}

export function useProjects() {
	const interval = useInFrontInterval(POLL_MS, memoryKeys.projects);
	return useQuery({
		queryKey: memoryKeys.projects,
		queryFn: () => trpcClient.memory.projects.list.query(),
		refetchInterval: interval,
	});
}

export function useProject(id: string) {
	const key = memoryKeys.project(id);
	const interval = useInFrontInterval(POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.memory.projects.get.query({ project: id }),
		refetchInterval: interval,
	});
}

/** `every`: how often, while the app is on screen (waiting for a new computer asks more often). */
export function useComputers(every = POLL_MS) {
	const interval = useInFrontInterval(every, memoryKeys.computers);
	return useQuery({
		queryKey: memoryKeys.computers,
		queryFn: () => trpcClient.memory.computers.list.query(),
		refetchInterval: interval,
	});
}

/** The names of the computers by id, the removed ones that still have something stored included. */
export function useNames(): ReadonlyMap<string, string> {
	const computers = useComputers().data;
	return new Map(computers?.map((c) => [c.id, c.name]));
}
