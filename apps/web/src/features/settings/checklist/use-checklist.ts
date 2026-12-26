import type { ChecklistChange } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/components/ui/toast";
import { useFeatures } from "@/lib/features";
import { totpStatusQueryKey } from "@/lib/session";
import { type FeatureId, trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import {
	backupsFact,
	buildChecklist,
	cloudflareFact,
	type Item,
	mayUseFolders,
	namesFact,
	nasFact,
	progress,
	pushFact,
	type Read,
	secondFactorFact,
	securityFact,
	tailscaleFact,
} from "./model";

export const CHECKLIST_KEY = ["settings", "checklist"] as const;

/** Where a wide window goes from `/settings`: to the list while a recommended step waits, else to the first page. */
export type Landing = "wait" | "setup" | "first";

export function landingOf(
	state: { hidden: boolean } | undefined,
	failed: boolean,
	items: readonly Item[],
): Landing {
	if (failed || state?.hidden) return "first";
	if (!state) return "wait";
	if (progress(items).open > 0) return "setup";
	// a step still being asked about may turn out to wait
	const asking = items.some(
		(i) => i.tier === "recommended" && i.status === "loading",
	);
	return asking ? "wait" : "first";
}

/**
 * One source of a step, asked only while the list is wanted and its feature is on. The keys are those of the pages that
 * show the same answer, so a change made there is seen here.
 */
function useSource<T>(
	queryKey: readonly unknown[],
	queryFn: () => Promise<T>,
	wanted: boolean,
	feature?: FeatureId,
): Read<T> {
	const features = useFeatures();
	const off =
		feature !== undefined &&
		features !== undefined &&
		!features.includes(feature);
	const query = useQuery({
		queryKey,
		queryFn,
		enabled:
			wanted && (feature === undefined || features?.includes(feature) === true),
		// "Could not check" at once, not after three more tries
		retry: false,
	});
	return off ? "off" : { data: query.data, isError: query.isError };
}

/**
 * "Finish setting up": every step as the server answers now, and what the owner said about the list. The optional steps
 * are asked about only with `optional`, by the setup page: the number and the landing count none of them, and no other
 * place shows them.
 */
export function useChecklist({ optional = false } = {}) {
	const state = useQuery({
		queryKey: CHECKLIST_KEY,
		queryFn: () => trpcClient.settings.checklist.get.query(),
		retry: false,
	});
	const wanted = state.data?.hidden === false;

	const apt = useSource(
		["updates", "apt", "status"],
		() => trpcClient.updates.apt.status.query(),
		wanted,
		"updates",
	);
	const auto = useSource(
		["autoUpdate", "items"],
		() => trpcClient.autoUpdate.items.query(),
		wanted,
		"updates",
	);
	const gateway = useSource(
		["network", "gateway"],
		() => trpcClient.network.gateway.status.query(),
		wanted,
		"gateway",
	);
	const tailscale = useSource(
		["network", "tailscale"],
		() => trpcClient.network.tailscale.status.query(),
		wanted,
		"settings.network",
	);
	const push = useSource(
		["notifications", "get"],
		() => trpcClient.notifications.get.query(),
		wanted,
	);
	const totp = useSource(
		totpStatusQueryKey,
		() => trpcClient.totp.status.query(),
		wanted,
	);
	const passkeys = useSource(
		["passkeys", "list"],
		() => trpcClient.passkeys.list.query(),
		wanted,
	);
	const cloudflare = useSource(
		["docker", "cloudflare", "stored"],
		// what neod has stored: opening Settings asks Cloudflare nothing
		() => trpcClient.cloudflare.status.query({ stored: true }),
		wanted && optional,
		"docker.tunnel",
	);
	const mounts = useSource(
		["storage", "mounts"],
		() => trpcClient.storage.mounts.list.query(),
		wanted && optional,
		"settings.storage",
	);
	const backups = useSource(
		["backups", "items", "summary"],
		() => trpcClient.backups.items.summary.query(),
		wanted && optional,
		"settings.backups",
	);
	// the items, only where the summary cannot say where the backups go: plain folders of machines
	const folders = useSource(
		["backups", "items", "list"],
		() => trpcClient.backups.items.list.query(),
		wanted &&
			optional &&
			backups !== "off" &&
			backups.data !== undefined &&
			mayUseFolders(backups.data),
		"settings.backups",
	);
	const features = useFeatures();

	const items = buildChecklist(
		{
			"security-updates": securityFact(apt, auto),
			names: namesFact(gateway),
			tailscale: tailscaleFact(tailscale),
			push: pushFact(push, features),
			"second-factor": secondFactorFact(totp, passkeys),
			cloudflare: cloudflareFact(cloudflare),
			nas: nasFact(mounts),
			backups: backupsFact(backups, mounts, folders),
		},
		state.data?.skipped ?? [],
	);
	return {
		/** False until it is known that the list is not hidden: nothing of it is drawn before that. */
		shown: wanted,
		/** Hidden by the owner; running setup again brings it back. */
		hidden: state.data?.hidden === true,
		/** What the owner said about the list could not be read: nothing of it is drawn. */
		failed: state.isError && !state.data,
		retry: () => void state.refetch(),
		items: wanted ? items : [],
		landing: landingOf(state.data, state.isError, items),
	};
}

/** Skip, take back, or hide: one change at a time. */
export function useChecklistChange() {
	const queryClient = useQueryClient();
	const toast = useToast();
	return useMutation({
		mutationFn: (change: ChecklistChange) =>
			trpcClient.settings.checklist.set.mutate(change),
		onSuccess: (next) => queryClient.setQueryData(CHECKLIST_KEY, next),
		onError: (error) => toast(errorText(error), { kind: "error" }),
	});
}
