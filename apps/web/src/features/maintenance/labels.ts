import type { ExposureTier, OverviewRow, OverviewState } from "@neo/shared";
import type { StatusKind } from "@/components/ui/status-dot";

/** The chip of how far a target reaches; `internal` is the plain case and gets none. */
export const EXPOSURE_LABEL: Record<ExposureTier, string | null> = {
	public: "Public",
	"public-access": "Public + Access",
	lan: "LAN",
	tailnet: "Tailnet",
	internal: null,
};

export const KIND_LABEL = {
	host: "host",
	vm: "Machine",
	image: "image",
	neo: "neod",
} as const;

export const DOT_OF: Record<OverviewState, StatusKind> = {
	ok: "running",
	updates: "warn",
	security: "warn",
	failed: "error",
	"not-covered": "stopped",
};

/** The words of a target's state beside its dot (the hero of a target's screen). */
export const STATE_LABEL: Record<OverviewState, string> = {
	ok: "Up to date",
	updates: "Updates waiting",
	security: "Security updates waiting",
	failed: "The check failed",
	"not-covered": "Not covered",
};

/** "3 min ago" style age for the page header and the data of a failed VM. */
export function ageText(at: number, now = Date.now()): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.round(hours / 24)} days ago`;
}

/** "3 h" for the age of a VM's package lists. */
export function spanText(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `${Math.max(1, minutes)} min`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h`;
	return `${Math.round(hours / 24)} days`;
}

/** A row whose first check has not run yet: it is not a failure, so it gets a grey dot and its own words. */
export const isNotChecked = (row: OverviewRow): boolean =>
	row.state === "failed" && row.reason === "not checked yet";

/** The dot of a row. */
export const dotOf = (row: OverviewRow): StatusKind =>
	isNotChecked(row) ? "neutral" : DOT_OF[row.state];

/** The words of a row's state beside its dot. */
export const stateWords = (row: OverviewRow): string =>
	isNotChecked(row) ? "Not checked yet" : STATE_LABEL[row.state];

/** The name of a target: neo is "neo" (the server names it by its running version, which is its subtitle). */
export const targetName = (row: OverviewRow): string =>
	row.kind === "neo" ? "neod" : row.name;

/** What goes under or beside the name of a target, when it has something: neo's version. */
export const targetSub = (row: OverviewRow): string | null =>
	row.kind === "neo" && row.name !== "neo" ? `Version ${row.name}` : null;
