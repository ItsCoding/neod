import { useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { AppSidebar } from "@/features/native/AppSidebar";
import { lookSince } from "./facts-store";
import { mapSource } from "./map/source";
import { waits } from "./model";
import { useSection } from "./pages/queries";
import { useComputers, useNewFacts, useProjects } from "./queries";
import { useCheckList } from "./writing-queries";

export function MemorySidebar() {
	const go = useGo();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const projects = useProjects().data;
	const computers = useComputers().data;
	const [since] = useState(() => lookSince(Date.now()));
	const fresh = useNewFacts(since);
	const toCheck = useCheckList().data?.length;
	// the folder "Memory" of Notes, which lists all pages; there once Notes is on
	const root = useSection(true).data?.root;
	return (
		<AppSidebar
			app="memory"
			// sorting in is a page of the facts, not of the search its path would fall to
			pathname={pathname === "/memory/sort" ? "/memory/facts" : pathname}
			onNavigate={go}
			sections={[
				{
					id: "search",
					items: [
						{
							id: "timeline",
							label: "Timeline",
							href: "/memory/timeline",
							icon: "history",
						},
						{
							id: "usage",
							label: "Usage",
							href: "/memory/usage",
							icon: "gauge",
						},
						{ id: "search", label: "Search", href: "/memory", icon: "search" },
						{
							id: "facts",
							label: "Facts",
							href: "/memory/facts",
							icon: "diamond",
							...(fresh ? { count: fresh } : {}),
						},
						{
							id: "topics",
							label: "Topics",
							href: "/memory/topics",
							icon: "hash",
						},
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
					],
				},
				{
					id: "pages",
					title: "Pages",
					items: [
						...(root
							? [
									{
										id: "notes-pages",
										label: "Pages in Notes",
										href: `/notes/${root}`,
										icon: "file-text" as const,
									},
								]
							: []),
						{
							id: "check",
							label: "Weekly check",
							href: "/memory/check",
							icon: "check-circle",
							...(toCheck ? { count: toCheck } : {}),
						},
						{
							id: "writing",
							label: "Page writing",
							href: "/memory/writing",
							icon: "sliders",
						},
					],
				},
				{
					id: "data",
					title: "Data",
					items: [
						{
							id: "projects",
							label: "Projects",
							href: "/memory/projects",
							icon: "folder",
							count: projects?.length,
							...(projects?.some(waits) ? { dot: "warn" as const } : {}),
						},
						{
							id: "computers",
							label: "Computers",
							href: "/memory/computers",
							icon: "monitor-smartphone",
							count: computers?.filter((c) => c.removedAt === null).length,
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
							label: "Storage and settings",
							href: "/memory/storage",
							icon: "hard-drive",
						},
					],
				},
			]}
		/>
	);
}
