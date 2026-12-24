import { isServerTarget, type TerminalTarget } from "@neo/shared";

export interface FilesAccess {
	/** The Files button can be used. */
	available: boolean;
	/** What the button's tooltip says: where the files are, or why they cannot be reached. */
	text: string;
}

/**
 * Whether the Files panel can be opened for a session, and what to tell the person. A session on the host: always. A
 * session on a saved server: always (its Files window says why a server cannot be reached or is not signed in). A
 * session on a machine: when the machine is a usable terminal target (running, with an address, with terminal access
 * set up), judged from the server's target list; while that is not known the button stays off (fail closed). What the
 * machine itself lacks (Node.js) only shows once the panel is open: the server says what to install there.
 */
export function filesAccess(
	sessionTarget: string,
	targets: { data?: TerminalTarget[]; isPending: boolean; isError: boolean },
): FilesAccess {
	if (sessionTarget === "host") {
		return { available: true, text: "Files of this host" };
	}
	if (isServerTarget(sessionTarget)) {
		const name = targets.data?.find((t) => t.id === sessionTarget)?.label;
		return { available: true, text: `Files on ${name ?? "this server"}` };
	}
	if (targets.isPending) {
		return {
			available: false,
			text: `Checking whether ${sessionTarget} is reachable`,
		};
	}
	if (targets.isError || !targets.data) {
		return {
			available: false,
			text: `Could not check whether ${sessionTarget} is reachable; open the session again in a moment`,
		};
	}
	// A shell in a container (`docker exec`) has no machine behind it; the volumes of its stack are in Docker.
	if (
		targets.data.some(
			(t) => t.kind === "container" && t.id === sessionTarget,
		) ||
		/^[a-f0-9]{12}$/.test(sessionTarget)
	)
		return {
			available: false,
			text: "Files are not browsed from a shell in a container",
		};
	const target = targets.data.find(
		(t) => t.kind === "vm" && t.id === sessionTarget,
	);
	if (!target) {
		return {
			available: false,
			text: `Terminal access is not set up for ${sessionTarget} (Machines, ${sessionTarget}, Terminal access), or terminals on machines are switched off`,
		};
	}
	if (target.state === "stopped") {
		return { available: false, text: `${target.label} is not running` };
	}
	if (target.state === "unreachable" && target.away)
		return { available: false, text: `${target.away} is away` };
	if (target.state === "unreachable") {
		return { available: false, text: `${target.label} is not reachable` };
	}
	return { available: true, text: `Files in the machine ${target.label}` };
}
