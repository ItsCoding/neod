import type { AppNav } from "@/features/native/app-navs";
import { NotesSidebarSlot } from "./sidebar-slot";

/**
 * Notes is one window. On a wide frame the tree is the window's sidebar (the app puts it into the slot below); on a compact
 * frame and on the phone the tree is the root screen and `/notes/<id>` is pushed on top of it.
 */
export const notesNav: AppNav = {
	app: "notes",
	native: true,
	roots: [],
	listRoot: true,
	Sidebar: NotesSidebarSlot,
};
