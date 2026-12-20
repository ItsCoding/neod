import type {
	ChangelogEstimate,
	ChangelogGroups,
	ChangelogGroupView,
	ChangelogReport,
	ChangelogSchedule,
	ChangelogStatusView,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { useGo } from "@/components/shell/nav";
import { useAppHost } from "@/features/native/app-host";
import { trpcClient } from "@/lib/trpc";

export const changelogStatusKey = [
	"maintenance",
	"changelogs",
	"status",
] as const;
export const changelogReportsKey = [
	"maintenance",
	"changelogs",
	"list",
] as const;
export const changelogGroupsKey = [
	"maintenance",
	"changelogs",
	"groups",
] as const;
export const changelogScheduleKey = [
	"maintenance",
	"changelogs",
	"schedule",
] as const;
export const changelogEstimateKey = (groups: ChangelogGroups) =>
	["maintenance", "changelogs", "estimate", groups] as const;

const BUSY_MS = 2500;
const IDLE_MS = 30_000;

export function useChangelogStatus() {
	return useQuery({
		queryKey: changelogStatusKey,
		queryFn: (): Promise<ChangelogStatusView> =>
			trpcClient.maintenance.changelogs.status.query(),
		refetchInterval: (query) => (query.state.data?.running ? BUSY_MS : IDLE_MS),
	});
}

/** The reports, newest first; while a run goes the list is read again every few seconds. */
export function useChangelogReports(running: boolean, enabled = true) {
	return useQuery({
		queryKey: changelogReportsKey,
		enabled,
		queryFn: (): Promise<ChangelogReport[]> =>
			trpcClient.maintenance.changelogs.list.query(),
		refetchInterval: running ? BUSY_MS : IDLE_MS,
	});
}

/** The groups with waiting updates and the report that covers each one's current update set. */
export function useChangelogGroups(running = false) {
	return useQuery({
		queryKey: changelogGroupsKey,
		queryFn: (): Promise<ChangelogGroupView[]> =>
			trpcClient.maintenance.changelogs.groups.query(),
		refetchInterval: running ? BUSY_MS : IDLE_MS,
	});
}

/** The group of an Overview row, when it has waiting updates. */
export function useGroupOf(kind: string, ref: string) {
	const groups = useChangelogGroups();
	return {
		...groups,
		group: groups.data?.find((g) => g.kind === kind && g.ref === ref) ?? null,
	};
}

/** What a run would cost; nothing is called. */
export function useEstimate(groups: ChangelogGroups, enabled: boolean) {
	return useQuery({
		queryKey: changelogEstimateKey(groups),
		enabled,
		staleTime: 0,
		gcTime: 0,
		queryFn: (): Promise<ChangelogEstimate> =>
			trpcClient.maintenance.changelogs.estimate.query({ groups }),
	});
}

export function useChangelogSchedule() {
	return useQuery({
		queryKey: changelogScheduleKey,
		queryFn: (): Promise<ChangelogSchedule> =>
			trpcClient.maintenance.changelogs.schedule.get.query(),
	});
}

// The report the tab shows. "What could break?" in the Overview sets it before it opens the tab; there is no route for it.
let selected: string | null = null;
const listeners = new Set<() => void>();
export function selectReport(id: string | null): void {
	selected = id;
	for (const l of listeners) l();
}
export function useSelectedReport(): string | null {
	return useSyncExternalStore(
		(cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		() => selected,
		() => null,
	);
}

/** The screen of a report (native UI 4.2); no report is the list, which opens the newest. */
export const reportHref = (id: string | null) =>
	id === null
		? "/maintenance/changelogs"
		: `/maintenance/changelogs/${encodeURIComponent(id)}`;

/**
 * Shows a report. In a native app the address names it, so the app goes to its screen (the pane beside the list on a wide
 * frame, a pushed screen on a compact one). In the classic layout it is remembered here and the Changelogs tab opens it.
 */
export function useShowReport(
	/** In the classic layout: go to the Changelogs tab as well (false when the report is shown on that tab already). */
	goToTab = true,
): (id: string | null) => void {
	const host = useAppHost();
	const go = useGo();
	const native = host !== null;
	return useCallback(
		(id: string | null) => {
			if (native) {
				go(reportHref(id));
				return;
			}
			selectReport(id);
			if (goToTab) go("/maintenance/changelogs");
		},
		[native, go, goToTab],
	);
}
