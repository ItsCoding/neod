import { useEffect, useRef } from "react";

/**
 * What a screen can ask of the shell it runs in, when the shell's own piece of UI is not in its tree ("Keyboard shortcuts"
 * from a settings row opens the desktop's dialog). A shell that has nothing to show for an event ignores it.
 */
export type ShellEvent = "shortcuts";

const bus = new EventTarget();

export function requestShortcuts(): void {
	bus.dispatchEvent(new Event("shortcuts"));
}

/** Calls `cb` (the latest one) whenever `name` is requested, while the component is mounted. */
export function useShellEvent(name: ShellEvent, cb: () => void): void {
	const latest = useRef(cb);
	latest.current = cb;
	useEffect(() => {
		const handler = () => latest.current();
		bus.addEventListener(name, handler);
		return () => bus.removeEventListener(name, handler);
	}, [name]);
}
