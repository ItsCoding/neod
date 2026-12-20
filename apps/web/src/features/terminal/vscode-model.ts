import type { TerminalRole, VsCodeSessionStatus } from "@neo/shared";

// What the "Open in VS Code" menu offers and why an entry is disabled, as plain functions of what the page knows.

export const FEATURE_OFF_REASON =
	"VS Code is not switched on. Add vscode to NEO_FEATURES in /etc/neo/neo.env and restart neod.";
export const WATCHING_REASON =
	"This device only watches the session. Take it over first.";
export const NOT_CONNECTED_REASON =
	"The session is not connected to this device yet.";

export interface VsCodeMenuInput {
	featureOn: boolean;
	/** The socket is up and has said hello. */
	live: boolean;
	role: TerminalRole | null;
	status: VsCodeSessionStatus | undefined;
	statusFailed: boolean;
}

export interface Entry {
	disabled: boolean;
	/** Why it is disabled; shown under the item and as the button's tooltip. */
	reason: string | null;
}

export interface VsCodeMenuState {
	/** The button itself: disabled only when nothing can be offered at all. */
	button: Entry;
	inNeo: Entry & { running: boolean; busy: boolean };
	computer: Entry;
	/** "Stop VS Code server" is shown while a server runs or is on its way. */
	stop: { visible: boolean; disabled: boolean };
}

const ok: Entry = { disabled: false, reason: null };
const no = (reason: string): Entry => ({ disabled: true, reason });

export function vscodeMenuState(input: VsCodeMenuInput): VsCodeMenuState {
	const { status } = input;
	const state = status?.instance.state;
	const busy = state === "installing" || state === "starting";
	const running = state === "running";
	const off = (reason: string): VsCodeMenuState => ({
		button: no(reason),
		inNeo: { ...no(reason), running: false, busy: false },
		computer: no(reason),
		stop: { visible: false, disabled: true },
	});
	if (!input.featureOn) return off(FEATURE_OFF_REASON);
	if (input.statusFailed && !status)
		return off("neod could not look up VS Code for this session.");
	// Both entries change something about the session's machine or read its directory: the session's controller only.
	if (input.role === "mirror") return off(WATCHING_REASON);
	if (!input.live || input.role !== "controller")
		return off(NOT_CONNECTED_REASON);
	if (!status) {
		const wait = no("Looking up the machine…");
		return {
			button: ok,
			inNeo: { ...wait, running: false, busy: false },
			computer: wait,
			stop: { visible: false, disabled: true },
		};
	}
	const inNeo: Entry = status.inNeo.ok
		? ok
		: no(status.inNeo.reason ?? "VS Code in neod is not available.");
	// The link needs an address to ssh to; the host's is the name the browser uses, a machine's is its own.
	const computer: Entry =
		status.ssh.host === null && status.target !== "host"
			? no(`${status.machineLabel} has no address yet.`)
			: ok;
	return {
		button: ok,
		inNeo: { ...inNeo, running, busy },
		computer,
		stop: {
			visible: running || busy || state === "failed",
			disabled: state === "stopping",
		},
	};
}

/** A name that points at the computer the browser runs on, which the owner's other computer cannot use. */
export function isLoopbackName(name: string): boolean {
	const bare = name
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	return (
		bare === "" ||
		bare === "localhost" ||
		bare.endsWith(".localhost") ||
		bare === "::1" ||
		/^127\./.test(bare)
	);
}

/**
 * The address the owner's computer ssh-es to: a machine's own, or for this host the name the browser reached neo by (it is
 * the host, whichever name the owner uses), unless that is a loopback name (neo opened through `ssh -L`): then empty.
 */
export function defaultSshHost(
	status: Pick<VsCodeSessionStatus, "ssh">,
	pageHostname: string,
): string {
	if (status.ssh.host !== null) return status.ssh.host;
	return isLoopbackName(pageHostname) ? "" : pageHostname;
}

/** The sentence under the link: what has to be true on the owner's computer. */
export function computerHint(host: string, port: number): string {
	return `Needs VS Code with the Remote - SSH extension on this computer, and this computer must reach ${host === "" ? "the machine" : host} over ssh${port === 22 ? "" : ` (port ${port})`} with its own key; neod's key is not used.`;
}

/** The text of the progress toast for an instance. */
export function progressText(
	instance: VsCodeSessionStatus["instance"],
): string {
	return instance.message ?? "Starting VS Code server…";
}
