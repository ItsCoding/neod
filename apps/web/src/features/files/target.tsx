import { createContext, type ReactNode, useContext } from "react";

/**
 * Whose files the browser shows when they are not the host's: a machine's (a VM) or a saved ssh server's. A machine is named
 * by its UUID, which `files.machine` answered for the name in the window's address, and by nothing else: no session, no
 * address, no account. A server is named by its id, or by the session when the files were opened from one of its terminals.
 *
 * The two differ there on purpose. Files opened from a server's session go through it while a device controls it, so the
 * server enforces the controller. A machine's files opened from a session do not: only the page switches changes off
 * while another device controls the session (`readOnly`).
 */
export type FilesTarget =
	| {
			kind: "machine";
			/** The machine's UUID: what every call carries. */
			machineId: string;
			/** The machine's name, to show which machine the panel is on. */
			machine: string;
			/** The account the files are read and written as: what one account was answered is not shown to another. */
			account: string;
			/** Opened from a terminal session that another device controls: the files are looked at, not changed. */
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

/** What names a place in a files call. Never two of session, server and machine: the server refuses that. */
export interface FilesWhereFields {
	session?: string;
	device?: string;
	server?: string;
	machine?: string;
}

/** The fields every files call carries for a target (none for the host). */
export const whereOf = (target: FilesTarget | null): FilesWhereFields => {
	if (!target) return {};
	if (target.kind === "machine") return { machine: target.machineId };
	return target.sessionId !== undefined
		? { session: target.sessionId, device: target.device }
		: { server: target.serverId };
};

/**
 * What tells one place from every other in a cache key: nothing for the host, so a machine and a server of the same name never
 * share a listing or a file's text.
 */
export const scopeOf = (target: FilesTarget | null): string[] => {
	if (!target) return [];
	return target.kind === "machine"
		? ["machine", target.machineId]
		: ["server", target.serverId];
};

/** The same, in a drag of rows: a machine's UUID is a machine's whatever it is called, and however it was opened. */
export const dragTargetOf = (target: FilesTarget | null): string => {
	if (!target) return "host";
	return target.kind === "machine"
		? `machine:${target.machineId}`
		: `server:${target.serverId}`;
};
