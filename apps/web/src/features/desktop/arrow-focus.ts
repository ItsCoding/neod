/**
 * Arrow keys move the focus to the nearest item in that direction (the layout picker, the overview of all desktops). What
 * lies more to the side than ahead comes last. Returns false for any other key.
 */
export function arrowFocus(
	event: {
		key: string;
		altKey: boolean;
		ctrlKey: boolean;
		metaKey: boolean;
		preventDefault(): void;
	},
	root: ParentNode,
	selector: string,
): boolean {
	const step = {
		ArrowLeft: [-1, 0],
		ArrowRight: [1, 0],
		ArrowUp: [0, -1],
		ArrowDown: [0, 1],
	}[event.key];
	if (!step || event.altKey || event.ctrlKey || event.metaKey) return false;
	event.preventDefault();
	const [dx, dy] = step as [number, number];
	const items = [...root.querySelectorAll<HTMLButtonElement>(selector)].filter(
		(item) => !item.disabled,
	);
	const middle = (item: Element) => {
		const box = item.getBoundingClientRect();
		return [box.left + box.width / 2, box.top + box.height / 2] as const;
	};
	const from = items.find((item) => item === document.activeElement);
	if (!from) {
		items[0]?.focus();
		return true;
	}
	const [x0, y0] = middle(from);
	let best: HTMLElement | undefined;
	let score = Number.POSITIVE_INFINITY;
	for (const item of items) {
		if (item === from) continue;
		const [x, y] = middle(item);
		const along = (x - x0) * dx + (y - y0) * dy;
		if (along < 2) continue;
		const across = Math.abs((x - x0) * dy + (y - y0) * dx);
		const value = along + 2 * across + (across > along ? 1e5 : 0);
		if (value < score) {
			score = value;
			best = item;
		}
	}
	best?.focus();
	return true;
}

/** A window frame hears this and takes the keyboard, as it does when it becomes the focused one. */
export const FOCUS_EVENT = "wm:focus";

export function focusWindow(id: string) {
	document
		.querySelector(`[data-wm-id="${id}"]`)
		?.dispatchEvent(new Event(FOCUS_EVENT));
}
