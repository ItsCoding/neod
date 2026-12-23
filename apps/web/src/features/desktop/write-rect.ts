import type { Rect } from "./types";

/** A frame's place, written straight to its style while it is dragged (no re-render). */
export function writeRect(frame: HTMLElement, rect: Rect) {
	frame.style.left = `${rect.x}px`;
	frame.style.top = `${rect.y}px`;
	frame.style.width = `${rect.w}px`;
	frame.style.height = `${rect.h}px`;
}
