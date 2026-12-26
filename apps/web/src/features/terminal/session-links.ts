import type { TerminalSession } from "@neo/shared";

/** Every device attached to a session: the controller, then the mirrors. */
export function attachmentsOf(session: TerminalSession) {
	return session.controller
		? [session.controller, ...session.mirrors]
		: session.mirrors;
}

export function attachedTo(session: TerminalSession): boolean {
	return attachmentsOf(session).length > 0;
}

/** `/terminal/new` with the machine and directory of a session, to start a fresh one in its place. */
export const startHereHref = (session: TerminalSession): string => {
	const query = new URLSearchParams({ target: session.target });
	if (session.cwd.startsWith("/")) query.set("cwd", session.cwd);
	return `/terminal/new?${query.toString()}`;
};
