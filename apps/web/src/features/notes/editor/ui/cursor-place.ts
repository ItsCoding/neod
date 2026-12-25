import type * as React from "react";

/** Where a small box belongs that opens at the cursor: just under it, and inside the window. */
export function cursorPlace() {
	const selection = window.getSelection();
	const box = selection?.rangeCount
		? selection.getRangeAt(0).getBoundingClientRect?.()
		: undefined;
	if (!box) return {};
	return {
		"--x": `${Math.max(8, Math.min(box.left, window.innerWidth - 300))}px`,
		"--y": `${Math.min(box.bottom + 6, window.innerHeight - 180)}px`,
	} as React.CSSProperties;
}
