import { runTerminalCommand } from "@/features/terminal/commands";
import { windowNameOf } from "@/features/terminal/windows";
import { stepDesk } from "./desk-actions";
import { buildDockModel, dockClickAction, openApp } from "./dock-model";
import { toggleFrameFullscreen } from "./fullscreen";
import type { ShortcutAction } from "./keyboard";
import type { AppDef } from "./registry";
import { halveWindow, openPicker } from "./snap-actions";
import type { DesktopController } from "./store";
import type { DesktopState, Win } from "./types";

export function focusedWindow(state: DesktopState): Win | undefined {
	return state.focused ? state.windows[state.focused] : undefined;
}

/** Runs a keyboard shortcut against the desktop. The shell supplies what only it can do (launcher, dialogs). */
export function runShortcut(
	controller: DesktopController,
	action: ShortcutAction,
	ctx: {
		apps: readonly AppDef[];
		openLauncher(): void;
		openShortcuts(): void;
		/** App Drawer (M9); the launcher stands in until it exists. */
		openDrawer?(): void;
		/** Overrides the default: browser full screen of the focused window. */
		fullscreen?(): void;
	},
) {
	const { store } = controller;
	const state = store.getState();
	const current = focusedWindow(state);
	switch (action.type) {
		case "launcher":
			return ctx.openLauncher();
		case "shortcuts":
			return ctx.openShortcuts();
		case "drawer":
			return (ctx.openDrawer ?? ctx.openLauncher)();
		case "fullscreen":
			// Browser full screen of the focused window (the console's second way to fill the screen, spec 9.7).
			if (ctx.fullscreen) return ctx.fullscreen();
			if (current) toggleFrameFullscreen(current.id);
			return;
		case "close":
			if (current) void controller.requestClose(current.id);
			return;
		case "minimize":
			if (current) store.dispatch({ type: "minimize", id: current.id });
			return;
		case "zoom":
			if (current) store.dispatch({ type: "toggleMaximize", id: current.id });
			return;
		case "tile":
			if (current)
				halveWindow(controller, current.id, action.zone, { keyboard: true });
			return;
		case "layouts":
			if (current) openPicker(controller, current.id);
			return;
		case "terminal":
			if (current?.app === "terminal")
				runTerminalCommand(windowNameOf(current.key), action.command);
			return;
		case "desk":
			return stepDesk(controller, action.dir);
		case "overview":
			return controller.overview.set(action.open);
		case "cycle":
			store.dispatch({ type: "cycle", dir: action.dir });
			return;
		case "go": {
			// An app this host does not have (the Backups app without its feature) is nothing.
			const app = ctx.apps.find((candidate) => candidate.id === action.app);
			if (!app || app.hidden) return;
			// A window of the app that is open comes forward as it is (its screen stays); otherwise the app opens at its start page.
			// One on the shown desktop comes first; one elsewhere is gone to.
			const here = (win: Win) => (win.desk === state.desk ? 1 : 0);
			const own = Object.values(state.windows)
				.filter((win) => win.app === app.id)
				.sort(
					(a, b) =>
						here(b) - here(a) ||
						state.order.indexOf(b.id) - state.order.indexOf(a.id),
				);
			const top = own.find((win) => win.state !== "minimized") ?? own[0];
			if (top) store.dispatch({ type: "focus", id: top.id });
			else openApp(controller, app);
			return;
		}
		case "dock": {
			const entry = buildDockModel(state, ctx.apps, controller.pins.get()).apps[
				action.index
			];
			if (!entry) return;
			const click = dockClickAction(state, entry);
			// The keyboard never minimizes: pressing the number of the focused app keeps it focused.
			if (click.type === "open") openApp(controller, entry.app);
			else store.dispatch({ type: "focus", id: click.id });
		}
	}
}
