import { useEffect } from "react";
import { useOptionalController } from "@/features/desktop/context";
import { pruneTerminalWindows, terminalWindows } from "./windows";

/**
 * Keeps the number of stored tab lists within the window limit (spec 14, 3.1), with the windows of this page always kept.
 * A closed window's list is not dropped at once: the layout and the lists are shared by every browser tab of neod, and
 * another tab may still show that window. No session is touched.
 */
export function TerminalWindowsKeeper(): null {
	// The phone's shell mounts the same extras and has no windows: every tab there is the main window's.
	const store = useOptionalController()?.store;
	useEffect(() => {
		if (!store) return;
		const prune = () =>
			pruneTerminalWindows(
				terminalWindows(store.getState().windows).map((w) => w.name),
			);
		prune();
		return store.subscribe(prune);
	}, [store]);
	return null;
}
