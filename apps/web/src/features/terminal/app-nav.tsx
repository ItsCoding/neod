import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useMemo } from "react";
import { useGo } from "@/components/shell/nav";
import type { AppNav } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import { trpcClient } from "@/lib/trpc";
import { currentDevice } from "./device";
import { targetsKey } from "./NewSessionDialog";
import { useSessionList } from "./queries";
import { terminalSidebar } from "./sidebar";

/** The session a terminal address shows (`/terminal/<id>`), if it is one. */
function sessionIdOf(pathname: string): string | undefined {
	const [, app, id] = pathname.split("/");
	if (app !== "terminal" || !id || id === "sessions" || id === "new") {
		return undefined;
	}
	return id;
}

/** The sidebar of the Terminal window: overview, New session, History, then the sessions grouped by machine. */
function useTerminalSidebar(): SidebarSection[] {
	const go = useGo();
	const sessions = useSessionList();
	const targets = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
	});
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const device = useMemo(() => currentDevice(), []);
	const currentId = sessionIdOf(pathname);
	return terminalSidebar({
		sessions: sessions.data ?? [],
		targets: targets.data,
		device,
		currentId,
		onHistory: (id) => go(`/terminal/${id}?history=true`),
	});
}

/**
 * The Terminal is one window. It has no root sections: the phone's root is the grouped sessions, and the desktop sidebar
 * lists the overview, New session, History and the sessions themselves.
 */
export const terminalNav: AppNav = {
	app: "terminal",
	native: true,
	roots: [],
	useSidebar: useTerminalSidebar,
};
