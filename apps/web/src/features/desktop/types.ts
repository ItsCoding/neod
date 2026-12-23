/** Rectangle in CSS px, relative to the window layer (the desktop below the menu bar). */
export type Rect = { x: number; y: number; w: number; h: number };
export type Size = { w: number; h: number };

export type WinId = string;
/** The halves and quarters the keys and the screen edges name. */
export type TileZone = "left" | "right" | "tl" | "tr" | "bl" | "br";
/** A snapped window's place: parts (0 to 1) of the free desktop, so it survives a resize and a moved border. */
export type Place = { x: number; y: number; w: number; h: number };
/** One of the desktops (spec B); see `desk-model.ts`. */
export type DeskId = number;
export type WinState = "normal" | "minimized" | "maximized" | "tiled";
/** The state a minimized window returns to. */
export type RestoreState = "normal" | "maximized" | "tiled";

export type Win = {
	id: WinId;
	/** Registry app id (icon, default size, single or multi instance). */
	app: string;
	/** Window identity: one window per key for single-instance apps. */
	key: string;
	/** Router windows: the href inside the window. */
	href: string | null;
	/** Service windows: the gateway route id. */
	svc: string | null;
	title: string;
	bounds: Rect;
	/** Smallest size the window can be resized to. */
	min: Size;
	state: WinState;
	/** The state `state === "minimized"` returns to. */
	before: RestoreState;
	tile: Place | null;
	/** Bounds before maximize or tile; null while the window is `normal`. */
	restore: Rect | null;
	/** False for a window restored from storage as minimized until it is first shown (content is not mounted before). */
	mountedOnce: boolean;
	/** The title bar is hidden (fill mode); a hover strip at the top reveals it. */
	chromeless: boolean;
	/** The app's sidebar: open, closed, or null for "by the window's width" (open above 820 px). Persisted. */
	sidebar: boolean | null;
	/** Dock badge (attention count); not persisted. */
	badge: number | null;
	/** The desktop the window is on. */
	desk: DeskId;
};

export type DesktopState = {
	v: 1;
	windows: Record<WinId, Win>;
	/** Z-order, bottom to top, over all desktops. */
	order: WinId[];
	/** Always a window of the shown desktop, or none. */
	focused: WinId | null;
	/** The window layer: windows live inside it and maximize to it. */
	area: Rect;
	/** Counter for window ids. */
	seq: number;
	/** The desktops from left to right, at least one. */
	desks: DeskId[];
	/** The shown one. */
	desk: DeskId;
	/** Counter for desktop ids. */
	deskSeq: number;
};
