import { useEffect, useState, useSyncExternalStore } from "react";

const subscribe = (onChange: () => void) => {
	document.addEventListener("visibilitychange", onChange);
	return () => document.removeEventListener("visibilitychange", onChange);
};

/** Whether this page is in front. A hidden tab holds no live subscription, so the server drops back to its slow cadence. */
export function useVisible(): boolean {
	return useSyncExternalStore(
		subscribe,
		() => document.visibilityState !== "hidden",
		() => true,
	);
}

/**
 * True once the page has been hidden for `delayMs`; false the moment it is visible again. For what is costly to keep
 * running in a background tab but should survive a quick look at another tab.
 */
export function useHiddenFor(delayMs: number): boolean {
	const visible = useVisible();
	const [long, setLong] = useState(false);
	useEffect(() => {
		if (visible) {
			setLong(false);
			return;
		}
		const timer = setTimeout(() => setLong(true), delayMs);
		return () => clearTimeout(timer);
	}, [visible, delayMs]);
	return !visible && long;
}
