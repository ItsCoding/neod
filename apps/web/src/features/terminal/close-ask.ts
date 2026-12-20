import type { DeviceInfo, TerminalSession } from "@neo/shared";

/**
 * The close question of a running session (kill it or leave it running) is asked by the session's own tab strip and by the
 * title-bar tabs of the screens that are not a session. What both rely on lives here.
 */

/** The label of the device that controls the session, when that is not this one: such a session is not killed from here. */
export function otherController(
	session: TerminalSession | null | undefined,
	device: DeviceInfo,
): string | undefined {
	return session?.controller && session.controller.device.id !== device.id
		? session.controller.device.label
		: undefined;
}

/** What the dialog shows when the kill was refused: the server's words, or a plain sentence. */
export function killFailure(error: unknown): string {
	return error instanceof Error
		? error.message
		: "The session could not be killed";
}
