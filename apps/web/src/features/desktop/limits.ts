/** Hard limits enforced by the window manager (spec section 4). */
export const MAX_WINDOWS = 24;
export const MAX_DESKS = 8;
/** Smallest window when an app does not say otherwise. */
export const DEFAULT_MIN_SIZE = { w: 320, h: 200 } as const;
export const DEFAULT_SIZE = { w: 720, h: 480 } as const;
/** Height of the title bar; at least this much of a window stays inside the desktop vertically. */
export const TITLE_BAR_HEIGHT = 38;
/** At least this much of a window's width stays reachable inside the desktop. */
export const KEEP_VISIBLE = 48;
/** Cascade offset between new windows. */
export const CASCADE_STEP = 28;
/** The pointer within this many px of an edge shows a snap preview. */
export const SNAP_EDGE = 8;
/** Corner zones reach this far along the edge. */
export const SNAP_CORNER = 48;
/** Keyboard move/resize steps. */
export const KEY_STEP = 16;
export const KEY_STEP_BIG = 64;
/** A drag starts after the pointer moved this far (a click on the title bar must not move the window). */
export const DRAG_THRESHOLD = 4;
