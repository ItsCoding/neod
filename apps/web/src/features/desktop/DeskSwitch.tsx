import clsx from "clsx";
import type { MouseEvent } from "react";
import { Icon } from "@/components/icons";
import { useController, useWindowTitles } from "./context";
import { goToDesk } from "./desk-actions";
import { deskNumber, windowsOn } from "./desk-model";
import { modifiers } from "./shortcut-labels";
import { useSignal, useStoreSelector } from "./store";
import type { DesktopState } from "./types";

/**
 * A mouse click (Enter and Space have no click count) does not keep the keyboard on the button: the window that looks
 * focused gets it. Someone who uses the keys stays on the switcher.
 */
const leave = (event: MouseEvent<HTMLButtonElement>) => {
	if (event.detail > 0) event.currentTarget.blur();
};

const signature = (state: DesktopState) =>
	JSON.stringify([
		state.area,
		state.desks,
		state.desk,
		state.order.map((id) => {
			const win = state.windows[id];
			return [win?.desk, win?.title, win?.state, win?.bounds];
		}),
	]);

/**
 * The desktop switcher at the end of the Dock: a small screen per desktop (click: go there; drop a window or an app's icon
 * on it: move there) and the button for all desktops. With one desktop only that button shows.
 */
export function DeskSwitch({
	roving,
}: {
	/** The Dock's roving tab stop: the number of each button in the toolbar. */
	roving: (offset: number) => {
		tabIndex: 0 | -1;
		onFocus: () => void;
	};
}) {
	const controller = useController();
	const titles = useWindowTitles();
	useStoreSelector(controller.store, signature);
	const { over } = useSignal(controller.drag);
	const state = controller.store.getState();
	const { area } = state;
	const several = state.desks.length > 1;
	const part = (value: number, size: number) => `${(value / size) * 100}%`;
	const shortcut = `All desktops (${modifiers().alt} ↑)`;

	return (
		// biome-ignore lint/a11y/useSemanticElements: a group inside the Dock's toolbar, not a form's fieldset
		<div className="dk-desks" role="group" aria-label="Desktops">
			{several
				? state.desks.map((desk, i) => {
						const windows = windowsOn(state, desk);
						const label = `Desktop ${deskNumber(state, desk)}: ${
							windows.map((win) => titles.title(win)).join(", ") || "empty"
						}`;
						return (
							<button
								key={desk}
								type="button"
								data-dock-item
								data-desk-switch
								data-desk-drop={desk}
								className={clsx("dk-desk", over === desk && "is-drop")}
								aria-label={label}
								title={label}
								aria-current={desk === state.desk}
								{...roving(i)}
								onClick={(event) => {
									leave(event);
									goToDesk(controller, desk);
								}}
							>
								{windows
									.filter((win) => win.state !== "minimized")
									.map((win) => (
										<i
											key={win.id}
											style={{
												left: part(win.bounds.x - area.x, area.w),
												top: part(win.bounds.y - area.y, area.h),
												width: part(win.bounds.w, area.w),
												height: part(win.bounds.h, area.h),
											}}
										/>
									))}
								<span>{deskNumber(state, desk)}</span>
							</button>
						);
					})
				: null}
			<button
				type="button"
				data-dock-item
				data-desk-switch
				className="dk-plus"
				aria-label="All desktops"
				title={shortcut}
				{...roving(several ? state.desks.length : 0)}
				onClick={(event) => {
					leave(event);
					controller.overview.set(!controller.overview.get());
				}}
			>
				<Icon name="grid" />
			</button>
		</div>
	);
}
