import {
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";

/** The sidebar column's width before the owner changes it (the `.nx-side` width in native.css). */
export const SIDEBAR_DEFAULT = 232;
export const SIDEBAR_MIN = 180;
/** What the arrow keys change the width by. */
export const SIDEBAR_STEP = 16;
/** The main part of the frame keeps at least this much, and the sidebar takes at most this share of the frame. */
const MAIN_MIN = 320;
const MAX_SHARE = 0.6;
/** The most while the frame has not been measured yet. */
const MAX_UNMEASURED = 600;

export function sidebarBounds(frameWidth: number | null): {
	min: number;
	max: number;
} {
	if (frameWidth === null || frameWidth <= 0)
		return { min: SIDEBAR_MIN, max: MAX_UNMEASURED };
	const max = Math.floor(
		Math.min(frameWidth * MAX_SHARE, frameWidth - MAIN_MIN),
	);
	return { min: SIDEBAR_MIN, max: Math.max(SIDEBAR_MIN, max) };
}

export function clampSidebar(width: number, frameWidth: number | null): number {
	const { min, max } = sidebarBounds(frameWidth);
	return Math.min(max, Math.max(min, Math.round(width)));
}

// ---- the stored width: one value per app and browser, shared by every window of the app

const listeners = new Set<() => void>();
const notify = () => {
	for (const listener of listeners) listener();
};

function subscribe(listener: () => void) {
	listeners.add(listener);
	// another tab of the same browser changed it
	window.addEventListener("storage", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", listener);
	};
}

function readStored(key: string): number | null {
	try {
		const n = Number(localStorage.getItem(key));
		return Number.isFinite(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

function writeStored(key: string, width: number | null) {
	try {
		if (width === null) localStorage.removeItem(key);
		else localStorage.setItem(key, String(width));
	} catch {
		// storage is off: the width lasts until the page closes (the drag state) and no longer
	}
	notify();
}

export type SidebarResize = {
	/** The localStorage key of the width; apps use their own so each remembers its own column. */
	storageKey: string;
};

/**
 * The sidebar column with a drag handle on its edge. The width is remembered per browser under `storageKey` and shared by
 * every window of the app; the frame's width bounds it (180 px at least, 60 % of the frame at most, 320 px left for the
 * main part). The handle is a vertical separator: arrow keys move it by 16 px, Home and End go to the ends, a double click
 * resets it.
 */
export function ResizableSide({
	id,
	storageKey,
	frameWidth,
	children,
}: {
	id?: string;
	storageKey: string;
	frameWidth: number | null;
	children: ReactNode;
}) {
	const stored = useSyncExternalStore(
		subscribe,
		() => readStored(storageKey),
		() => null,
	);
	// while the pointer is down the width follows it; it is stored when the pointer lets go
	const [drag, setDrag] = useState<number | null>(null);
	const start = useRef<{ x: number; width: number } | null>(null);
	const { min, max } = sidebarBounds(frameWidth);
	const width = clampSidebar(drag ?? stored ?? SIDEBAR_DEFAULT, frameWidth);

	const commit = (next: number | null) =>
		writeStored(
			storageKey,
			next === null ? null : clampSidebar(next, frameWidth),
		);

	const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
		if (e.button !== 0) return;
		start.current = { x: e.clientX, width };
		e.currentTarget.setPointerCapture?.(e.pointerId);
		setDrag(width);
		e.preventDefault();
	};
	const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
		const from = start.current;
		if (from)
			setDrag(clampSidebar(from.width + e.clientX - from.x, frameWidth));
	};
	const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
		if (!start.current) return;
		const final = clampSidebar(
			start.current.width + e.clientX - start.current.x,
			frameWidth,
		);
		start.current = null;
		e.currentTarget.releasePointerCapture?.(e.pointerId);
		commit(final);
		setDrag(null);
	};
	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		const next =
			e.key === "ArrowLeft"
				? width - SIDEBAR_STEP
				: e.key === "ArrowRight"
					? width + SIDEBAR_STEP
					: e.key === "Home"
						? min
						: e.key === "End"
							? max
							: null;
		if (next === null) return;
		e.preventDefault();
		commit(next);
	};

	return (
		<>
			<div className="nx-side" id={id} style={{ width }}>
				{children}
			</div>
			{/* biome-ignore lint/a11y/useSemanticElements: a focusable, valued separator is the window-splitter pattern; <hr> cannot take a value */}
			<div
				role="separator"
				aria-orientation="vertical"
				aria-label="Resize the sidebar"
				aria-controls={id}
				aria-valuenow={width}
				aria-valuemin={min}
				aria-valuemax={max}
				tabIndex={0}
				className={drag === null ? "nx-resize" : "nx-resize is-drag"}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={onPointerUp}
				onDoubleClick={() => commit(null)}
				onKeyDown={onKeyDown}
			/>
		</>
	);
}
