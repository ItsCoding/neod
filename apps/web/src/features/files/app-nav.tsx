import type { AppNav } from "@/features/native/app-navs";
import { FilesSidebarSlot } from "./sidebar-slot";

/**
 * Files has a window per launch on the desktop (one app on the phone). On a wide frame the places and the folder tree are the
 * window's sidebar (the browser puts them into the slot below); on a compact frame and on the phone the root is the places
 * list, a folder is pushed on top of it and an open file on top of its folder.
 */
export const filesNav: AppNav = {
	app: "files",
	native: true,
	severalWindows: true,
	roots: [],
	listRoot: true,
	Sidebar: FilesSidebarSlot,
	resizableSidebar: true,
};
