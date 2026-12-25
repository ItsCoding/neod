import type { IconName } from "@/components/icons";
import type { FeatureId } from "@/lib/trpc";

export type SectionId =
	| "appearance"
	| "device"
	| "signin"
	| "keys"
	| "guests"
	| "sign-in-outside"
	| "names"
	| "tailscale"
	| "cloudflare"
	| "access"
	| "docker"
	| "terminal"
	| "backups"
	| "disks"
	| "boxes"
	| "updates"
	| "notifications"
	| "about";

export type GroupId = "general" | "account" | "network" | "apps" | "system";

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
	/** Search words of the command palette beside the name and the line: what the page, or its group, was called before. */
	words?: string;
	/** Shown only when this feature is on, or all of these; a row without one is always there. */
	feature?: FeatureId | readonly FeatureId[];
	/** The entry opens another app instead of a page of Settings; the app's name. */
	opens?: "Backups" | "Disk";
};

/** The titled groups of the sidebar and the phone list, in order: the same list on the desktop and on the phone (P-51). */
export const SETTINGS_GROUPS: readonly { id: GroupId; title: string }[] = [
	{ id: "general", title: "General" },
	{ id: "account", title: "Account & security" },
	{ id: "network", title: "Network & remote access" },
	{ id: "apps", title: "Apps & data" },
	{ id: "system", title: "System" },
];

/**
 * The sections in the order of their groups (the sidebar of the Settings window, the phone's grouped list, the tab strip of the
 * classic layout, the command palette). "Appearance & Dock" holds the theme and the phone's dock too, so it is there with the
 * `desktop` feature off (it then saves on this device only).
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
	{
		id: "appearance",
		label: "Appearance & Dock",
		href: "/settings/appearance",
		group: "general",
		icon: "sliders",
		sub: "Theme, Dock, wallpaper, windows",
		words: "desktop",
	},
	{
		id: "device",
		label: "This device",
		href: "/settings/device",
		group: "general",
		icon: "smartphone",
		sub: "Install on iPhone, shortcuts, log out",
	},
	{
		id: "signin",
		label: "Sign-in security",
		href: "/settings/sign-in",
		group: "account",
		icon: "shield",
		sub: "Two-factor, passkeys, known devices",
		words: "security & keys disk encryption unlock log",
	},
	{
		id: "keys",
		label: "Keys & tokens",
		href: "/settings/keys",
		group: "account",
		icon: "key",
		sub: "SSH keys, known hosts, API tokens",
		words: "security & keys",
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
		id: "sign-in-outside",
		label: "Sign-in from outside",
		href: "/settings/sign-in-outside",
		group: "account",
		icon: "log-out",
		sub: "Passkeys for Cloudflare and apps",
		words: "openid oidc cloudflare provider",
		feature: ["app-login", "app-login.provider", "gateway"],
	},
	{
		id: "names",
		label: "Names & DNS",
		href: "/settings/names",
		group: "network",
		icon: "globe",
		sub: "Names, certificate, private DNS",
		words: "network gateway",
		feature: "settings.network",
	},
	{
		id: "tailscale",
		label: "Tailscale",
		href: "/settings/tailscale",
		group: "network",
		icon: "network",
		sub: "Connection and advertised routes",
		words: "network",
		feature: "settings.network",
	},
	{
		id: "cloudflare",
		label: "Cloudflare",
		href: "/settings/cloudflare",
		group: "network",
		icon: "tunnel",
		sub: "Tunnel, API token, public addresses",
		words: "network",
		feature: "docker.tunnel",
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
		id: "docker",
		label: "Docker",
		href: "/settings/docker",
		group: "apps",
		icon: "container",
		sub: "Deploy history and revisions kept",
		feature: "docker",
	},
	{
		id: "terminal",
		label: "Terminal & Claude Code",
		href: "/settings/terminal",
		group: "apps",
		icon: "terminal",
		sub: "Claude Code plugin, VS Code idle time",
		feature: "terminal",
	},
	{
		id: "backups",
		label: "Backups",
		href: "/backups",
		group: "apps",
		icon: "archive",
		sub: "Schedule, destination and history",
		feature: "settings.backups",
		opens: "Backups",
	},
	{
		id: "disks",
		label: "Disks",
		href: "/disk",
		group: "apps",
		icon: "hard-drive",
		sub: "Space, drives, NAS shares",
		opens: "Disk",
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
		id: "updates",
		label: "Updates",
		href: "/settings/updates",
		group: "system",
		icon: "download",
		sub: "neod releases and going back",
		feature: "updates",
	},
	{
		id: "notifications",
		label: "Notifications",
		href: "/settings/notifications",
		group: "system",
		icon: "inbox",
		sub: "E-mail and push messages",
	},
	{
		id: "about",
		label: "About",
		href: "/settings/about",
		group: "system",
		icon: "server",
		sub: "Version, licence, host, jobs",
		words: "system features",
	},
];

/**
 * Addresses of pages that moved: saved window layouts, bookmarks and sent messages still use them, so they stay for good. Each
 * entry is a row of the page table that takes the place of itself with the new page. No entry points at another old address.
 * (`/settings/connectivity`, `/settings/storage` and `/settings/backups` moved into other apps; their rows are with those.)
 */
export const LEGACY_ADDRESSES: readonly {
	from: string;
	to: string;
	/** The part of the new page the old page was, when it is only a part. */
	hash?: string;
}[] = [
	{ from: "/settings/security", to: "/settings/sign-in" },
	{ from: "/settings/api-tokens", to: "/settings/keys", hash: "api-tokens" },
	{ from: "/settings/network", to: "/settings/names" },
	{ from: "/settings/system", to: "/settings/about" },
	{ from: "/settings/desktop", to: "/settings/appearance" },
];

const isVisible = (
	section: SettingsSection,
	features: readonly FeatureId[] | undefined,
) =>
	[section.feature ?? []]
		.flat()
		.every((needed) => Boolean(features?.includes(needed)));

export function visibleSections(
	features: readonly FeatureId[] | undefined,
): SettingsSection[] {
	return SETTINGS_SECTIONS.filter((s) => isVisible(s, features));
}

/** Where `/settings` goes in a wide window: the first row that does not open another app. */
export function firstPage(
	features: readonly FeatureId[] | undefined,
): SettingsSection {
	// Appearance & Dock needs no feature, so there is always such a row.
	return visibleSections(features).find((s) => !s.opens) as SettingsSection;
}

/** The groups with their visible sections; a group whose sections are all off is left out. */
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
