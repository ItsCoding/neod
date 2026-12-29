import type { IconName } from "@/components/icons";
import type { FeatureId } from "@/lib/trpc";

export type SectionId =
	| "datetime"
	| "appearance"
	| "device"
	| "account"
	| "signin"
	| "keys"
	| "guests"
	| "sign-in-outside"
	| "names"
	| "tailscale"
	| "cloudflare"
	| "access"
	| "firewall"
	| "docker"
	| "vms"
	| "terminal"
	| "backups"
	| "disks"
	| "sharing"
	| "boxes"
	| "updates"
	| "notifications"
	| "power"
	| "logs"
	| "advanced"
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
	/**
	 * Set for a page that is not built yet (its `sub` is then `SOON_TEXT`): drawn quietly, left out of the search, never
	 * where Settings opens. The text is what the page says beside that line, or "" for nothing more. To drop such a row,
	 * delete its entry below and its id above; to build it, delete `soon` and add its page to `pages.tsx`.
	 */
	soon?: SoonNote;
};

/** Where something of a page that is not built yet is found today: `before`, a link, `after`. */
export type SoonNote =
	"" | { before: string; link: string; href: string; after: string };

/** The line under the title of a page that is not built yet. */
export const SOON_TEXT = "Under construction, coming soon";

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
		id: "datetime",
		label: "Date, time & name",
		href: "/settings/datetime",
		group: "general",
		icon: "clock",
		sub: "Host name, time zone, clock, date format",
		words: "timezone ntp hostname rename 12-hour 24-hour",
	},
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
		sub: "Install on iPhone, Android, computer",
	},
	{
		id: "account",
		label: "Account",
		href: "/settings/account",
		group: "account",
		icon: "user",
		sub: SOON_TEXT,
		soon: {
			before: "Change your password under ",
			link: "Sign-in security",
			href: "/settings/sign-in#change-password",
			after: ".",
		},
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
		id: "firewall",
		label: "Firewall & ports",
		href: "/settings/firewall",
		group: "network",
		icon: "shield-alert",
		sub: SOON_TEXT,
		soon: "",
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
		id: "vms",
		label: "Virtual machines",
		href: "/settings/vms",
		group: "apps",
		icon: "monitor",
		sub: SOON_TEXT,
		feature: "machines",
		soon: "",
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
		id: "sharing",
		label: "File sharing",
		href: "/settings/sharing",
		group: "apps",
		icon: "share-2",
		sub: SOON_TEXT,
		soon: "",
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
		id: "power",
		label: "Power & services",
		href: "/settings/power",
		group: "system",
		icon: "power",
		sub: "Restart, shut down, health of services",
		words:
			"reboot shutdown switch off uptime caddy dnsmasq cloudflared root helper",
	},
	{
		id: "logs",
		label: "Logs & audit",
		href: "/settings/logs",
		group: "system",
		icon: "file-text",
		sub: "The system's log, and who did what",
		words: "journal journalctl history audit log",
	},
	{
		id: "advanced",
		label: "Advanced",
		href: "/settings/advanced",
		group: "system",
		icon: "wrench",
		sub: "neo.env, reset and run setup again",
		words: "environment variables neo.env defaults first-run wizard",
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

/** The pages the search offers: not the rows that open another app, and nothing that is not built yet. */
export function searchablePages(
	features: readonly FeatureId[] | undefined,
): SettingsSection[] {
	return visibleSections(features).filter(
		(s) => !s.opens && s.soon === undefined,
	);
}

/** Where `/settings` goes in a wide window: the first built page of Settings itself. */
export function firstPage(
	features: readonly FeatureId[] | undefined,
	sections: readonly SettingsSection[] = SETTINGS_SECTIONS,
): SettingsSection {
	// Date, time & name needs no feature, so there is always such a row.
	return sections.find(
		(s) => isVisible(s, features) && !s.opens && s.soon === undefined,
	) as SettingsSection;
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
