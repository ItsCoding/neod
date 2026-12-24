import type { IconName } from "@/components/icons";
import type { FeatureId } from "@/lib/trpc";

export type SectionId =
	| "security"
	| "api-tokens"
	| "device"
	| "guests"
	| "network"
	| "access"
	| "cloudflare"
	| "docker"
	| "updates"
	| "backups"
	| "notifications"
	| "appearance"
	| "boxes"
	| "system"
	| "about";

export type GroupId = "account" | "network" | "apps" | "appearance" | "system";

export type SettingsSection = {
	id: SectionId;
	label: string;
	href: string;
	group: GroupId;
	/** The tile icon of the sidebar and the phone list. */
	icon: IconName;
	/**
	 * The line under the title: the phone list and the page header. At most 40 characters, and what the page really holds
	 * (`sections.test.ts` keeps the length).
	 */
	sub: string;
	/** Shown only when this feature is on; Security & keys, System and This device are always there. */
	feature?: FeatureId;
	/** The entry opens another app instead of a page of Settings (Backups). */
	opens?: string;
};

/** The titled groups of the sidebar and the phone list, in order: the same list on the desktop and on the phone (P-51). */
export const SETTINGS_GROUPS: readonly { id: GroupId; title: string }[] = [
	{ id: "account", title: "Account and security" },
	{ id: "network", title: "Network" },
	{ id: "apps", title: "Apps and data" },
	{ id: "appearance", title: "Appearance" },
	{ id: "system", title: "System" },
];

/**
 * The sections in the order of their groups (the sidebar of the Settings window, the phone's grouped list, the tab strip of the
 * classic layout). "Appearance & Dock" holds the theme and the phone's dock too, so it is there with the `desktop` feature off
 * (it then saves on this device only). Network access is called "Access by network" and sits with the other network settings;
 * its address stays `/settings/access`.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
	{
		id: "security",
		label: "Security & keys",
		href: "/settings/security",
		group: "account",
		icon: "shield",
		sub: "Two-factor, passkeys, SSH keys",
	},
	{
		id: "api-tokens",
		label: "API tokens",
		href: "/settings/api-tokens",
		group: "account",
		icon: "key",
		sub: "Let Claude Code use neod over MCP",
	},
	{
		id: "device",
		label: "This device",
		href: "/settings/device",
		group: "account",
		icon: "smartphone",
		sub: "Install on iPhone, shortcuts, log out",
	},
	{
		id: "guests",
		label: "Guests",
		href: "/settings/guests",
		group: "account",
		icon: "users",
		sub: "People who can open your apps",
		feature: "app-login",
	},
	{
		id: "network",
		label: "Network",
		href: "/settings/network",
		group: "network",
		icon: "wifi",
		sub: "Tailscale, names, certificate, DNS",
		feature: "settings.network",
	},
	{
		id: "access",
		label: "Access by network",
		href: "/settings/access",
		group: "network",
		icon: "lock",
		sub: "Sign-in and app levels per network",
	},
	{
		id: "cloudflare",
		label: "Cloudflare",
		href: "/settings/cloudflare",
		group: "network",
		icon: "tunnel",
		sub: "Tunnel, API token, public addresses",
		feature: "docker.tunnel",
	},
	{
		id: "docker",
		label: "Docker",
		href: "/settings/docker",
		group: "apps",
		icon: "container",
		sub: "Deploy history and revisions kept",
		feature: "docker",
	},
	{
		id: "updates",
		label: "Updates",
		href: "/settings/updates",
		group: "apps",
		icon: "download",
		sub: "neod updates and host reboot",
		feature: "updates",
	},
	{
		id: "backups",
		label: "Backups",
		href: "/backups",
		group: "apps",
		icon: "archive",
		sub: "Schedule, destination and history",
		feature: "settings.backups",
		opens: "/backups",
	},
	{
		id: "notifications",
		label: "Notifications",
		href: "/settings/notifications",
		group: "apps",
		icon: "inbox",
		sub: "E-mail and push for backup events",
	},
	{
		id: "appearance",
		label: "Appearance & Dock",
		href: "/settings/appearance",
		group: "appearance",
		icon: "sliders",
		sub: "Theme, Dock, wallpaper, windows",
	},
	{
		id: "boxes",
		label: "Boxes",
		href: "/settings/boxes",
		group: "system",
		icon: "box",
		sub: "Add a second computer to run things on",
	},
	{
		id: "system",
		label: "System",
		href: "/settings/system",
		group: "system",
		icon: "server",
		sub: "Version, host, features, jobs",
	},
	{
		id: "about",
		label: "About",
		href: "/settings/about",
		group: "system",
		icon: "info",
		sub: "neod version, licence and source",
	},
];

const isVisible = (
	section: SettingsSection,
	features: readonly FeatureId[] | undefined,
) => !section.feature || Boolean(features?.includes(section.feature));

/** The sections a host shows: the ones whose feature is on (`features` is undefined while it loads: only the always-on ones). */
export function visibleSections(
	features: readonly FeatureId[] | undefined,
): SettingsSection[] {
	return SETTINGS_SECTIONS.filter((s) => isVisible(s, features));
}

/** The visible sections by titled group, in order; a group with no visible section is left out. */
export function visibleGroups(
	features: readonly FeatureId[] | undefined,
): { id: GroupId; title: string; sections: SettingsSection[] }[] {
	return SETTINGS_GROUPS.map((group) => ({
		...group,
		sections: SETTINGS_SECTIONS.filter(
			(s) => s.group === group.id && isVisible(s, features),
		),
	})).filter((group) => group.sections.length > 0);
}
