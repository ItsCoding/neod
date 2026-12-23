import type { TerminalSession } from "@neo/shared";
import { useToast } from "@/components/ui/toast";
import { useOptionalController } from "@/features/desktop/context";
import { newInstance } from "@/features/desktop/dock-model";
import { terminalHref } from "./href";
import type { TabMoves } from "./TabStrip";
import { useTerminalWindow } from "./useTerminalWindow";
import {
	dropUnknown,
	MAIN_WINDOW,
	moveTab,
	ownerOf,
	readTerminalWindows,
	terminalWindows,
	updateTerminalWindows,
	windowKeyOf,
} from "./windows";

/** A Terminal window opened by moving a tab out: the app's own size. */
const NEW_WINDOW = { size: { w: 860, h: 560 }, min: { w: 360, h: 240 } };

/**
 * The context menu's "Move to …" (spec 14, 3.3), the way to undock and dock without a pointer drag. It moves the tab in the
 * stored lists and opens or raises the window; the sockets follow by themselves (the old one detaches, the new one attaches)
 * and the session keeps running. Undefined where there are no windows (classic view, phone).
 */
export function useTabMoves(
	sessions: readonly TerminalSession[] | undefined,
): TabMoves | undefined {
	const controller = useOptionalController();
	const me = useTerminalWindow();
	const toast = useToast();
	if (!controller || !me.desktop) return undefined;

	const nameOf = (id: string) => sessions?.find((s) => s.id === id)?.name ?? id;
	/** This window's tabs of sessions that still exist. */
	const myTabs = () =>
		(readTerminalWindows()[me.name] ?? []).filter(
			(id) => !sessions || sessions.some((s) => s.id === id),
		);
	const open = (id: string, name: string, extra: typeof NEW_WINDOW | null) =>
		controller.open({
			app: "terminal",
			key: windowKeyOf(name),
			href: terminalHref(`/terminal/${id}`, {
				instance: name === MAIN_WINDOW ? undefined : name,
			}),
			title: "Terminal",
			single: true,
			...extra,
		});
	const kept = { kind: "success", sub: "The session kept running" } as const;

	return {
		targets: me.others,
		toWindow(id, target) {
			const myId = terminalWindows(controller.store.getState().windows).find(
				(w) => w.name === me.name,
			)?.id;
			const lists = updateTerminalWindows((current) => {
				// Tabs of sessions that are gone do not count against the target's room.
				const known = sessions && new Set(sessions.map((s) => s.id));
				const cleared = known
					? dropUnknown(current, target.name, known)
					: current;
				return moveTab(cleared, id, target.name);
			});
			if (ownerOf(lists, id) !== target.name) {
				toast(`Window ${target.number} is full`, {
					kind: "warn",
					sub: "Close a tab there first.",
				});
				return false;
			}
			const left = myTabs().length;
			open(id, target.name, null);
			// A window with no tab left closes; its number goes to the windows after it.
			if (left === 0 && myId)
				controller.store.dispatch({ type: "close", id: myId });
			const number = terminalWindows(controller.store.getState().windows)
				.map((w) => w.name)
				.indexOf(target.name);
			toast(`“${nameOf(id)}” is now in Window ${number + 1}`, kept);
			return true;
		},
		toNewWindow(id, tiled) {
			if (myTabs().length < 2) {
				toast("Nothing to undock", {
					kind: "info",
					sub: "This window has only this tab.",
				});
				return false;
			}
			const before = readTerminalWindows();
			const name = newInstance();
			// The lists first: the saved layout is never ahead of the tab list.
			updateTerminalWindows((lists) => moveTab(lists, id, name));
			const myId = terminalWindows(controller.store.getState().windows).find(
				(w) => w.name === me.name,
			)?.id;
			const opened = open(id, name, NEW_WINDOW);
			if (opened === null) {
				// Too many windows (the shell has said so): everything as it was.
				updateTerminalWindows(() => before);
				return false;
			}
			if (tiled) {
				const mine = myId && controller.store.getState().windows[myId];
				if (mine && !(mine.state === "tiled" && mine.tile === "left"))
					controller.store.dispatch({
						type: "tile",
						id: mine.id,
						zone: "left",
					});
				controller.store.dispatch({ type: "tile", id: opened, zone: "right" });
			}
			const number = terminalWindows(controller.store.getState().windows)
				.map((w) => w.name)
				.indexOf(name);
			toast(`“${nameOf(id)}” opened in Window ${number + 1}`, kept);
			return true;
		},
	};
}
