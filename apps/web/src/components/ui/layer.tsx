import {
	createContext,
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";

/**
 * Where the overlays of a subtree (dialogs, sheets, menus, tooltips, the command palette) live.
 *
 * The default is the classic UI: everything portals to `document.body` and dialogs are modal to the
 * whole page. A desktop window provides its own value (see `useWindowLayer`) so that its overlays render
 * into a per-window layer, are modal to that window only and stay inside its bounds.
 */
export type LayerValue = {
	/** Portal target. `null` means `document.body`. */
	container: HTMLElement | null;
	/** `true`: Radix modal mode (page-wide). `false`: window-modal, see `components/ui/dialog.tsx`. */
	modal: boolean;
	/** Collision boundary for menus and tooltips. `null`: the Radix default (the viewport). */
	boundary: HTMLElement | null;
	/** Is this layer's window the focused one? Read at event time (not reactive). */
	isActive: () => boolean;
	/** Called with `true` when a dialog opens in this layer and `false` when it closes. */
	onDialogOpenChange: (open: boolean) => void;
};

const noop = () => {};

/** Exactly today's behaviour. */
export const DEFAULT_LAYER: LayerValue = {
	container: null,
	modal: true,
	boundary: null,
	isActive: () => true,
	onDialogOpenChange: noop,
};

export const LayerContext = createContext<LayerValue>(DEFAULT_LAYER);

export const useLayer = () => useContext(LayerContext);

/**
 * State for a window that hosts a layer (used by `WindowFrame` and the test harness).
 *
 * ```tsx
 * const { value, layerRef, bodyRef, ready, dialogOpen } = useWindowLayer(() => focused);
 * <LayerContext.Provider value={value}>
 *   <div ref={bodyRef} className="layer-body" inert={dialogOpen}>{ready ? children : null}</div>
 *   <div ref={layerRef} className="layer-root" />
 * </LayerContext.Provider>
 * ```
 *
 * - `ready` turns true once both elements exist; render the content only then, otherwise an overlay that
 *   is open on the first render would portal to `document.body`.
 * - `dialogOpen` is true while a dialog is open in the layer: put `inert` on the window body then.
 */
export function useWindowLayer(isActive: () => boolean) {
	const [container, layerRef] = useState<HTMLElement | null>(null);
	const [boundary, bodyRef] = useState<HTMLElement | null>(null);
	const [openDialogs, setOpenDialogs] = useState(0);
	const isActiveRef = useRef(isActive);
	isActiveRef.current = isActive;
	const onDialogOpenChange = useCallback((open: boolean) => {
		setOpenDialogs((n) => Math.max(0, n + (open ? 1 : -1)));
	}, []);
	const value = useMemo<LayerValue>(
		() => ({
			container,
			modal: false,
			boundary,
			isActive: () => isActiveRef.current(),
			onDialogOpenChange,
		}),
		[container, boundary, onDialogOpenChange],
	);
	return {
		value,
		layerRef,
		bodyRef,
		ready: container !== null && boundary !== null,
		dialogOpen: openDialogs > 0,
	};
}

/* ---- Window-scoped Escape and focus trap ---------------------------------------------------------------- */

type DialogEntry = {
	layer: () => LayerValue;
	close: () => void;
	content: RefObject<HTMLElement | null>;
	closable: boolean;
};

/**
 * Open window-modal dialogs in opening order. Radix keeps one global layer stack and only the most recently
 * opened layer sees Escape; with dialogs in two windows that is often the wrong one. So windowed dialogs
 * opt out of Radix' Escape and are closed from here: the newest dialog whose window is focused.
 */
const stack: DialogEntry[] = [];

const TABBABLE =
	'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function topOfActiveWindow() {
	for (let i = stack.length - 1; i >= 0; i--) {
		const entry = stack[i];
		if (entry?.layer().isActive()) return entry;
	}
	return undefined;
}

const deferred = new WeakSet<Event>();

/**
 * `onEscapeKeyDown` for a windowed dialog: stops Radix from closing it (it only knows one global stack) and
 * leaves the key to `useLayerDialog`, which picks the dialog of the focused window.
 */
export function deferEscapeToLayer(event: Event) {
	deferred.add(event);
	event.preventDefault();
}

function onKeyDown(event: KeyboardEvent) {
	// A Radix layer that handled the key (an open menu, a tooltip, a global modal) already called preventDefault.
	if (event.defaultPrevented && !deferred.has(event)) return;
	if (event.key === "Escape") {
		const top = topOfActiveWindow();
		if (!top?.closable) return;
		event.preventDefault();
		top.close();
	} else if (event.key === "Tab") {
		// Radix wraps Tab at the dialog's edges while focus is inside it. What it cannot see is focus that
		// is nowhere (the window was activated by a click on its inert body): pull it into the dialog.
		const top = topOfActiveWindow();
		const content = top?.content.current;
		if (!content) return;
		const active = document.activeElement;
		if (active && active !== document.body) return;
		const items = [...content.querySelectorAll<HTMLElement>(TABBABLE)];
		const target = event.shiftKey ? items.at(-1) : items[0];
		event.preventDefault();
		(target ?? content).focus();
	}
}

/**
 * Registers an open dialog with its layer: counts it (`onDialogOpenChange`), and makes Escape and a lost Tab
 * focus act on it while its window is focused. Does nothing for the default (page-modal) layer except
 * report the count, which is a no-op there.
 */
export function useLayerDialog({
	layer,
	open,
	closable,
	close,
	content,
}: {
	layer: LayerValue;
	open: boolean;
	/** `false` for persistent dialogs: Escape does not close them. */
	closable: boolean;
	close: () => void;
	content: RefObject<HTMLElement | null>;
}) {
	const latest = useRef({ layer, close, closable });
	latest.current = { layer, close, closable };
	const { onDialogOpenChange } = layer;
	const windowed = !layer.modal;

	useEffect(() => {
		if (!open) return;
		onDialogOpenChange(true);
		return () => onDialogOpenChange(false);
	}, [open, onDialogOpenChange]);

	useEffect(() => {
		if (!open || !windowed) return;
		const entry: DialogEntry = {
			layer: () => latest.current.layer,
			close: () => latest.current.close(),
			content,
			get closable() {
				return latest.current.closable;
			},
		};
		if (stack.length === 0) document.addEventListener("keydown", onKeyDown);
		stack.push(entry);
		return () => {
			stack.splice(stack.indexOf(entry), 1);
			if (stack.length === 0)
				document.removeEventListener("keydown", onKeyDown);
		};
	}, [open, windowed, content]);
}
