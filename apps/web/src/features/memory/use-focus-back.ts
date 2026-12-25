import { useEffect, useRef } from "react";

/**
 * Puts the focus back where it was when a window opened by state closes. Radix does that only for a trigger of its own, so
 * without this it falls to the page. Call it where the state is, with whether the window is open.
 */
export function useFocusBack(open: boolean) {
	const from = useRef<Element | null>(null);
	// while rendering: before the window has taken the focus
	if (open && !from.current) from.current = document.activeElement;
	useEffect(() => {
		if (open) return;
		const back = from.current;
		from.current = null;
		if (back instanceof HTMLElement)
			setTimeout(() => {
				if (back.isConnected) back.focus();
			});
	}, [open]);
}
