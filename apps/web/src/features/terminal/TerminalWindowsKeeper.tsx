import { useEffect } from "react";
import { useOptionalController } from "@/features/desktop/context";
import {
	pruneTerminalWindows,
	pruneWindows,
	terminalWindows,
	updateTerminalWindows,
} from "./windows";

/**
 * Keeps the stored tab lists in step with the desktop's windows (spec 14, 3.1): after the layout is restored, the list of a
 * window that did not come back goes; later, the list of a window that is closed. The sessions of a dropped list are not
 * touched. Only windows this page has seen are dropped later, so another browser tab's windows are left alone.
 */
export function TerminalWindowsKeeper(): null {
	// The phone's shell mounts the same extras and has no windows: every tab there is the main window's.
	const store = useOptionalController()?.store;
	useEffect(() => {
		if (!store) return;
		const names = () =>
			terminalWindows(store.getState().windows).map((w) => w.name);
		let open = names();
		pruneTerminalWindows(open);
		return store.subscribe(() => {
			const next = names();
			const gone = open.filter((name) => !next.includes(name));
			open = next;
			if (gone.length === 0) return;
			updateTerminalWindows((lists) =>
				pruneWindows(
					lists,
					Object.keys(lists).filter((name) => !gone.includes(name)),
				),
			);
		});
	}, [store]);
	return null;
}
