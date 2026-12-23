import {
	type DOMAttributes,
	type FocusEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";

/** How long the order still holds after the finger left the list. */
export const TOUCH_HOLD_MS = 3000;

const keyboardFocus = (element: Element) => {
	try {
		return element.matches(":focus-visible");
	} catch {
		return true;
	}
};

/**
 * Whether somebody works with the list: the pointer is over it, the keyboard focus is in it, or a finger touches it and
 * 3 s after. A mouse click leaves a button focused, which alone holds nothing. `listProps` go on the list's element,
 * `ref` too: when the list is gone nothing holds it any more.
 */
export function useHold(): {
	held: boolean;
	ref: (node: Element | null) => void;
	listProps: DOMAttributes<HTMLElement>;
} {
	const [pointer, setPointer] = useState(false);
	const [focus, setFocus] = useState(false);
	const [touch, setTouch] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);

	const list = useRef<Element | null>(null);
	// A focused row can be taken away by what a new list says. No blur comes for that, so look after every draw.
	useEffect(() => {
		if (focus && list.current && !list.current.contains(document.activeElement))
			setFocus(false);
	});

	const ref = useCallback((node: Element | null) => {
		list.current = node;
		if (node) return;
		clearTimeout(timer.current);
		setPointer(false);
		setFocus(false);
		setTouch(false);
	}, []);

	const over = (event: PointerEvent) => {
		if (event.pointerType !== "touch") setPointer(true);
	};
	const lifted = (fingers: number) => {
		if (fingers > 0) return;
		clearTimeout(timer.current);
		timer.current = setTimeout(() => setTouch(false), TOUCH_HOLD_MS);
	};

	return {
		held: pointer || focus || touch,
		ref,
		listProps: {
			onPointerEnter: over,
			// also for a list that appeared under a pointer that rested there
			onPointerMove: over,
			onPointerLeave: (event: PointerEvent) => {
				if (event.pointerType !== "touch") setPointer(false);
			},
			onFocus: (event: FocusEvent) => {
				if (keyboardFocus(event.target)) setFocus(true);
			},
			onBlur: (event: FocusEvent) => {
				if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
			},
			onTouchStart: () => {
				clearTimeout(timer.current);
				setTouch(true);
			},
			onTouchEnd: (event) => lifted(event.touches.length),
			onTouchCancel: (event) => lifted(event.touches.length),
		},
	};
}
