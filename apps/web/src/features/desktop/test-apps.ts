import type { AppDef } from "./registry";

/**
 * Placeholder apps of milestone M2 (Notes, Counter, Long list): content for the window manager's component tests.
 * Product code never imports this file; the real apps are in `builtin-apps.ts`.
 */
export const PLACEHOLDER_APPS: readonly AppDef[] = [
	{
		id: "notes",
		title: "Notes",
		icon: "file-text",
		tone: "orange",
		single: false,
		defaultSize: { w: 560, h: 420 },
		minSize: { w: 300, h: 220 },
		kw: "text write",
		load: () => import("./test-apps/Notes"),
	},
	{
		id: "counter",
		title: "Counter",
		icon: "plus",
		tone: "purple",
		single: true,
		defaultSize: { w: 420, h: 320 },
		minSize: { w: 280, h: 200 },
		kw: "number count",
		load: () => import("./test-apps/Counter"),
	},
	{
		id: "list",
		title: "Long list",
		icon: "list",
		tone: "teal",
		single: true,
		defaultSize: { w: 520, h: 460 },
		minSize: { w: 300, h: 240 },
		kw: "scroll rows table",
		load: () => import("./test-apps/LongList"),
	},
];

export const PLACEHOLDER_PINS: readonly string[] = ["notes", "counter", "list"];
