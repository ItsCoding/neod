import {
	type KeyboardEvent,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { arrowFocus, focusWindow } from "./arrow-focus";
import { useController, useWindowTitles } from "./context";
import { isTyping } from "./keyboard";
import { type Layout, offeredLayouts } from "./layouts";
import { placeWindow } from "./snap-actions";
import { type DesktopController, useStoreSelector } from "./store";
import type { WinId } from "./types";

/** Where the layouts were opened from, when that was a place to type in this window. */
function typingIn(
	controller: DesktopController,
	id: WinId,
): HTMLElement | null {
	const from = controller.picker.get()?.from as HTMLElement | null;
	return from?.isConnected &&
		isTyping(from) &&
		from.closest(`[data-wm-id="${id}"]`)
		? from
		: null;
}

/** The small picture of one layout. Its places are buttons (`onPick`) or plain boxes with `hit` lit (the drag bar). */
export function LayoutTile({
	layout,
	onPick,
	hit,
}: {
	layout: Layout;
	/** `byKey`: Enter or Space (such a click has no count), not a mouse or a finger. */
	onPick?: (index: number, byKey: boolean) => void;
	hit?: number | null;
}) {
	return (
		<div className="wm-lay">
			{layout.places.map((place, index) => {
				const style = {
					left: `${place.x * 100}%`,
					top: `${place.y * 100}%`,
					width: `calc(${place.w * 100}% - 2px)`,
					height: `calc(${place.h * 100}% - 2px)`,
				};
				return onPick ? (
					<button
						key={place.name}
						type="button"
						style={style}
						aria-label={place.name}
						data-name={place.name}
						onClick={(event) => onPick(index, event.detail === 0)}
					/>
				) : (
					<b
						key={place.name}
						style={style}
						className={hit === index ? "on" : undefined}
						data-layout={layout.id}
						data-index={index}
					/>
				);
			})}
		</div>
	);
}

/** How long after the pointer left the button and the picker it stays open (the way there leaves both). */
export const PICKER_LEAVE_MS = 300;

/**
 * The layouts at the green button (spec A): opened by pointing at it, holding it, Down arrow, its key or the window menu.
 * Portalled into the desktop so the window does not clip it.
 */
export function LayoutPicker({
	id,
	anchor,
	focus,
	hover,
	onLeave,
	onEnter,
}: {
	id: WinId;
	anchor: RefObject<HTMLButtonElement | null>;
	focus: boolean;
	hover: boolean;
	onLeave: () => void;
	onEnter: () => void;
}) {
	const controller = useController();
	const titles = useWindowTitles();
	const width = useStoreSelector(controller.store, (s) => s.area.w);
	const win = useStoreSelector(controller.store, (s) => s.windows[id]);
	const ref = useRef<HTMLDivElement | null>(null);
	const [caption, setCaption] = useState("Choose a place");
	const [at, setAt] = useState<{ left: number; top: number } | null>(null);
	const host = anchor.current?.closest<HTMLElement>(".wm-desktop") ?? null;

	// Under the button; above it when there is no room below.
	useLayoutEffect(() => {
		const el = ref.current;
		const button = anchor.current;
		if (!el || !button) return;
		const box = button.getBoundingClientRect();
		const left = Math.max(
			8,
			Math.min(box.left - 8, window.innerWidth - el.offsetWidth - 8),
		);
		const below = box.bottom + 6;
		setAt({
			left,
			top:
				below + el.offsetHeight > window.innerHeight - 8
					? Math.max(34, box.top - el.offsetHeight - 6)
					: below,
		});
	}, [anchor]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: once it has a place (a hidden element takes no focus)
	useEffect(() => {
		if (focus && at)
			ref.current?.querySelector("button")?.focus({ preventScroll: true });
	}, [focus, at !== null]);

	useEffect(() => {
		const outside = (event: PointerEvent) => {
			const target = event.target as Node;
			if (ref.current?.contains(target) || anchor.current?.contains(target))
				return;
			controller.picker.set(null);
		};
		// Escape closes it wherever the focus is (opened by pointing, the focus is still in a window).
		const onEscape = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			const inside = ref.current?.contains(document.activeElement);
			const back =
				typingIn(controller, id) ??
				(controller.picker.get()?.byKeys ? anchor.current : null);
			controller.picker.set(null);
			if (!inside) return;
			if (back) back.focus({ preventScroll: true });
			else focusWindow(id);
		};
		document.addEventListener("pointerdown", outside, true);
		document.addEventListener("keydown", onEscape, true);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			document.removeEventListener("keydown", onEscape, true);
		};
	}, [controller, anchor, id]);

	if (!win || !host) return null;

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Tab") {
			event.preventDefault();
			controller.picker.set(null);
			anchor.current?.focus({ preventScroll: true });
		} else arrowFocus(event, event.currentTarget, "button");
	};
	const name = (target: EventTarget) => {
		const found = (target as HTMLElement).dataset.name;
		if (found) setCaption(found);
	};

	return createPortal(
		<div
			ref={ref}
			className="wm-picker"
			role="dialog"
			aria-label={`Layouts for ${titles.title(win)}. Arrow keys, Enter.`}
			style={at ?? { visibility: "hidden" }}
			onKeyDown={onKeyDown}
			onPointerOver={(event) => name(event.target)}
			onFocus={(event) => name(event.target)}
			onPointerEnter={hover ? onEnter : undefined}
			onPointerLeave={hover ? onLeave : undefined}
		>
			<div className="wm-lay-grid">
				{offeredLayouts(width).map((layout) => (
					<LayoutTile
						key={layout.id}
						layout={layout}
						onPick={(index, keyboard) => {
							// Chosen by keys, the offer takes the focus.
							// Opened while typing in this window: the keyboard goes back there first, and the offer leaves it there.
							const typing = typingIn(controller, id);
							typing?.focus({ preventScroll: true });
							placeWindow(controller, id, layout.id, index, { keyboard });
							// Chosen by keys with no offer to take it, the keyboard would be nowhere (a mouse: keyboard-home.ts).
							if (!typing && keyboard) focusWindow(id);
						}}
					/>
				))}
			</div>
			<div className="wm-lay-cap">{caption}</div>
		</div>,
		host,
	);
}
