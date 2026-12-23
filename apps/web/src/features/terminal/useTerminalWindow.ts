import { useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useOptionalController } from "@/features/desktop/context";
import type { Win, WinId } from "@/features/desktop/types";
import { useWindow } from "@/lib/window";
import {
	instanceOf,
	sessionIdOf,
	type TerminalSearch,
	terminalHref,
} from "./href";
import {
	addTab,
	dropUnknown,
	MAIN_WINDOW,
	MAX_TABS,
	ownerOf,
	readTerminalWindows,
	removeTab,
	reorderTab,
	subscribeTerminalWindows,
	type TerminalWindows,
	terminalWindows,
	updateTerminalWindows,
} from "./windows";

/** The tab lists of this browser, current in every Terminal window. */
export const useTerminalLists = (): TerminalWindows =>
	useSyncExternalStore(subscribeTerminalWindows, readTerminalWindows);

/** A Terminal window as the others name it: its place in opening order is its number ("Window 2"). */
export type OtherWindow = { name: string; number: number };

const NO_WINDOWS: Readonly<Record<WinId, Win>> = {};
const noStore = () => () => {};

/** The open Terminal windows of the desktop, numbered; empty outside it (classic view, phone, component tests). */
export function useOpenTerminalWindows(): readonly OtherWindow[] {
	const controller = useOptionalController();
	const windows = useSyncExternalStore(
		controller?.store.subscribe ?? noStore,
		() => controller?.store.getState().windows ?? NO_WINDOWS,
	);
	return useMemo(
		() =>
			terminalWindows(windows).map(({ name }, i) => ({ name, number: i + 1 })),
		[windows],
	);
}

/**
 * The Terminal window a page is in. Only for components inside a page's router: the window is named by the `instance` of
 * its address. The phone and the classic view have no windows: everything is the main one and `instance` is ignored.
 */
export function useTerminalWindow() {
	const desktop = useWindow() !== null;
	const searched = useRouterState({
		select: (s) => (s.location.search as { instance?: unknown }).instance,
	});
	const instance = desktop ? instanceOf(searched) : undefined;
	const name = instance ?? MAIN_WINDOW;
	const lists = useTerminalLists();
	const open = useOpenTerminalWindows();
	const number = open.find((w) => w.name === name)?.number;
	const others = useMemo(
		() => open.filter((w) => w.name !== name),
		[open, name],
	);
	/** The other open window that holds a session, if one does. */
	const ownerElsewhere = useCallback(
		(id: string) => {
			if (!desktop) return undefined;
			const owner = ownerOf(lists, id);
			return others.find((w) => w.name === owner);
		},
		[desktop, lists, others],
	);
	/**
	 * A Terminal address as this window writes it: with its own instance, or, for a session another window holds, with that
	 * window's, so the link brings it forward instead of taking the tab away.
	 */
	const href = useCallback(
		(path: string, search: TerminalSearch = {}) => {
			const session = sessionIdOf(path);
			const owner = session ? ownerElsewhere(session)?.name : undefined;
			return terminalHref(path, {
				...search,
				instance:
					owner === undefined
						? instance
						: owner === MAIN_WINDOW
							? undefined
							: owner,
			});
		},
		[instance, ownerElsewhere],
	);
	return { desktop, instance, name, number, others, ownerElsewhere, href };
}

const NO_TABS: readonly string[] = [];

/**
 * The tabs of this window, in order; the session on screen is added and taken from every other window. `sessions` is the
 * session list, undefined while it loads. Once it is there, tabs of sessions that no longer exist leave the stored list,
 * so they never count against the cap and never are the neighbour a window moves to.
 */
export function useOpenTabs(
	currentId: string | undefined,
	sessions?: readonly { id: string }[],
) {
	const { name } = useTerminalWindow();
	const tabs = useTerminalLists()[name] ?? NO_TABS;
	// One string, so the effect runs when a session appears or goes and not on every new copy of the list.
	const listed = sessions?.map((s) => s.id).join();
	useEffect(() => {
		updateTerminalWindows((lists) => {
			// The open session stays whatever the list says: a new one may not be in it yet.
			const next =
				listed === undefined
					? lists
					: dropUnknown(
							lists,
							name,
							new Set([...listed.split(","), currentId ?? ""]),
						);
			if (!currentId) return next;
			const mine = next[name] ?? [];
			// A full window takes a tab only once the list says which of its tabs are gone.
			if (
				listed === undefined &&
				mine.length >= MAX_TABS &&
				!mine.includes(currentId)
			)
				return lists;
			return addTab(next, name, currentId);
		});
	}, [currentId, name, listed]);
	const close = useCallback(
		(id: string) =>
			void updateTerminalWindows((lists) => removeTab(lists, name, id)),
		[name],
	);
	const reorder = useCallback(
		(id: string, beforeId: string | null) =>
			void updateTerminalWindows((lists) =>
				reorderTab(lists, name, id, beforeId),
			),
		[name],
	);
	return { tabs, close, reorder };
}
