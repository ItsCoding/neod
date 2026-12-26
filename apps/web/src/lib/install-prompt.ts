import { useSyncExternalStore } from "react";

/** Chrome's and Edge's offer to install the app: kept until the owner asks for it. */
type InstallPromptEvent = Event & { prompt: () => Promise<unknown> };

let offer: InstallPromptEvent | null = null;
const listeners = new Set<() => void>();

function set(next: InstallPromptEvent | null) {
	offer = next;
	for (const listener of listeners) listener();
}

/**
 * Keeps the browser's offer to install neod. It comes once, soon after the page loads and long before Settings > This
 * device is opened, so `main.tsx` listens from the start. The browser's own bar is held back: the card has the button.
 */
export function captureInstallPrompt(target: EventTarget = window) {
	target.addEventListener("beforeinstallprompt", (event) => {
		event.preventDefault();
		set(event as InstallPromptEvent);
	});
	target.addEventListener("appinstalled", () => set(null));
}

/** For tests: there is no offer. */
export function forgetInstallPrompt() {
	set(null);
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** The browser's offer as a button's action, or null while it has made none. An offer is good for one question. */
export function useInstallPrompt(): (() => Promise<void>) | null {
	const current = useSyncExternalStore(subscribe, () => offer);
	if (!current) return null;
	return async () => {
		set(null);
		await current.prompt();
	};
}
