import type { AppNav } from "@/features/native/app-navs";

/** The Disk app's sections (Settings > Storage moved into them). NAS shares need the storage feature, the reserve the machines. Drives were Mounts (`/disk/mounts` redirects). */
export const diskNav: AppNav = {
	app: "disk",
	native: true,
	roots: [
		{ id: "overview", label: "Overview", href: "/disk", icon: "dashboard" },
		{ id: "space", label: "Space", href: "/disk/space", icon: "pie-chart" },
		{
			id: "nas",
			label: "NAS shares",
			href: "/disk/nas",
			icon: "hard-drive",
			feature: "settings.storage",
		},
		{
			id: "where",
			label: "Where things are",
			href: "/disk/where",
			icon: "folder",
			feature: "settings.storage",
		},
		{ id: "drives", label: "Drives", href: "/disk/drives", icon: "plug" },
		{
			id: "reserve",
			label: "Machine reserve",
			href: "/disk/reserve",
			icon: "memory",
			feature: "machines",
		},
	],
};
