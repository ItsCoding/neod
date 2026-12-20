import type {
	BackupItemState,
	BackupItemView,
	BackupsSummary,
} from "@neo/shared";

/** Where an item of the Backups app opens (`/backups/item/<id>`). */
export const itemHref = (id: string) =>
	`/backups/item/${encodeURIComponent(id)}`;
export const filterHref = (state: BackupItemState) =>
	`/backups?filter=${state}`;
export const BACKUPS_SETTINGS_HREF = "/backups/settings";

/**
 * Where each part of the Backups tile goes (spec review I2): a state with one item goes to that item, with several to the Backups
 * list filtered to the state; Next goes to Settings (the schedules), Last and Last failure go to the item they name.
 */
export type BackupLinks = {
	state: Record<BackupItemState, string>;
	next: string;
	last: string | null;
	lastFailure: string | null;
};

export function backupLinks(
	summary: BackupsSummary,
	items: readonly BackupItemView[],
): BackupLinks {
	const state = {} as Record<BackupItemState, string>;
	for (const s of Object.keys(summary.counts) as BackupItemState[]) {
		const inState = items.filter((i) => i.state === s);
		const only = inState.length === 1 ? inState[0] : undefined;
		// the failure the summary names is the one item when exactly one failed
		const failedOne =
			s === "failed" && summary.counts.failed === 1 && summary.lastFailure
				? summary.lastFailure.itemId
				: undefined;
		state[s] = only
			? itemHref(only.id)
			: failedOne
				? itemHref(failedOne)
				: filterHref(s);
	}
	return {
		state,
		next: BACKUPS_SETTINGS_HREF,
		last: summary.lastSuccess ? itemHref(summary.lastSuccess.itemId) : null,
		lastFailure: summary.lastFailure
			? itemHref(summary.lastFailure.itemId)
			: null,
	};
}

export type Headline = {
	state: BackupItemState | "none";
	count: number;
	/** One or two words under the number. */
	word: string;
	tone: "error" | "warn" | "ok" | "idle";
};

/** The worst thing first: failed, overdue, never, incomplete, then protected, then off. A host with no item at all has `none`. */
export function headline(summary: BackupsSummary): Headline {
	const c = summary.counts;
	const n = (s: BackupItemState) => c[s] ?? 0;
	if (n("signin") > 0)
		return {
			state: "signin",
			count: n("signin"),
			word: "sign in needed",
			tone: "error",
		};
	if (n("failed") > 0)
		return {
			state: "failed",
			count: n("failed"),
			word: "failed",
			tone: "error",
		};
	if (n("overdue") > 0)
		return {
			state: "overdue",
			count: n("overdue"),
			word: "overdue",
			tone: "warn",
		};
	if (n("never") > 0)
		return {
			state: "never",
			count: n("never"),
			word: "never backed up",
			tone: "warn",
		};
	if (n("incomplete") > 0)
		return {
			state: "incomplete",
			count: n("incomplete"),
			word: "incomplete",
			tone: "warn",
		};
	if (n("protected") > 0)
		return {
			state: "protected",
			count: n("protected"),
			word: "protected",
			tone: "ok",
		};
	if (n("off") > 0)
		return {
			state: "off",
			count: n("off"),
			word: "switched off",
			tone: "idle",
		};
	return { state: "none", count: 0, word: "no items", tone: "idle" };
}

export const STATE_WORD: Record<BackupItemState, string> = {
	protected: "Protected",
	incomplete: "Incomplete",
	overdue: "Overdue",
	failed: "Failed",
	never: "Never",
	off: "Off",
	signin: "Sign in",
};
