import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { type RouterOutputs, trpcClient } from "@/lib/trpc";
import type { FactRow } from "./facts-api";

// What the screens about topics, "Keep to itself" and sorting in ask of neod. A topic's name came out of collected text:
// screens show it as a text node only.

export type TopicList = RouterOutputs["memory"]["topics"]["list"];
export type TopicRow = TopicList["topics"][number];
export type TopicPageData = Omit<
	RouterOutputs["memory"]["topics"]["get"],
	"facts"
> & { facts: FactRow[] };
export type TopicMapData = RouterOutputs["memory"]["topics"]["map"];
export type ProjectLinks = RouterOutputs["memory"]["topics"]["ofProject"];

export const topicKeys = {
	all: ["memory", "topics"] as const,
	list: ["memory", "topics", "list"] as const,
	one: (id: string) => ["memory", "topics", "one", id] as const,
	map: (project: string) => ["memory", "topics", "map", project] as const,
	project: (id: string) => ["memory", "topics", "project", id] as const,
	fact: (id: string) => ["memory", "topics", "fact", id] as const,
	sort: ["memory", "topics", "sort"] as const,
	estimate: ["memory", "topics", "estimate"] as const,
};

export const useTopics = () =>
	useQuery({
		queryKey: topicKeys.list,
		queryFn: () => trpcClient.memory.topics.list.query(),
	});

export const useTopic = (id: string) =>
	useQuery({
		queryKey: topicKeys.one(id),
		queryFn: (): Promise<TopicPageData> =>
			trpcClient.memory.topics.get.query({ id }),
	});

export const useTopicMap = (project: string) =>
	useQuery({
		queryKey: topicKeys.map(project),
		queryFn: () =>
			trpcClient.memory.topics.map.query(project ? { project } : {}),
	});

export const useProjectLinks = (project: string) =>
	useQuery({
		queryKey: topicKeys.project(project),
		queryFn: () => trpcClient.memory.topics.ofProject.query({ project }),
	});

export const useFactTopics = (id: string) =>
	useQuery({
		queryKey: topicKeys.fact(id),
		queryFn: () => trpcClient.memory.topics.ofFact.query({ id }),
	});

/** How sorting in stands; while it runs, asked again every few seconds. */
export const useSort = () =>
	useQuery({
		queryKey: topicKeys.sort,
		queryFn: () => trpcClient.memory.sort.view.query(),
		refetchInterval: (query) => {
			const state = query.state.data?.run?.state;
			return state === "running" || state === "stopping" || state === "undoing"
				? 5_000
				: false;
		},
	});

export const useSortEstimate = (enabled: boolean) =>
	useQuery({
		queryKey: topicKeys.estimate,
		queryFn: () => trpcClient.memory.sort.estimate.query(),
		enabled,
	});

/** Runs a change, says how it ended, and reads what it may have touched again. */
export function useLinkChange() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const run = async (change: () => Promise<unknown>, said?: string) => {
		setBusy(true);
		try {
			await change();
			if (said) toast(said, { kind: "success" });
			return true;
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				toast(errorText(cause), { kind: "error" });
			return false;
		} finally {
			setBusy(false);
			for (const key of [
				topicKeys.all,
				["memory", "facts"],
				["memory", "fact"],
				["memory", "told"],
				["memory", "project"],
			])
				void queryClient.invalidateQueries({ queryKey: key });
		}
	};
	return { busy, run };
}
