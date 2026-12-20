import type { AppNav } from "@/features/native/app-navs";

/** The Drop app's sections (the history, the public links, the rooms and the settings). */
export const dropNav: AppNav = {
	app: "drop",
	native: true,
	roots: [
		{ id: "history", label: "History", href: "/drop", icon: "inbox" },
		{ id: "links", label: "Links", href: "/drop/links", icon: "link" },
		{ id: "rooms", label: "Rooms", href: "/drop/rooms", icon: "send" },
		{
			id: "settings",
			label: "Settings",
			href: "/drop/settings",
			icon: "settings",
		},
	],
};
