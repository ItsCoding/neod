import type { JobView, OverviewRow } from "@neo/shared";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
	aptRunsKey,
	aptStatusKey,
	useAptStatus,
} from "@/features/settings/updates/queries";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { useRefreshWhenDone } from "@/lib/use-watch-job";
import { useChangelogReports } from "./changelogs/queries";
import {
	maintenanceRefreshKeys,
	overviewKey,
	runsKey,
	statusKey,
	UPDATE_JOB_KINDS,
} from "./keys";
import { useVulnList, type VulnFilters } from "./vulns/queries";

export { maintenanceRefreshKeys, overviewKey, runsKey, statusKey };

/**
 * A safety net for updates nobody watches from a dialog (an auto-update run, a stack deploy started elsewhere): while the page
 * is open it looks now and then for running update jobs, and when the last one is gone the overview, the status, the badge and
 * the attention list are read again. The dialogs refresh at the job's end themselves (`maintenanceRefreshKeys`).
 */
export function useRefreshOnUpdateJobs(enabled = true) {
	const active = useQuery({
		queryKey: ["maintenance", "update-jobs"],
		enabled,
		queryFn: async () =>
			(await trpcClient.jobs.list.query({ active: true })).some((j) =>
				UPDATE_JOB_KINDS.has(j.kind),
			),
		refetchInterval: (query) => (query.state.data ? 1500 : 6000),
	});
	useRefreshWhenDone(active.data === true, maintenanceRefreshKeys);
}

/** While something runs the page looks every few seconds; otherwise now and then. */
const BUSY_MS = 2500;
const IDLE_MS = 20_000;

const isRunning = (state: string | undefined) =>
	state === "running" || state === "queued";

export function useMaintenanceStatus() {
	return useQuery({
		queryKey: statusKey,
		queryFn: () => trpcClient.maintenance.status.query(),
		refetchInterval: (query) =>
			query.state.data?.checking ? BUSY_MS : IDLE_MS,
	});
}

/**
 * After "Check all" was started: everything it changes is asked again. A first fetch still on its way was asked before the
 * check, and invalidating alone would settle for its answer (only a fetch of a query that has data is replaced): cancel first.
 */
export async function refreshAfterCheckStart(client: QueryClient) {
	const keys = [...maintenanceRefreshKeys, aptStatusKey, aptRunsKey];
	await Promise.all(keys.map((queryKey) => client.cancelQueries({ queryKey })));
	await Promise.all(
		keys.map((queryKey) => client.invalidateQueries({ queryKey })),
	);
}

/**
 * A check that has ended, wherever it was started, has changed the host's apt status and runs, which are otherwise looked at
 * only every 30 s: read them again. (`checking` is the server's word for a Check all.) The host's own run is not covered by
 * that word: when it ends, the overview (the host's row) and the rest it changes are read again.
 */
export function useRefreshHostAfterCheck() {
	const checking = useMaintenanceStatus().data?.checking === true;
	useRefreshWhenDone(checking, [aptStatusKey, aptRunsKey]);
	const running = useAptStatus().data?.running != null;
	useRefreshWhenDone(running, maintenanceRefreshKeys);
}

export function useOverview(busy: boolean, enabled = true) {
	return useQuery({
		queryKey: overviewKey,
		enabled,
		queryFn: (): Promise<OverviewRow[]> =>
			trpcClient.maintenance.overview.query(),
		refetchInterval: (query) =>
			busy || (query.state.data ?? []).some((r) => isRunning(r.upgrade?.state))
				? BUSY_MS
				: IDLE_MS,
	});
}

/** The newest runs started from here for one target (a VM's upgrades, an image's updates). */
export function useRuns(kind: "vm" | "image", ref: string, enabled = true) {
	return useQuery({
		queryKey: runsKey(kind, ref),
		enabled,
		queryFn: (): Promise<JobView[]> =>
			trpcClient.maintenance.runs.query({ kind, ref }),
		refetchInterval: (query) =>
			(query.state.data ?? []).some((j) => isRunning(j.state))
				? BUSY_MS
				: IDLE_MS,
	});
}

/**
 * Whether a Check all still has to look at a row. The server tells whether a check runs at all, not which targets are done, so a
 * row counts as done when its own data is newer than the moment the check started: the host's apt check, a VM's collection, an
 * image's registry check. neo itself is not part of a check.
 */
export function isRowChecking(
	row: OverviewRow,
	since: number,
	aptCheckedAt: number | null | undefined,
): boolean {
	switch (row.kind) {
		case "host":
			return (aptCheckedAt ?? 0) < since;
		case "vm":
			return row.state !== "not-covered" && (row.dataAt ?? 0) < since;
		case "image": {
			const view =
				row.updates && !Array.isArray(row.updates) ? row.updates : null;
			return (view?.checkedAt ?? 0) < since;
		}
		default:
			return false;
	}
}

/** The rows of the Overview that a running Check all has not finished with, so each one says "Checking…" until its result is in. */
export function useCheckingRows(busy: boolean): (row: OverviewRow) => boolean {
	const apt = useAptStatus();
	const [wasBusy, setWasBusy] = useState(busy);
	// The moment a check began (a check already running when the page opened counts from the page opening).
	const [since, setSince] = useState(() => Date.now());
	if (busy !== wasBusy) {
		setWasBusy(busy);
		if (busy) setSince(Date.now());
	}
	const aptCheckedAt = apt.data?.lastCheck?.checkedAt;
	return (row) => busy && isRowChecking(row, since, aptCheckedAt);
}

/** What the Findings tab shows by default (Fix available, no ignored): the count of the sidebar and the pills is this list. */
export const DEFAULT_FINDINGS: VulnFilters = {
	fixOnly: true,
	severities: [],
	showIgnored: false,
};

/**
 * The counts of the sections, read from the queries the tabs read: targets that need attention, findings with a fix, reports.
 * One hook for the window's sidebar and the phone's pills and tabs (design rule 1: every strip says what the sidebar says).
 * Nothing is asked while Maintenance is off.
 */
export function useMaintenanceCounts(): Readonly<Record<string, number>> {
	const on = useFeatures()?.includes("updates") === true;
	const overview = useOverview(false, on);
	const findings = useVulnList(DEFAULT_FINDINGS, false, on);
	const reports = useChangelogReports(false, on);
	const counts: Record<string, number> = {};
	if (overview.data)
		counts.overview = overview.data.filter(
			(r) =>
				r.state === "updates" || r.state === "security" || r.state === "failed",
		).length;
	if (findings.data)
		counts.vulnerabilities = findings.data.groups.reduce(
			(n, g) => n + g.rows.length,
			0,
		);
	if (reports.data) counts.changelogs = reports.data.length;
	return counts;
}
