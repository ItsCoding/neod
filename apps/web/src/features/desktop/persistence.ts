import { z } from "zod";
import { clampRect, zoneRect } from "./geometry";
import { placeRect, ZONES } from "./layouts";
import { DEFAULT_MIN_SIZE, MAX_DESKS, MAX_WINDOWS } from "./limits";
import { createInitialState, topShown } from "./reducer";
import type { DesktopStore, Signal } from "./store";
import type { DesktopState, Rect, Size, Win } from "./types";

/**
 * The window layout in localStorage (spec 3.3): `neo-desktop:v2`, written debounced and on `pagehide`.
 * Only layout is stored: never tickets, grants or page data. `neo-desktop:v1` (before snapped places and desktops) is read
 * while there is no v2 and never written, so an older neod started afterwards still finds the layout it left.
 */
export const LAYOUT_KEY = "neo-desktop:v2";
export const LEGACY_LAYOUT_KEY = "neo-desktop:v1";
export const SAVE_DELAY_MS = 500;

const Num = z.number().finite();
const StoredRect = z.object({ x: Num, y: Num, w: Num, h: Num });
const Part = z.number().min(0).max(1);
/** A snapped window's place, inside the desktop. */
const StoredPlace = z
	.object({ x: Part, y: Part, w: Part.gt(0), h: Part.gt(0) })
	.refine((p) => p.x + p.w <= 1.001 && p.y + p.h <= 1.001);
/** v1 stored the name of a half or a quarter. */
const LegacyTile = z
	.enum(["left", "right", "tl", "tr", "bl", "br"])
	.transform((zone) => ({ ...ZONES[zone] }));

/**
 * One stored window. What says which window it is must be right, or it is left out (the others stay); a damaged detail
 * of how it looked reads as its default.
 */
const storedWindow = <T extends z.ZodType>(tile: T) =>
	z.object({
		app: z.string().min(1).max(80),
		key: z.string().min(1).max(300),
		href: z.string().max(2048).nullable(),
		svc: z.string().max(80).nullable(),
		title: z.string().max(200),
		bounds: StoredRect,
		state: z
			.enum(["normal", "minimized", "maximized", "tiled"])
			.catch("normal"),
		before: z.enum(["normal", "maximized", "tiled"]).catch("normal"),
		tile: tile.nullable().catch(null),
		restore: StoredRect.nullable().catch(null),
		/** Layouts stored before the sidebar existed have none: "by width". */
		sidebar: z.boolean().nullable().catch(null),
		/** The place of the window's desktop in the row, from 0; layouts of before had one desktop. */
		desk: z
			.number()
			.int()
			.min(0)
			.max(MAX_DESKS - 1)
			.catch(0),
	});
const StoredWindow = storedWindow(StoredPlace);
const LegacyWindow = storedWindow(LegacyTile);

const Envelope = z.object({
	v: z.union([z.literal(1), z.literal(2)]),
	/** Z-order, bottom to top; each entry is checked on its own. */
	windows: z.array(z.unknown()),
	pins: z.array(z.string().max(80)).max(24).optional().catch(undefined),
	/** How many desktops there are, and which was shown (from 0). */
	desks: z.number().int().min(1).max(MAX_DESKS).catch(1),
	desk: z
		.number()
		.int()
		.min(0)
		.max(MAX_DESKS - 1)
		.catch(0),
});

export type StoredLayout = {
	v: 2;
	windows: z.infer<typeof StoredWindow>[];
	pins?: string[] | undefined;
	desks: number;
	desk: number;
};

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
			desk: state.desks.indexOf(win.desk),
		}));
	const layout: StoredLayout = {
		v: 2,
		windows,
		pins: [...pins],
		desks: state.desks.length,
		desk: state.desks.indexOf(state.desk),
	};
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

/**
 * Parses stored JSON of either version; null for anything that is not a layout at all. A window that cannot be read is left
 * out, and of more windows than the desktop holds the top-most stay: one bad entry never empties the desktop.
 */
export function parseLayout(raw: string | null): StoredLayout | null {
	if (!raw) return null;
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return null;
	}
	const parsed = Envelope.safeParse(json);
	if (!parsed.success) return null;
	const schema = parsed.data.v === 1 ? LegacyWindow : StoredWindow;
	const windows = parsed.data.windows
		.flatMap((entry) => {
			const win = schema.safeParse(entry);
			return win.success ? [win.data as z.infer<typeof StoredWindow>] : [];
		})
		.slice(-MAX_WINDOWS);
	const { pins, desks, desk } = parsed.data;
	return { v: 2, windows, pins, desks, desk };
}

/** Builds the desktop state from a stored layout: invalid windows dropped, bounds re-clamped to the current area. */
export function hydrateLayout(
	layout: StoredLayout,
	ctx: HydrateContext,
): { state: DesktopState; pins: string[] | undefined } {
	let state = createInitialState(ctx.area);
	// As many desktops as were stored, and no fewer than a stored window names; a shown one that is not there is the first.
	const count = Math.max(
		layout.desks,
		...layout.windows.map((stored) => stored.desk + 1),
	);
	const desks = Array.from({ length: count }, (_, i) => i + 1);
	state = {
		...state,
		desks,
		desk: desks[layout.desk] ?? 1,
		deskSeq: count,
	};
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
					? placeRect(stored.tile, ctx.area)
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
			desk: desks[stored.desk] ?? 1,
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
	let layout: StoredLayout | null;
	try {
		layout =
			parseLayout(storage.getItem(LAYOUT_KEY)) ??
			parseLayout(storage.getItem(LEGACY_LAYOUT_KEY));
	} catch {
		return null;
	}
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
