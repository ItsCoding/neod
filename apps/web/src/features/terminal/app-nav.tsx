import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useMemo } from "react";
import { useGo } from "@/components/shell/nav";
import type { AppNav } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import { trpcClient } from "@/lib/trpc";
import { currentDevice } from "./device";
import { sessionIdOf } from "./href";
import { targetsKey } from "./NewSessionDialog";
import { useSessionList } from "./queries";
import { useServers, useServersFeature } from "./servers/queries";
import { terminalSidebar } from "./sidebar";
import { sidebarMenus } from "./sidebar-menus";
import { useTerminalWindow } from "./useTerminalWindow";
import { resolveTerminalHref } from "./windows";

/** The sidebar of a Terminal window: overview, New session, History, then the sessions grouped by machine. */
function useTerminalSidebar(): SidebarSection[] {
	const go = useGo();
	const sessions = useSessionList();
	const targets = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
	});
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const device = useMemo(() => currentDevice(), []);
	const win = useTerminalWindow();
	const currentId = sessionIdOf(pathname);
	const serversOn = useServersFeature();
	const servers = useServers(serversOn).data;
	return terminalSidebar({
		menus: sidebarMenus,
		servers: serversOn ? servers : undefined,
		sessions: sessions.data ?? [],
		targets: targets.data,
		device,
		currentId,
		href: win.href,
		elsewhere: (id) => win.ownerElsewhere(id)?.number,
		onHistory: (id) => go(win.href(`/terminal/${id}`, { history: true })),
	});
}

/**
 * The Terminal is one app with one window or several on the desktop (one app on the phone). It has no root sections: the
 * phone's root is the grouped sessions, and the desktop sidebar lists the overview, New session, History and the sessions.
 */
export const terminalNav: AppNav = {
	app: "terminal",
	native: true,
	severalWindows: true,
	resolveHref: resolveTerminalHref,
	roots: [],
	useSidebar: useTerminalSidebar,
};
