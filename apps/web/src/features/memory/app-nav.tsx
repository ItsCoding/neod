import { useState } from "react";
import type { AppNav } from "@/features/native/app-navs";
import { lookSince } from "./facts-store";
import { mapSource } from "./map/source";
import { waits } from "./model";
import { useComputers, useNewFacts, useProjects } from "./queries";
import { MemorySidebar } from "./sidebar";

/** The counts of the sidebar (the phone's pills carry none, as the approved mock has them). */
function useMemoryCounts(): Readonly<Record<string, number>> {
	const projects = useProjects().data;
	const computers = useComputers().data;
	const [since] = useState(() => lookSince(Date.now()));
	const fresh = useNewFacts(since);
	return {
		...(fresh ? { facts: fresh } : {}),
		...(projects ? { projects: projects.length } : {}),
		...(computers
			? { computers: computers.filter((c) => c.removedAt === null).length }
			: {}),
	};
}

function useMemoryDots(): Readonly<Record<string, boolean>> {
	return { projects: useProjects().data?.some(waits) ?? false };
}

/**
 * Memory is one window: the search (a conversation is pushed on it) and three screens about what is stored. The sidebar puts
 * those under "Data", so it is the app's own.
 */
export const memoryNav: AppNav = {
	app: "memory",
	native: true,
	roots: [
		{
			id: "timeline",
			label: "Timeline",
			href: "/memory/timeline",
			icon: "history",
		},
		{ id: "usage", label: "Usage", href: "/memory/usage", icon: "gauge" },
		{ id: "search", label: "Search", href: "/memory", icon: "search" },
		{ id: "facts", label: "Facts", href: "/memory/facts", icon: "diamond" },
		{ id: "topics", label: "Topics", href: "/memory/topics", icon: "hash" },
		...(mapSource
			? [
					{
						id: "map",
						label: "Map",
						href: "/memory/map",
						icon: "network" as const,
					},
				]
			: []),
		{
			id: "projects",
			label: "Projects",
			href: "/memory/projects",
			icon: "folder",
		},
		{
			id: "computers",
			label: "Computers",
			href: "/memory/computers",
			icon: "monitor-smartphone",
		},
		{
			id: "files",
			label: "Agent files",
			href: "/memory/files",
			icon: "file-text",
		},
		{
			id: "import",
			label: "Import",
			href: "/memory/import",
			icon: "download",
		},
		{
			id: "storage",
			label: "Storage",
			href: "/memory/storage",
			icon: "hard-drive",
		},
		{
			id: "check",
			label: "Weekly check",
			href: "/memory/check",
			icon: "check-circle",
		},
		{
			id: "writing",
			label: "Page writing",
			href: "/memory/writing",
			icon: "sliders",
		},
	],
	useCounts: useMemoryCounts,
	useDots: useMemoryDots,
	plainPills: true,
	Sidebar: MemorySidebar,
};
