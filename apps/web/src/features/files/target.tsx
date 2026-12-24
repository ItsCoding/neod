import { createContext, type ReactNode, useContext } from "react";

/**
 * Whose files the browser shows when they are not the host's: a machine's (a VM), reached through a terminal session that
 * runs there, or a saved ssh server's. The browser never names a machine: it sends the session id (and its device id,
 * which the server needs for changes) and the server finds the machine from the session. A server is named by its id, or by
 * the session when the files were opened from one of its terminals.
 */
export type FilesTarget =
	| {
			kind: "machine";
			/** The terminal session whose machine this is. */
			sessionId: string;
			/** This browser's device id: only the session's controller may change files. */
			device: string;
			/** The machine's name, to show which machine the panel is on (the server's answer names it too). */
			machine: string;
			/** This device only watches the session: it may look at the files but not change them (the server enforces it too). */
			readOnly?: boolean;
	  }
	| {
			kind: "server";
			serverId: string;
			/** The server's name, for the screens only. */
			name: string;
			/** The account, address and jump host: what was read from one computer is never shown as another's. */
			account: string;
			/** The terminal session on the server the files were opened from, while it runs, and then this browser's device id. */
			sessionId?: string;
			device?: string;
			readOnly?: boolean;
	  };

/** What the browser says when a change is not allowed to this device. */
export const WATCHING_MESSAGE =
	"This device only watches the terminal session. Take it over to change files in the machine.";

export const watchingMessage = (target: FilesTarget | null) =>
	target?.kind === "server"
		? "This device only watches the terminal session. Take it over to change files on the server."
		: WATCHING_MESSAGE;

const FilesTargetContext = createContext<FilesTarget | null>(null);

export function FilesTargetProvider({
	target,
	children,
}: {
	target: FilesTarget | null;
	children: ReactNode;
}) {
	return (
		<FilesTargetContext.Provider value={target}>
			{children}
		</FilesTargetContext.Provider>
	);
}

/** The machine or server the browser is on, or null for the host. */
export const useFilesTarget = () => useContext(FilesTargetContext);

/** What the owner calls the place; undefined for the host. */
export const nameOf = (target: FilesTarget | null) =>
	target?.kind === "machine" ? target.machine : target?.name;

/** The fields every files call carries for a target (none for the host). */
export const whereOf = (
	target: FilesTarget | null,
): { session?: string; device?: string; server?: string } => {
	if (!target) return {};
	if (target.sessionId !== undefined)
		return { session: target.sessionId, device: target.device };
	return target.kind === "server" ? { server: target.serverId } : {};
};

/**
 * What tells one place from every other in a cache key: nothing for the host, so a machine and a server of the same name never
 * share a listing or a file's text.
 */
export const scopeOf = (target: FilesTarget | null): string[] => {
	if (!target) return [];
	return target.kind === "machine"
		? ["machine", target.machine]
		: ["server", target.serverId];
};

/** The same, in a drag of rows: a machine's name holds no ":", so a server's mark is never taken for a machine. */
export const dragTargetOf = (target: FilesTarget | null): string => {
	if (!target) return "host";
	return target.kind === "machine"
		? target.machine
		: `server:${target.serverId}`;
};
