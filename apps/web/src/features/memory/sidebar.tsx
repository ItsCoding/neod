import { useRouterState } from "@tanstack/react-router";
import { useGo } from "@/components/shell/nav";
import { AppSidebar } from "@/features/native/AppSidebar";
import { waits } from "./model";
import { useComputers, useProjects } from "./queries";

export function MemorySidebar() {
	const go = useGo();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const projects = useProjects().data;
	const computers = useComputers().data;
	return (
		<AppSidebar
			app="memory"
			pathname={pathname}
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
