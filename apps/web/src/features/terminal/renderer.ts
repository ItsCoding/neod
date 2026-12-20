import type { ITerminalAddon, Terminal } from "@xterm/xterm";
import { useSyncExternalStore } from "react";

/**
 * Which renderer draws the terminal: `auto` is the GPU (WebGL) renderer with the DOM renderer as the fallback, `standard`
 * is always the DOM renderer. A per-browser choice (GPU, driver and screen differ from one device to the next), so it is
 * kept in this browser's localStorage and not with the shared terminal settings.
 */
export type RendererMode = "auto" | "standard";

export const RENDERER_OPTIONS: { id: RendererMode; label: string }[] = [
	{ id: "auto", label: "Auto (GPU)" },
	{ id: "standard", label: "Standard (no GPU)" },
];

/** What a browser that never chose gets. Set it to "standard" to make the GPU renderer opt-in. */
export const DEFAULT_RENDERER: RendererMode = "auto";

export const RENDERER_KEY = "neo.terminal.renderer";

const isMode = (value: unknown): value is RendererMode =>
	value === "auto" || value === "standard";

export function readRenderer(): RendererMode {
	try {
		const stored = localStorage.getItem(RENDERER_KEY);
		return isMode(stored) ? stored : DEFAULT_RENDERER;
	} catch {
		return DEFAULT_RENDERER;
	}
}

const listeners = new Set<() => void>();
/** Set only when localStorage is blocked: the choice then lasts until the page closes. */
let memory: RendererMode | undefined;

export function writeRenderer(mode: RendererMode): void {
	try {
		localStorage.setItem(RENDERER_KEY, mode);
	} catch {
		// storage blocked: the choice lasts until the page is closed
		memory = mode;
	}
	for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	// Another tab of the same browser changed it.
	const onStorage = (event: StorageEvent) => {
		if (event.key === RENDERER_KEY) listener();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

/** The browser's renderer choice and the function that changes it. */
export function useRenderer(): [RendererMode, (mode: RendererMode) => void] {
	const mode = useSyncExternalStore(subscribe, () => memory ?? readRenderer());
	return [mode, writeRenderer];
}

/** The part of the xterm.js terminal that the GPU renderer needs. */
export type GpuTerminal = Pick<
	Terminal,
	"rows" | "loadAddon" | "refresh" | "clearTextureAtlas"
>;

/** The part of `WebglAddon` that is used (a fake in tests). */
export type GpuAddon = ITerminalAddon & {
	onContextLoss(listener: () => void): unknown;
	onAddTextureAtlasCanvas(listener: () => void): unknown;
	onRemoveTextureAtlasCanvas(listener: () => void): unknown;
	onChangeTextureAtlas(listener: () => void): unknown;
};

/** After a new atlas page the rows drawn meanwhile are redrawn once, at most this often. */
export const ATLAS_REPAINT_MS = 200;
/** After a lost GPU context the renderer is made again after this long... */
export const CONTEXT_RETRY_MS = 1000;
/** ...at most this many times in `CONTEXT_WINDOW_MS`; after that the DOM renderer stays. */
export const CONTEXT_RETRIES = 3;
export const CONTEXT_WINDOW_MS = 60_000;

/**
 * Every terminal of the page that may be drawing with the GPU renderer. xterm.js keeps ONE glyph atlas for all terminals
 * with the same font, size, colours and pixel ratio, and each terminal remembers where in it its glyphs are. Dropping the
 * atlas for one terminal (`clearTextureAtlas`) therefore leaves the others pointing at slots that the next glyphs
 * overwrite: as soon as they redraw, they show glyph fragments from the wrong cells (reproduced with two terminals in
 * one page: the first one garbles when the second one is opened and repaints). So a repaint is for all of them at once.
 */
const live = new Set<{
	active: () => boolean;
	clearAndRedraw: () => void;
}>();

export type GpuRenderer = {
	/** Use the GPU renderer (a no-op when it already is, or when this browser has none). */
	enable(): void;
	/** Back to the DOM renderer. */
	disable(): void;
	active(): boolean;
	/** The glyph cache or the cell size may be out of date (fonts, pixel ratio, theme, tab visible again): rebuild and redraw. */
	repaint(): void;
	dispose(): void;
};

/**
 * Owns the GPU renderer of a terminal. What it guards against (found on Chrome/macOS with Metal, reproduced with a script
 * that prints many differently styled glyphs; see terminal-clipboard-as-built.md):
 * - Rows that were drawn while the glyph atlas grew a new page can keep pointing at texture data that was not ready, and
 *   show as garbled glyph fragments or solid blocks until they are drawn again. `terminal.refresh` repairs it, so every
 *   atlas change schedules one redraw of the viewport.
 * - A lost context (GPU reset, sleep, memory pressure) falls back to the DOM renderer at once and the GPU renderer is made
 *   again a moment later, a few times at most.
 */
export function createGpuRenderer(
	term: GpuTerminal,
	create: () => GpuAddon,
): GpuRenderer {
	let addon: GpuAddon | undefined;
	let wanted = false;
	let repaintTimer: ReturnType<typeof setTimeout> | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let losses: number[] = [];

	const redraw = () => term.refresh(0, Math.max(term.rows - 1, 0));
	const clearAndRedraw = () => {
		term.clearTextureAtlas();
		redraw();
	};
	const member = { active: () => addon !== undefined, clearAndRedraw };
	live.add(member);
	const scheduleRepaint = () => {
		if (repaintTimer) return;
		repaintTimer = setTimeout(() => {
			repaintTimer = undefined;
			if (addon) redraw();
		}, ATLAS_REPAINT_MS);
	};

	function start() {
		let next: GpuAddon | undefined;
		try {
			const made = create();
			next = made;
			made.onContextLoss(() => {
				if (addon !== made) return;
				stop();
				const now = Date.now();
				losses = [...losses, now].filter((t) => now - t < CONTEXT_WINDOW_MS);
				if (wanted && losses.length <= CONTEXT_RETRIES) {
					retryTimer = setTimeout(() => {
						retryTimer = undefined;
						if (wanted && !addon) start();
					}, CONTEXT_RETRY_MS);
				}
			});
			made.onAddTextureAtlasCanvas(scheduleRepaint);
			made.onRemoveTextureAtlasCanvas(scheduleRepaint);
			made.onChangeTextureAtlas(scheduleRepaint);
			term.loadAddon(made);
			addon = made;
		} catch {
			// no WebGL2 here: the DOM renderer stays
			addon = undefined;
			try {
				next?.dispose();
			} catch {
				// never got going
			}
		}
	}

	function stop() {
		clearTimeout(repaintTimer);
		repaintTimer = undefined;
		const old = addon;
		addon = undefined;
		try {
			old?.dispose();
		} catch {
			// already gone
		}
	}

	const disable = () => {
		wanted = false;
		clearTimeout(retryTimer);
		retryTimer = undefined;
		stop();
	};

	return {
		enable() {
			wanted = true;
			if (!addon) start();
		},
		disable,
		active: () => addon !== undefined,
		repaint() {
			clearAndRedraw();
			// The atlas may be shared: everyone who draws from it starts over, not just this terminal.
			for (const other of live) {
				if (other !== member && other.active()) other.clearAndRedraw();
			}
		},
		dispose() {
			disable();
			live.delete(member);
		},
	};
}
