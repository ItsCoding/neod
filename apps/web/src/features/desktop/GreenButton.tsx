import { useEffect, useRef } from "react";
import { Icon } from "@/components/icons";
import { useController } from "./context";
import { LayoutPicker, PICKER_LEAVE_MS } from "./LayoutPicker";
import { openPicker } from "./snap-actions";
import { useSignal } from "./store";
import type { WinId } from "./types";

/** Pointing this long at the button opens the layouts; holding a finger on it, a little longer. */
export const PICKER_HOVER_MS = 350;
export const PICKER_HOLD_MS = 450;

/**
 * The window's green button: a click maximizes or restores, as always. Pointing at it, holding it (touch), Down arrow or
 * the context menu open the layouts.
 */
export function GreenButton({
	id,
	maximized,
}: {
	id: WinId;
	maximized: boolean;
}) {
	const controller = useController();
	const picker = useSignal(controller.picker);
	const open = picker?.id === id ? picker : null;
	const button = useRef<HTMLButtonElement | null>(null);
	const hover = useRef<ReturnType<typeof setTimeout>>(undefined);
	const hold = useRef<ReturnType<typeof setTimeout>>(undefined);
	const leave = useRef<ReturnType<typeof setTimeout>>(undefined);
	/** A hold opened the layouts: the click that ends it does nothing. */
	const held = useRef(false);

	useEffect(
		() => () => {
			clearTimeout(hover.current);
			clearTimeout(hold.current);
			clearTimeout(leave.current);
			if (controller.picker.get()?.id === id) controller.picker.set(null);
		},
		[controller, id],
	);

	const stay = () => clearTimeout(leave.current);
	const goSoon = () => {
		clearTimeout(leave.current);
		leave.current = setTimeout(() => {
			const now = controller.picker.get();
			if (now?.id === id && now.hover) controller.picker.set(null);
		}, PICKER_LEAVE_MS);
	};

	return (
		<>
			<button
				ref={button}
				type="button"
				className="wm-tl wm-tl-g"
				aria-label={maximized ? "Restore" : "Maximize"}
				aria-haspopup="dialog"
				aria-description="Down arrow: layouts"
				title={`Click: ${maximized ? "restore" : "maximize"}. Point at it, hold it, or press Down: layouts`}
				onClick={() => {
					clearTimeout(hover.current);
					if (held.current) {
						held.current = false;
						return;
					}
					controller.picker.set(null);
					controller.assist.set(null);
					controller.store.dispatch({ type: "toggleMaximize", id });
				}}
				onPointerEnter={(event) => {
					if (event.pointerType !== "mouse" || event.buttons !== 0) return;
					stay();
					clearTimeout(hover.current);
					hover.current = setTimeout(
						() => openPicker(controller, id, { focus: false, hover: true }),
						PICKER_HOVER_MS,
					);
				}}
				onPointerLeave={() => {
					clearTimeout(hover.current);
					clearTimeout(hold.current);
					goSoon();
				}}
				onPointerDown={(event) => {
					clearTimeout(hover.current);
					held.current = false;
					if (event.pointerType === "mouse") return;
					hold.current = setTimeout(() => {
						held.current = true;
						openPicker(controller, id);
					}, PICKER_HOLD_MS);
				}}
				onPointerUp={() => clearTimeout(hold.current)}
				onPointerCancel={() => clearTimeout(hold.current)}
				onContextMenu={(event) => {
					event.preventDefault();
					openPicker(controller, id);
				}}
				onKeyDown={(event) => {
					if (event.key !== "ArrowDown" || event.altKey) return;
					event.preventDefault();
					openPicker(controller, id);
				}}
			>
				<Icon name={maximized ? "minimize" : "maximize"} />
			</button>
			{open ? (
				<LayoutPicker
					id={id}
					anchor={button}
					focus={open.focus}
					hover={open.hover}
					onEnter={stay}
					onLeave={goSoon}
				/>
			) : null}
		</>
	);
}
