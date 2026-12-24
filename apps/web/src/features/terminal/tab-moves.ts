import type { TerminalSession } from "@neo/shared";
import { useToast } from "@/components/ui/toast";
import { useOptionalController } from "@/features/desktop/context";
import { newInstance } from "@/features/desktop/dock-model";
import { pickUpRect } from "@/features/desktop/geometry";
import { samePlace, ZONES } from "@/features/desktop/layouts";
import type { Rect, TileZone, WinId } from "@/features/desktop/types";
import { terminalHref } from "./href";
import { useSessionTitles } from "./session-info";
import type { TabMoves } from "./TabStrip";
import { NEW_WINDOW, newWindowAt, readDragScene } from "./tab-drag";
import { type OtherWindow, useTerminalWindow } from "./useTerminalWindow";
import {
	MAIN_WINDOW,
	moveTab,
	ownerOf,
	readTerminalWindows,
	terminalWindows,
	updateTerminalWindows,
	windowKeyOf,
} from "./windows";

/**
 * Undock and dock (spec 14, 3.3), from the context menu's "Move to …" rows and from a pointer drag. It moves the tab in the
 * stored lists and opens or raises the window; the sockets follow by themselves (the old one detaches, the new one attaches)
 * and the session keeps running. Undefined where there are no windows (classic view, phone).
 */
export function useTabMoves(
	sessions: readonly TerminalSession[] | undefined,
): (TabMoves & { openNew(id: string): void }) | undefined {
	const controller = useOptionalController();
	const me = useTerminalWindow();
	const toast = useToast();
	const titleOf = useSessionTitles(sessions);
	if (!controller || !me.desktop) return undefined;

	const nameOf = (id: string) => {
		const session = sessions?.find((s) => s.id === id);
		return session ? titleOf(session).full : id;
	};
	/** This window's tabs of sessions that still exist. */
	const myTabs = () =>
		(readTerminalWindows()[me.name] ?? []).filter(
			(id) => !sessions || sessions.some((s) => s.id === id),
		);
	const open = (
		id: string,
		name: string,
		extra: (typeof NEW_WINDOW & { bounds?: Rect }) | null,
	) =>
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

	const myWindow = () =>
		terminalWindows(controller.store.getState().windows).find(
			(w) => w.name === me.name,
		)?.id;
	const numberOf = (name: string) =>
		terminalWindows(controller.store.getState().windows)
			.map((w) => w.name)
			.indexOf(name) + 1;

	/** Into another window, before `beforeId` or at its end. False: that window is full. */
	const dock = (id: string, target: OtherWindow, beforeId: string | null) => {
		const myId = myWindow();
		const lists = updateTerminalWindows((current) =>
			moveTab(current, id, target.name, beforeId),
		);
		if (ownerOf(lists, id) !== target.name) {
			toast(`Window ${target.number} is full`, {
				kind: "warn",
				sub: "Close a tab there first.",
			});
			return false;
		}
		const left = myTabs().length;
		open(id, target.name, null);
		// A window with no tab left closes, without a question: its session went along. Its number goes to the next ones.
		if (left === 0 && myId) controller.forceClose(myId);
		toast(`“${nameOf(id)}” is now in Window ${numberOf(target.name)}`, kept);
		return true;
	};

	/** Into a window of its own, at `bounds` or cascaded. Null: the desktop takes no more windows. */
	const newWindow = (id: string, bounds?: Rect) => {
		const before = readTerminalWindows();
		const name = newInstance();
		// The lists first: the saved layout is never ahead of the tab list.
		updateTerminalWindows((lists) => moveTab(lists, id, name));
		const opened = open(id, name, { ...NEW_WINDOW, ...(bounds && { bounds }) });
		if (opened === null) {
			// Too many windows (the shell has said so): everything as it was.
			updateTerminalWindows(() => before);
			return null;
		}
		toast(`“${nameOf(id)}” opened in Window ${numberOf(name)}`, kept);
		return opened;
	};
	const tile = (id: WinId, zone: TileZone) =>
		controller.store.dispatch({ type: "tile", id, zone });

	return {
		targets: me.others,
		toWindow: (id, target) => dock(id, target, null),
		// "Open in a new window" of a menu: whether or not this window keeps a tab
		openNew: (id) => void newWindow(id),
		toNewWindow(id, tiled) {
			if (myTabs().length < 2) {
				toast("Nothing to undock", {
					kind: "info",
					sub: "This window has only this tab.",
				});
				return false;
			}
			const myId = myWindow();
			const opened = newWindow(id);
			if (opened === null) return false;
			if (tiled) {
				const mine = myId && controller.store.getState().windows[myId];
				if (
					mine &&
					!(mine.state === "tiled" && samePlace(mine.tile, ZONES.left))
				)
					tile(mine.id, "left");
				tile(opened, "right");
			}
			return true;
		},
		begin(strip) {
			const scene = readDragScene(strip, controller.store.getState(), me.name);
			// Frames in other windows leave the pointer alone while a tab is on its way.
			if (scene) controller.drag.set({ dragging: true, snap: null });
			return scene;
		},
		end: () => controller.drag.set({ dragging: false, snap: null }),
		drop(id, { scene, drop, beforeId, from, to }) {
			if (drop.kind === "dock") {
				const target = me.others.find((w) => w.name === drop.target);
				if (target) dock(id, target, beforeId);
				return;
			}
			const origin = scene.layer.getBoundingClientRect();
			const at = { x: to.x - origin.x, y: to.y - origin.y };
			if (drop.kind === "move") {
				const myId = myWindow();
				const win = myId && controller.store.getState().windows[myId];
				if (!win) return;
				controller.store.dispatch({
					type: "moveTo",
					id: win.id,
					bounds:
						win.state === "normal"
							? {
									...win.bounds,
									x: win.bounds.x + to.x - from.x,
									y: win.bounds.y + to.y - from.y,
								}
							: pickUpRect(win.bounds, win.restore, at, scene.bounds, win.min),
				});
				return;
			}
			const opened = newWindow(id, newWindowAt(at, scene.bounds).bounds);
			if (opened !== null && drop.kind === "tile") tile(opened, drop.zone);
		},
	};
}
