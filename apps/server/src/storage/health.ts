import type { AttentionItem, NasMount, NfsMountState } from "@neo/shared";

/** States in which a share cannot be used and the features that depend on it degrade. */
export const UNHEALTHY: readonly NfsMountState[] = ["stalled", "failed"];

export const isUnhealthy = (state: NfsMountState): boolean =>
	UNHEALTHY.includes(state);

/**
 * The Home items for shares that do not answer: one per share, keyed by its name so the client's list is stable.
 * A share that is merely unmounted is not an item (the owner may have unmounted it); a failed or stalled one is.
 */
export function storageAttention(mounts: NasMount[]): AttentionItem[] {
	return mounts
		.filter((m) => !m.foreign && isUnhealthy(m.status.state))
		.sort((a, b) => a.spec.name.localeCompare(b.spec.name))
		.map((m) => ({
			id: `nas-mount:${m.spec.name}`,
			level: "error" as const,
			title: `NAS share ${m.spec.name} is not answering`,
			detail:
				m.status.state === "stalled"
					? "Images on it are unavailable and backups to it fail until it answers again. Check that the NAS is on and reachable."
					: (m.status.message ??
						"The share could not be mounted. Check the NAS and try again in Disk > NAS shares."),
			href: "/disk/nas",
		}));
}
