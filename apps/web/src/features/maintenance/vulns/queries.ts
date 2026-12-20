import type {
	VulnDetailView,
	VulnListInput,
	VulnListView,
	VulnScanStatus,
	VulnTargetKind,
} from "@neo/shared";
import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";

/** Every query of the tab starts with this, so one `invalidateQueries` brings the page up to date after a scan or an ignore. */
export const vulnsKey = ["maintenance", "vulns"] as const;
export const scanStatusKey = ["maintenance", "vulns", "scan-status"] as const;

const BUSY_MS = 2500;
const IDLE_MS = 30_000;

export type VulnFilters = VulnListInput;

export type VulnSelection = { cve: string; kind: VulnTargetKind; ref: string };

/** The scan line: database, last run, whether the scanner works now. Looks every few seconds while a scan runs. */
export function useScanStatus(busyHint = false) {
	return useQuery({
		queryKey: scanStatusKey,
		queryFn: (): Promise<VulnScanStatus> =>
			trpcClient.maintenance.scan.status.query(),
		refetchInterval: (query) =>
			busyHint ||
			query.state.data?.active ||
			(query.state.data?.queued ?? 0) > 0
				? BUSY_MS
				: IDLE_MS,
	});
}

export function useVulnList(
	filters: VulnFilters,
	polling: boolean,
	enabled = true,
) {
	return useQuery({
		queryKey: [...vulnsKey, "list", filters] as const,
		enabled,
		queryFn: (): Promise<VulnListView> =>
			trpcClient.maintenance.vulns.list.query(filters),
		placeholderData: keepPreviousData,
		refetchInterval: polling ? BUSY_MS : IDLE_MS,
	});
}

export function useVulnDetail(sel: VulnSelection | null, polling = false) {
	return useQuery({
		queryKey: [...vulnsKey, "detail", sel] as const,
		enabled: sel !== null,
		queryFn: (): Promise<VulnDetailView> =>
			trpcClient.maintenance.vulns.detail.query(sel as VulnSelection),
		refetchInterval: polling ? BUSY_MS : false,
	});
}

/** Brings an ignored finding back into the list. */
export function useRestore() {
	const queryClient = useQueryClient();
	const toast = useToast();
	return async (sel: VulnSelection) => {
		try {
			await trpcClient.maintenance.vulns.unignore.mutate(sel);
			await queryClient.invalidateQueries({ queryKey: vulnsKey });
		} catch (cause) {
			toast("Could not restore it", { kind: "error", sub: errorText(cause) });
		}
	};
}

/** The screen of a finding (native UI 4.2): the CVE in the path, the target it is on in the query. */
export const vulnHref = (sel: VulnSelection) =>
	`/maintenance/vulnerabilities/${encodeURIComponent(sel.cve)}?kind=${sel.kind}&ref=${encodeURIComponent(sel.ref)}`;

/** The list the finding screen goes up to. */
export const VULNS_HREF = "/maintenance/vulnerabilities";
