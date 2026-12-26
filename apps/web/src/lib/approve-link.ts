import { useSyncExternalStore } from "react";

/**
 * A wish to see the popup of a waiting browser: the link of "needs attention", a tapped push message, the address it opened.
 * Such a link is no page, so whoever follows links hands it here; the approvals host reads it.
 */
export type Asked = { id: string; nonce: number } | null;

const LINK = /^\/\?approve=([A-Za-z0-9-]{1,64})$/;
/** What the service worker posts to an open page instead of loading the link (`public/sw.js`). */
const MESSAGE = "neod:approve";

let asked: Asked = null;
let count = 0;
const listeners = new Set<() => void>();
const emit = () => {
	for (const listener of listeners) listener();
};

export const approveIdOf = (href: string): string | null =>
	LINK.exec(href)?.[1] ?? null;

export function askApproval(id: string): void {
	count += 1;
	asked = { id, nonce: count };
	emit();
}

export function clearAsked(): void {
	if (!asked) return;
	asked = null;
	emit();
}

/** True when `href` was such a link: it has been taken care of, and nothing navigates. */
export function followApproval(href: string): boolean {
	const id = approveIdOf(href);
	if (id === null) return false;
	askApproval(id);
	return true;
}

export const useAskedApproval = (): Asked =>
	useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		() => asked,
		() => null,
	);

/** Once, at start: the address the page was opened on, and what the service worker says to a page already open. */
export function watchForApprovalLinks(
	win: Window = window,
	container: ServiceWorkerContainer | undefined = typeof navigator ===
	"undefined"
		? undefined
		: navigator.serviceWorker,
): void {
	const { pathname, search } = win.location;
	if (followApproval(`${pathname}${search}`))
		win.history.replaceState(win.history.state, "", pathname);
	container?.addEventListener("message", (event) => {
		const data = event.data as { type?: unknown; id?: unknown } | null;
		if (data?.type === MESSAGE && typeof data.id === "string")
			askApproval(data.id);
	});
	// `addEventListener` alone holds the messages back until the page has loaded.
	container?.startMessages?.();
}
