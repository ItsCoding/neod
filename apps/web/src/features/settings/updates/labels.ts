import type { AptRunKind, AptRunState } from "@neo/shared";
import type { BadgeKind } from "@/components/ui/badge";
import { formatBytes } from "@/lib/format";

export const KIND_LABEL: Record<AptRunKind, string> = {
	check: "Check for updates",
	upgrade: "Install updates",
	"security-on": "Turn automatic security updates on",
	"security-off": "Turn automatic security updates off",
	"upgrade-list": "Install updates (auto-update)",
	needrestart: "Look for services to restart (auto-update)",
	"restart-services": "Restart services (auto-update)",
};

export const KIND_PROGRESS: Record<AptRunKind, string> = {
	check: "Checking for updates",
	upgrade: "Installing updates",
	"security-on": "Turning automatic security updates on",
	"security-off": "Turning automatic security updates off",
	"upgrade-list": "Installing updates",
	needrestart: "Looking for services to restart",
	"restart-services": "Restarting services",
};

export const STATE_LABEL: Record<AptRunState, string> = {
	running: "Running",
	succeeded: "Done",
	failed: "Failed",
	interrupted: "Interrupted",
};

export const STATE_BADGE: Record<AptRunState, BadgeKind> = {
	running: "running",
	succeeded: "success",
	failed: "error",
	interrupted: "warn",
};

/** "12 MB" for a package size; unknown sizes show a dash. */
export function packageSize(bytes: number | null): string {
	return formatBytes(bytes);
}
