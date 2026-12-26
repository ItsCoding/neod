import {
	dayOf,
	type MemorySearchRequest,
	type MemoryTimelineRequest,
} from "@neo/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import type { FactDetail, FactFilter, FactList } from "./facts-api";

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
	timeline: (input: MemoryTimelineRequest) =>
		["memory", "timeline", input] as const,
	timelineSettings: ["memory", "timelineSettings"] as const,
	github: ["memory", "github"] as const,
	countNo: ["memory", "countNo"] as const,
	search: (input: MemorySearchRequest) => ["memory", "search", input] as const,
	conversation: (session: string, at: number) =>
		["memory", "conversation", session, at] as const,
	factLists: ["memory", "facts"] as const,
	facts: (filter: FactFilter) => ["memory", "facts", filter] as const,
	fact: (id: string) => ["memory", "fact", id] as const,
	draw: ["memory", "draw"] as const,
	projectDraw: (id: string) => ["memory", "draw", id] as const,
	told: (id: string) => ["memory", "told", id] as const,
	estimate: (id: string) => ["memory", "estimate", id] as const,
	claudeMem: ["memory", "claudeMem"] as const,
	imports: ["memory", "imports"] as const,
	reminder: ["memory", "imports", "reminder"] as const,
	importedDraw: ["memory", "importedDraw"] as const,
	links: ["memory", "links"] as const,
	preview: (change: object | undefined) =>
		["memory", "preview", change ?? null] as const,
	notesStatus: ["memory", "notes", "status"] as const,
	noteUsage: (from: string, to: string) =>
		["memory", "notes", "usage", from, to] as const,
	conversationNotes: (session: string) =>
		["memory", "notes", "of", session] as const,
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

/** How many files in "Agent files" came from this project; asked only while something on screen says it. */
export function useAgentFilesFrom(project: string, enabled: boolean): number {
	const { data } = useQuery({
		queryKey: memoryKeys.agentFiles,
		queryFn: () => trpcClient.memory.agentFiles.list.query(),
		enabled,
	});
	return data?.files.filter((file) => file.projectId === project).length ?? 0;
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

/** One page of facts after another, as neod cuts them. */
export function useFacts(filter: FactFilter, enabled = true) {
	const key = memoryKeys.facts(filter);
	const interval = useInFrontInterval(POLL_MS, key);
	return useInfiniteQuery({
		queryKey: key,
		queryFn: ({ pageParam }): Promise<FactList> =>
			trpcClient.memory.facts.list.query(
				pageParam ? { ...filter, cursor: pageParam } : filter,
			),
		initialPageParam: "",
		getNextPageParam: (last) => last?.cursor,
		refetchInterval: interval,
		enabled,
	});
}

/** How many facts are new since `since`; a number to show, 50 is also "more than that". */
export function useNewFacts(since: number) {
	const found = useFacts({ since, state: "current" }).data;
	return found?.pages[0]?.total ?? found?.pages[0]?.facts.length;
}

export function useFact(id: string) {
	const key = memoryKeys.fact(id);
	const interval = useInFrontInterval(POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: (): Promise<FactDetail> =>
			trpcClient.memory.facts.get.query({ id }),
		refetchInterval: interval,
	});
}

export function useDrawStatus() {
	const interval = useInFrontInterval(POLL_MS, memoryKeys.draw);
	return useQuery({
		queryKey: memoryKeys.draw,
		queryFn: () => trpcClient.memory.draw.status.query(),
		refetchInterval: interval,
	});
}

/** The names of the computers by id, the removed ones that still have something stored included. */
export function useNames(): ReadonlyMap<string, string> {
	const computers = useComputers().data;
	return new Map(computers?.map((c) => [c.id, c.name]));
}

/** What drawing a project's older sessions would cost; neod sends nothing for it. */
export function useEstimate(project: string) {
	return useQuery({
		queryKey: memoryKeys.estimate(project),
		queryFn: () => trpcClient.memory.draw.estimate.query({ project }),
		staleTime: 10 * 60_000,
		retry: false,
	}).data;
}

/** Looked at again now and then while it is on: neod asks in the background. */
export function useGithubStatus() {
	return useQuery({
		queryKey: memoryKeys.github,
		queryFn: () => trpcClient.memory.github.status.query(),
		refetchInterval: (query) => (query.state.data?.on ? 30_000 : false),
	});
}

export function useCountNo() {
	return useQuery({
		queryKey: memoryKeys.countNo,
		queryFn: () => trpcClient.memory.usage.countNo.query(),
	});
}

export function useTimelineSettings() {
	return useQuery({
		queryKey: memoryKeys.timelineSettings,
		queryFn: () => trpcClient.memory.timeline.settings.query(),
	});
}

/** `request`: null until the settings say when a day ends. */
export function useTimeline(request: MemoryTimelineRequest | null) {
	const key = memoryKeys.timeline(request ?? { from: 0, to: 0 });
	const interval = useInFrontInterval(POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: () =>
			trpcClient.memory.timeline.range.query(request as MemoryTimelineRequest),
		enabled: request !== null,
		refetchInterval: interval,
		// the week before stays on screen while another is read
		placeholderData: (before) => before,
	});
}

export function useNotesStatus() {
	const key = memoryKeys.notesStatus;
	const interval = useInFrontInterval(POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.memory.runningNotes.get.query(),
		refetchInterval: interval,
	});
}

/** What the computers' note calls used, over the last days up to today (at most 92). */
export function useNoteUsage(days = 90) {
	const to = dayOf(Date.now(), 0);
	const from = dayOf(Date.now() - (days - 1) * 86_400_000, 0);
	return useQuery({
		queryKey: memoryKeys.noteUsage(from, to),
		queryFn: () => trpcClient.memory.runningNotes.usage.query({ from, to }),
	});
}

export function useConversationNotes(session: string) {
	const key = memoryKeys.conversationNotes(session);
	const interval = useInFrontInterval(POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: () =>
			trpcClient.memory.runningNotes.conversation.query({ session }),
		refetchInterval: interval,
	});
}

export function useLinks() {
	const key = memoryKeys.links;
	const interval = useInFrontInterval(POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.memory.computers.links.query(),
		refetchInterval: interval,
	});
}

/** Read more often than the lists: a computer's import moves while the page is open. */
const IMPORT_POLL_MS = 3_000;

export function useClaudeMem() {
	const key = memoryKeys.claudeMem;
	const interval = useInFrontInterval(IMPORT_POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.memory.imports.claudeMem.status.query(),
		refetchInterval: interval,
	});
}

/** While a run is under way it is asked again; else only when what neod holds changes. */
export function useImportedDraw(held: number) {
	const key = [...memoryKeys.importedDraw, held] as const;
	const interval = useInFrontInterval(IMPORT_POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.memory.imports.claudeMem.facts.query(),
		refetchInterval: (query) => (query.state.data?.running ? interval : false),
		placeholderData: (before) => before,
	});
}

export function useImportStatus() {
	const key = memoryKeys.imports;
	const interval = useInFrontInterval(1_000, key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.memory.imports.status.query(),
		// only while something is going on
		refetchInterval: (query) => {
			const state = query.state.data?.state;
			return state === "uploading" ||
				state === "checking" ||
				state === "importing"
				? interval
				: false;
		},
	});
}
