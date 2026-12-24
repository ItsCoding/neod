// What a database block needs from the Notes app around the page it is in.
import { createContext } from "react";
import type { SocketLike } from "../editor/collab";

export type NotesBlockHost = {
	/** Opens a database as a page. */
	open(id: string): void;
	/** Notes may only be looked at from here. */
	readOnly: boolean;
	/** Replaces the browser WebSocket of an entry's page (tests). */
	createSocket?: (url: string) => SocketLike;
	/** Replaces the clock (tests). */
	now?: () => number;
};

export const NotesBlockContext = createContext<NotesBlockHost>({
	open: () => {},
	readOnly: false,
});
