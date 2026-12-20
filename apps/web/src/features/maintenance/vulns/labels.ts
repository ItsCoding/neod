import type {
	ExposureTier,
	FixState,
	VulnSeverity,
	VulnStatus,
} from "@neo/shared";
import type { BadgeKind } from "@/components/ui/badge";
import { formatDate } from "@/lib/format";

export const SEV_LABEL: Record<VulnSeverity, string> = {
	critical: "Critical",
	high: "High",
	medium: "Medium",
	low: "Low",
	unknown: "Unknown",
};

export const SEV_KIND: Record<VulnSeverity, BadgeKind> = {
	critical: "error",
	high: "warn",
	medium: "info",
	low: "neutral",
	unknown: "outline",
};

/** The group headings: how far a target reaches, most exposed first. */
export const TIER_LABEL: Record<ExposureTier, string> = {
	public: "Public",
	"public-access": "Public + Access",
	lan: "LAN",
	tailnet: "Tailnet",
	internal: "Internal",
};

export const TIER_HINT: Record<ExposureTier, string> = {
	public: "Reachable from the internet",
	"public-access": "Reachable from the internet, behind sign-in",
	lan: "Reachable from the home network",
	tailnet: "Reachable over Tailscale",
	internal: "Not reachable from outside the host",
};

const NO_FIX: Record<VulnStatus, string> = {
	affected: "No fixed version is known yet.",
	fixed: "No fixed version is known yet.",
	will_not_fix: "The maintainers will not fix this.",
	fix_deferred: "The maintainers have put the fix off.",
	end_of_life: "This version is no longer supported, so no fix is coming.",
};

/** Where the fix is: the box of the detail pane. `tone` picks its colour. */
export function fixBox(fix: FixState): {
	tone: "ok" | "warn" | "none";
	text: string;
} {
	switch (fix.kind) {
		case "apt-waiting":
			return {
				tone: "ok",
				text: `Fixed in ${fix.fixedIn}. The waiting update installs ${fix.candidate}${
					fix.restarts ? `, which ${fix.restarts}` : ""
				}.`,
			};
		case "upstream-only":
			return {
				tone: "none",
				text: `Fixed in ${fix.fixedIn}, which is not in this release's updates yet. There is nothing to install until it arrives.`,
			};
		case "none":
			return { tone: "none", text: NO_FIX[fix.status] };
		case "image-unchecked":
			return {
				tone: "none",
				text: "A newer image is waiting. Check what it fixes before you pull it.",
			};
		case "image-private":
			return {
				tone: "none",
				text: "This image needs a registry login, so neod cannot look at the new version before it is pulled.",
			};
		case "image-fixed":
			return { tone: "ok", text: "The newer image fixes this." };
		case "image-still":
			return {
				tone: "warn",
				text: "The newer image still has this vulnerability.",
			};
		case "image-none":
			return {
				tone: "none",
				text: "There is no newer image yet. The fix arrives with the next build of it.",
			};
	}
}

export const dayText = (at: number) => formatDate(at);

/** "today", "1 day ago" for the age of the database in whole days. */
export const dbAgeText = (days: number | null) =>
	days === null
		? "unknown"
		: days === 0
			? "today"
			: `${days} day${days === 1 ? "" : "s"} ago`;
