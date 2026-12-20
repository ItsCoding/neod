import { createContext, type ReactNode, useContext } from "react";

/**
 * Whose files the browser shows when it sits beside a terminal session that runs on a machine (a VM). Without it the
 * browser shows the host's files. The machine is never named by the browser: it sends the session id (and its device id,
 * which the server needs for changes) and the server finds the machine from the session.
 */
export interface FilesTarget {
	/** The terminal session whose machine this is. */
	sessionId: string;
	/** This browser's device id: only the session's controller may change files. */
	device: string;
	/** The machine's name, to show which machine the panel is on (the server's answer names it too). */
	machine: string;
	/** This device only watches the session: it may look at the machine's files but not change them (the server enforces it too). */
	readOnly?: boolean;
}

/** What the browser says when a change is not allowed to this device. */
export const WATCHING_MESSAGE =
	"This device only watches the terminal session. Take it over to change files in the machine.";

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

/** The machine the browser is on, or null for the host. */
export const useFilesTarget = () => useContext(FilesTargetContext);

/** The fields every files call carries for a machine's session (none for the host). */
export const whereOf = (target: FilesTarget | null) =>
	target ? { session: target.sessionId, device: target.device } : {};
