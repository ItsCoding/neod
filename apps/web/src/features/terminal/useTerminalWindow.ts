import { useRouterState } from "@tanstack/react-router";
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { useOptionalController } from "@/features/desktop/context";
import type { Win, WinId } from "@/features/desktop/types";
import { trpcClient } from "@/lib/trpc";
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
	/** The number of the open window, this one included, that has the session as a tab. */
	const windowOf = useCallback(
		(id: string) => {
			if (!desktop) return undefined;
			const owner = ownerOf(lists, id);
			return open.find((w) => w.name === owner)?.number;
		},
		[desktop, lists, open],
	);
	return {
		desktop,
		instance,
		name,
		number,
		others,
		ownerElsewhere,
		windowOf,
		href,
	};
}

const NO_TABS: readonly string[] = [];

/**
 * The tabs of this window, in order; the session on screen is added and taken from every other window. `sessions` is the
 * session list, undefined while it loads. A tab of a session that no longer exists leaves the stored list, so it never
 * counts against the cap. The list in hand may be behind (another browser tab started a session since), so what it does
 * not hold is dropped only once the server, asked again, does not hold it either.
 */
export function useOpenTabs(
	currentId: string | undefined,
	sessions?: readonly { id: string; state?: "running" | "ended" }[],
) {
	const { name } = useTerminalWindow();
	const tabs = useTerminalLists()[name] ?? NO_TABS;
	// Strings, so the effects run when something changes and not on every new copy of the list.
	const unknown = sessions
		? tabs
				.filter((id) => id !== currentId && !sessions.some((s) => s.id === id))
				.join()
		: undefined;
	const ended = (sessions ?? [])
		.filter((s) => s.state === "ended")
		.map((s) => s.id)
		.join();
	const [checked, setChecked] = useState("");
	useEffect(() => {
		if (!unknown) return;
		const asked = unknown.split(",");
		trpcClient.terminal.sessions.list.query().then(
			(now) => {
				const gone = new Set(
					asked.filter((id) => !now.some((s) => s.id === id)),
				);
				updateTerminalWindows((lists) =>
					dropUnknown(
						lists,
						name,
						new Set((lists[name] ?? []).filter((id) => !gone.has(id))),
					),
				);
				setChecked(unknown);
			},
			// No answer: nothing is known to be gone.
			() => {},
		);
	}, [unknown, name]);
	// A full window takes a tab only once it is known which of its tabs are gone.
	const waiting =
		unknown === undefined || (unknown !== "" && unknown !== checked);
	useEffect(() => {
		if (!currentId) return;
		updateTerminalWindows((lists) => {
			const mine = lists[name] ?? [];
			// The open session stays whatever the list says: a new one may not be in it yet.
			if (waiting && mine.length >= MAX_TABS && !mine.includes(currentId))
				return lists;
			return addTab(lists, name, currentId, new Set(ended.split(",")));
		});
	}, [currentId, name, waiting, ended]);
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
