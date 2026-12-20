import type { AppNav } from "@/features/native/app-navs";
import { AssistantSidebarSlot } from "./sidebar-slot";

/**
 * The Assistant is one window. On a wide frame the chat rail is the window's sidebar (the page puts it into the slot below; the
 * slim rail is the collapsed sidebar); on a compact frame and on the phone the rail is the root screen, and a chat, a pane
 * (Memory, House rules, Settings) and the console are screens pushed on it.
 */
export const assistantNav: AppNav = {
	app: "assistant",
	native: true,
	roots: [],
	listRoot: true,
	Sidebar: AssistantSidebarSlot,
};
