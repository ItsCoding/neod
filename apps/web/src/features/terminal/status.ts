import type { DeviceInfo, TerminalSession } from "@neo/shared";

/**
 * The one vocabulary for how a session stands (tab dot, sessions overview, sidebar, status bar):
 * Running (a device is attached), Not attached (it runs and nobody is attached), Detached (this device let go of it),
 * Ended (the tmux session is over). "Waiting for you" is not among them: it is said only where Claude Code asks something.
 */
export type SessionStatus = "running" | "waiting" | "detached" | "ended";

export const STATUS_LABEL: Record<SessionStatus, string> = {
	running: "Running",
	waiting: "Not attached",
	detached: "Detached",
	ended: "Ended",
};

/** How this device stands to a session that runs: controlling it, someone else does, mirroring it, or nobody does. */
export type Attachment = "here" | "else" | "mirror" | "none";

export function attachmentOf(
	session: TerminalSession,
	device: DeviceInfo,
): Attachment {
	if (session.controller?.device.id === device.id) return "here";
	if (session.mirrors.some((m) => m.device.id === device.id)) return "mirror";
	return session.controller ? "else" : "none";
}

/**
 * The status of a session in the lists and tabs. `detachedHere` is set for the session this device has just let go of
 * (its own socket says so); the lists do not know that and leave it out.
 */
export function sessionStatus(
	session: TerminalSession,
	device: DeviceInfo,
	detachedHere = false,
): SessionStatus {
	if (session.state === "ended") return "ended";
	if (detachedHere) return "detached";
	return attachmentOf(session, device) === "none" ? "waiting" : "running";
}

/** The words of the status dot: the status, and for a running session who is attached. */
export function statusDescription(
	session: TerminalSession,
	device: DeviceInfo,
): string {
	const status = sessionStatus(session, device);
	if (status !== "running") return STATUS_LABEL[status];
	switch (attachmentOf(session, device)) {
		case "here":
			return `${STATUS_LABEL.running}: controlling here`;
		case "mirror":
			return `${STATUS_LABEL.running}: mirroring`;
		default:
			return `${STATUS_LABEL.running}: attached on another device`;
	}
}
