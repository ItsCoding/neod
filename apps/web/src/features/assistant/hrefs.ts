import type { PaneName } from "./ChatRail";

/**
 * The addresses of the Assistant's screens (native UI 9.9). The chat is the second segment (`/assistant/<id>`); Memory, House
 * rules and Settings are screens of their own; on a compact frame the plain `/assistant` is the chat list and a new chat is
 * `/assistant/new`, and the console is the chat's second screen (`?pane=console`).
 */

const PANES: readonly PaneName[] = ["memory", "rules", "settings"];

export const isPaneName = (value: string): value is PaneName =>
	(PANES as readonly string[]).includes(value);

/** A chat's address; no chat is a new one: the plain address on a wide frame, `/new` on a compact one. */
export function chatHref(id: string | null, wide: boolean): string {
	if (id) return `/assistant/${id}`;
	return wide ? "/assistant" : "/assistant/new";
}

export const paneHref = (name: PaneName): string => `/assistant/${name}`;

export const consoleHref = (chatId: string): string =>
	`/assistant/${chatId}?pane=console`;

/** `?pane=console` on a chat row; any other value names no screen. */
export function validateChatSearch(search: Record<string, unknown>): {
	pane: "console" | undefined;
} {
	return { pane: search.pane === "console" ? "console" : undefined };
}
