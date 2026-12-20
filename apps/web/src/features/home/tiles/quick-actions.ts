import type { QuickAction, QuickActionType } from "@neo/shared";
import type { IconName } from "@/components/icons";
import type { FeatureId } from "@/lib/trpc";

/** The pages the "Open a page" quick action can go to: the top page of each app, with the feature that app needs. */
export const OPEN_PAGES: readonly {
	href: string;
	label: string;
	feature?: FeatureId;
}[] = [
	{ href: "/machines", label: "Machines", feature: "machines" },
	{ href: "/docker", label: "Docker", feature: "docker" },
	{ href: "/files", label: "Files", feature: "terminal" },
	{ href: "/terminal/sessions", label: "Terminal", feature: "terminal" },
	{ href: "/network", label: "Network", feature: "activity" },
	{ href: "/activity", label: "Activity", feature: "activity" },
	{ href: "/maintenance", label: "Maintenance", feature: "updates" },
	{ href: "/backups", label: "Backups", feature: "settings.backups" },
	{ href: "/disk", label: "Disk" },
	{ href: "/notes", label: "Notes", feature: "notes" },
	{ href: "/drop", label: "Drop" },
	{ href: "/assistant", label: "Assistant", feature: "assistant" },
	{ href: "/settings", label: "Settings", feature: "settings" },
];

/**
 * The three actions that start something. Each asks first: a tile is easy to hit by accident. "Back up everything" asks with the
 * Backups app's own dialog (it lists the items and blocks when backups cannot run), so it has no words of its own here.
 */
export const RUN_ACTIONS: readonly {
	type: Exclude<QuickActionType, "open" | "wake">;
	label: string;
	icon: IconName;
	feature?: FeatureId;
	ask?: { title: string; message: string; confirm: string };
}[] = [
	{
		type: "backup-all",
		label: "Back up everything",
		icon: "hard-drive",
		feature: "settings.backups",
	},
	{
		type: "check-updates",
		label: "Check for updates",
		icon: "refresh",
		feature: "updates",
		ask: {
			title: "Check for updates?",
			message:
				"neod looks at the host, the machines and the images for updates now.",
			confirm: "Check",
		},
	},
	{
		type: "speed-test",
		label: "Run speed test",
		icon: "gauge",
		feature: "activity",
		ask: {
			title: "Run a speed test?",
			message:
				"neod measures the line against Cloudflare. It takes about half a minute and uses some bandwidth.",
			confirm: "Run",
		},
	},
];

export const runAction = (type: QuickActionType) =>
	RUN_ACTIONS.find((a) => a.type === type);

/** The words on an action's button. A device the map does not know yet is called by its address. */
export function actionLabel(action: QuickAction, deviceName?: string): string {
	switch (action.type) {
		case "open":
			return action.label;
		case "wake":
			return `Wake ${deviceName ?? action.mac}`;
		default:
			return runAction(action.type)?.label ?? action.type;
	}
}

export function actionIcon(action: QuickAction): IconName {
	switch (action.type) {
		case "open":
			return "arrow-up-right";
		case "wake":
			return "power";
		default:
			return runAction(action.type)?.icon ?? "zap";
	}
}

/** The app of an address: its first segment (`/machines/web01` is `machines`). */
const app = (href: string) => href.split(/[/?#]/).filter(Boolean)[0];

/** The feature an action needs on the host, or undefined. */
export function actionFeature(action: QuickAction): FeatureId | undefined {
	switch (action.type) {
		case "open":
			return OPEN_PAGES.find((p) => app(p.href) === app(action.href))?.feature;
		case "wake":
			return "activity";
		default:
			return runAction(action.type)?.feature;
	}
}

/** What tells two actions of a list apart: the kind, and the page or the device. */
export function actionKey(action: QuickAction): string {
	return action.type === "open"
		? `open:${action.href}`
		: action.type === "wake"
			? `wake:${action.mac}`
			: action.type;
}
