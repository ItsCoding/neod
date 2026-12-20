import { z } from "zod";
import { clampRect, zoneRect } from "./geometry";
import { DEFAULT_MIN_SIZE, MAX_WINDOWS } from "./limits";
import { createInitialState, topShown } from "./reducer";
import type { DesktopStore, Signal } from "./store";
import type { DesktopState, Rect, Size, Win } from "./types";

/**
 * The window layout in localStorage (spec 3.3): `neo-desktop:v1`, written debounced and on `pagehide`.
 * Only layout is stored: never tickets, grants or page data.
 */
export const LAYOUT_KEY = "neo-desktop:v1";
export const SAVE_DELAY_MS = 500;

const Num = z.number().finite();
const StoredRect = z.object({ x: Num, y: Num, w: Num, h: Num });
const TileZone = z.enum(["left", "right", "tl", "tr", "bl", "br"]);

const StoredWindow = z.object({
	app: z.string().min(1).max(80),
	key: z.string().min(1).max(300),
	href: z.string().max(2048).nullable(),
	svc: z.string().max(80).nullable(),
	title: z.string().max(200),
	bounds: StoredRect,
	state: z.enum(["normal", "minimized", "maximized", "tiled"]),
	before: z.enum(["normal", "maximized", "tiled"]).default("normal"),
	tile: TileZone.nullable(),
	restore: StoredRect.nullable(),
	/** Layouts stored before the sidebar existed have none: "by width". */
	sidebar: z.boolean().nullable().default(null),
});

const StoredLayout = z.object({
	v: z.literal(1),
	/** Z-order, bottom to top. */
	windows: z.array(StoredWindow).max(MAX_WINDOWS),
	pins: z.array(z.string().max(80)).max(24).optional(),
});
export type StoredLayout = z.infer<typeof StoredLayout>;

export function serializeLayout(
	state: DesktopState,
	pins: readonly string[],
): string {
	const windows = state.order
		.map((id) => state.windows[id])
		.filter((win): win is Win => win !== undefined)
		.map((win) => ({
			app: win.app,
			key: win.key,
			href: win.href,
			svc: win.svc,
			title: win.title,
			bounds: win.bounds,
			state: win.state,
			before: win.before,
			tile: win.tile,
			restore: win.restore,
			sidebar: win.sidebar,
		}));
	const layout: StoredLayout = { v: 1, windows, pins: [...pins] };
	return JSON.stringify(layout);
}

export type HydrateContext = {
	/** The window layer now; bounds are re-clamped to it. */
	area: Rect;
	/** Smallest size of an app; unknown apps use the default. */
	minOf?: (app: string) => Size;
	/** Drops windows whose page, service route or feature is gone. */
	isValid?: (win: {
		app: string;
		key: string;
		href: string | null;
		svc: string | null;
	}) => boolean;
	/** The key a stored window has now (a release may have changed how keys are built); default: the stored one. */
	keyOf?: (win: { app: string; key: string; href: string | null }) => string;
};

/** Parses and validates stored JSON; null for anything that is not a valid v1 layout (the desktop then starts empty). */
export function parseLayout(raw: string | null): StoredLayout | null {
	if (!raw) return null;
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return null;
	}
	const parsed = StoredLayout.safeParse(json);
	return parsed.success ? parsed.data : null;
}

/** Builds the desktop state from a stored layout: invalid windows dropped, bounds re-clamped to the current area. */
export function hydrateLayout(
	layout: StoredLayout,
	ctx: HydrateContext,
): { state: DesktopState; pins: string[] | undefined } {
	let state = createInitialState(ctx.area);
	const windows: Record<string, Win> = {};
	const order: string[] = [];
	// Two stored windows with one key (a native app that had one window per detail, a changed key scheme, hand-edited
	// storage) collapse to the top-most one: the layout is stored bottom to top, so the last of a key wins.
	const keyed = layout.windows
		.filter((stored) => !ctx.isValid || ctx.isValid(stored))
		.map((stored) => ({ stored, key: ctx.keyOf?.(stored) ?? stored.key }));
	const topMost = keyed.filter(
		(entry, at) =>
			!keyed.slice(at + 1).some((later) => later.key === entry.key),
	);
	for (const { stored, key } of topMost) {
		const id = `w${order.length + 1}`;
		const min = ctx.minOf?.(stored.app) ?? DEFAULT_MIN_SIZE;
		const display = stored.state === "minimized" ? stored.before : stored.state;
		// A tiled window without a zone (hand-edited storage) is a normal one.
		const tiled = display === "tiled" && stored.tile !== null;
		const shown = tiled || display !== "tiled" ? display : "normal";
		const bounds =
			shown === "maximized"
				? zoneRect("max", ctx.area)
				: tiled && stored.tile
					? zoneRect(stored.tile, ctx.area)
					: clampRect(stored.bounds, ctx.area, min);
		const minimized = stored.state === "minimized";
		windows[id] = {
			id,
			app: stored.app,
			key,
			href: stored.href,
			svc: stored.svc,
			title: stored.title,
			bounds,
			min,
			state: minimized ? "minimized" : shown,
			before: shown,
			tile: tiled ? stored.tile : null,
			restore:
				shown === "normal"
					? null
					: stored.restore && clampRect(stored.restore, ctx.area, min),
			// A minimized window is chrome only until it is first shown.
			mountedOnce: !minimized,
			chromeless: false,
			sidebar: stored.sidebar,
			badge: null,
		};
		order.push(id);
	}
	state = { ...state, windows, order, seq: order.length };
	state = { ...state, focused: topShown(state) };
	return { state, pins: layout.pins };
}

export function loadLayout(
	storage: Pick<Storage, "getItem">,
	ctx: HydrateContext,
): { state: DesktopState; pins: string[] | undefined } | null {
	let raw: string | null = null;
	try {
		raw = storage.getItem(LAYOUT_KEY);
	} catch {
		return null;
	}
	const layout = parseLayout(raw);
	return layout ? hydrateLayout(layout, ctx) : null;
}

/**
 * Writes the layout 500 ms after the last change and immediately when the page is hidden or closed.
 * Returns a function that flushes and stops.
 */
export function startLayoutWriter(
	storage: Pick<Storage, "setItem">,
	store: Pick<DesktopStore, "getState" | "subscribe">,
	pins: Pick<Signal<readonly string[]>, "get" | "subscribe">,
	delay = SAVE_DELAY_MS,
): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let dirty = false;
	const flush = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		if (!dirty) return;
		dirty = false;
		try {
			storage.setItem(
				LAYOUT_KEY,
				serializeLayout(store.getState(), pins.get()),
			);
		} catch {
			// Storage full or blocked: the layout is a convenience, never an error.
		}
	};
	const schedule = () => {
		dirty = true;
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(flush, delay);
	};
	// Only layout fields change the stored value; window titles and so on are in it, badges are not, so compare the serialization.
	let last = serializeLayout(store.getState(), pins.get());
	const check = () => {
		const next = serializeLayout(store.getState(), pins.get());
		if (next === last) return;
		last = next;
		schedule();
	};
	const unsubscribe = [store.subscribe(check), pins.subscribe(check)];
	const onHide = () => flush();
	window.addEventListener("pagehide", onHide);
	return () => {
		window.removeEventListener("pagehide", onHide);
		for (const off of unsubscribe) off();
		flush();
	};
}
