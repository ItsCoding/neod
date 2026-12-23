import {
	HOST_KEY_CHANGED_WORDS,
	type PasswordRefusal,
	passwordRefusalText,
	type SshServerView,
	serverFailureKind,
	unreachableReason,
} from "@neo/shared";
import type { StatusKind } from "@/components/ui/status-dot";
import { ago } from "@/lib/ago";
import { formatShortDateTime, formatTime } from "@/lib/format";

/** What a saved server's row offers; the first one is the main button. */
export type ServerButton =
	| "open"
	| "files"
	| "set-up-key"
	| "review-host-key"
	| "choose-key"
	| "enter-password"
	| "retry-password";

export interface ServerState {
	condition:
		| "reached"
		| "unused"
		| "unreachable"
		| "failed"
		| "host-key-changed"
		| "host-key-untrusted"
		| "key-missing"
		| "key-refused"
		| "key-gone"
		| "not-signed-in"
		| "refused";
	dot: StatusKind;
	/** The state line of the Servers page. */
	line: string;
	/** The sentence for the details and the tab's overlay; null when the line says it all. */
	text: string | null;
	/** neod starts nothing there until the owner acts: no "Try again", and a tab does not reconnect by itself. */
	blocked: boolean;
	/** The server whose details settle it: the jump host when the trouble is its own. */
	subject: string;
	row: ServerButton[];
}

const REFUSED_LINES: Record<PasswordRefusal, string> = {
	password: "Saved password refused: not signed in",
	otp: "Asks for a one-time code: not signed in",
	change: "Password expired: not signed in",
	other: "Asks a question at login: not signed in",
	"not-offered": "Takes no passwords: not signed in",
	closed: "Login not confirmed: not signed in",
	silent: "No answer at login: not signed in",
};

/** How the last tries went: what a target that is slow or keeps silent right now says more about. */
const BY_ANSWER: ReadonlySet<ServerState["condition"]> = new Set([
	"reached",
	"unused",
	"unreachable",
	"failed",
]);

/**
 * Whether the state is what neod knows of the server's sign-in or setup. It is then said instead of how the server answers
 * ("Slow to respond", "Not responding").
 */
export const ownState = ({ condition }: Pick<ServerState, "condition">) =>
	!BY_ANSWER.has(condition);

/**
 * neod looked for tmux on the server and did not find it: a session that was in it is opened by nothing until a test of the
 * server finds tmux again.
 */
export const lostTmux = ({
	tmux,
	keep,
}: Pick<SshServerView, "tmux" | "keep">) => tmux === false && keep !== "neod";

/**
 * Whether no tab gets a connection to a session on a saved server: neod signs in there only after the owner acts (`gate.ts`), or
 * the session was in a tmux that is gone (`lost`, from `lostTmux`). `kept`: neod holds the shell itself.
 */
export const noConnection = (
	{ blocked }: Pick<ServerState, "blocked">,
	lost: boolean,
	kept: boolean | undefined,
): boolean => blocked || (lost && !kept);

const DAY_MS = 24 * 60 * 60 * 1000;

const since = (at: number, now: number) =>
	now - at < DAY_MS ? formatTime(at) : formatShortDateTime(at);

/**
 * What the screens say about a saved server, from its view alone. `servers` is the whole list: the jump host's host key and
 * password decide about the servers behind it.
 */
export function serverState(
	server: SshServerView,
	servers: readonly SshServerView[],
	now: number,
): ServerState {
	const jump = servers.find((s) => s.id === server.jumpId);
	const own = {
		blocked: false,
		text: null,
		subject: server.id,
		row: ["open", "files"] as ServerButton[],
	};

	const untrusted =
		jump && jump.hostKey === null
			? jump
			: server.hostKey === null
				? server
				: undefined;
	if (untrusted)
		return {
			...own,
			condition: "host-key-untrusted",
			dot: "warn",
			line: `${untrusted === server ? "" : `${untrusted.name}: `}Host key not trusted yet`,
			text: `Trust ${untrusted.name}'s host key first (Servers › ${untrusted.name}).`,
			blocked: true,
			subject: untrusted.id,
			row: ["review-host-key"],
		};

	if (server.refused) {
		const { reason, by } = server.refused;
		const whose = by === "jump" && jump ? jump : server;
		return {
			...own,
			condition: "refused",
			dot: "error",
			line: `${whose === server ? "" : `${whose.name}: `}${REFUSED_LINES[reason]}`,
			text: passwordRefusalText(reason, whose.name, whose.user),
			blocked: true,
			subject: whose.id,
			row: ["enter-password", "retry-password"],
		};
	}

	const { signIn } = server;
	if (signIn.kind === "password" && signIn.savedAt === null)
		return {
			...own,
			condition: "not-signed-in",
			dot: "warn",
			line: "Not signed in",
			text: `neod is not signed in to ${server.name}. Enter the password or set up a key (Servers › ${server.name} › Sign-in).`,
			blocked: true,
			row: ["enter-password"],
		};
	if (
		signIn.kind === "key" &&
		signIn.source === "vault" &&
		signIn.fingerprint === null
	)
		return {
			...own,
			condition: "key-gone",
			dot: "error",
			line: "The chosen key is gone: not signed in",
			text: `The key chosen for ${server.name} is gone. Choose another in Servers › ${server.name} › Sign-in.`,
			blocked: true,
			row: ["choose-key"],
		};

	const { last } = server;
	const text = last && !last.ok ? (last.text ?? "") : "";
	const kind = serverFailureKind(text);
	if (kind === "host-key-changed") {
		const changed =
			jump && text.startsWith(`${jump.name} ${HOST_KEY_CHANGED_WORDS}`)
				? jump
				: server;
		return {
			...own,
			condition: "host-key-changed",
			dot: "error",
			line: "Host key changed: not connected",
			text,
			blocked: true,
			subject: changed.id,
			row: ["review-host-key"],
		};
	}
	const keyRefused = kind === "key-refused";
	const reason = unreachableReason(text);
	if (
		signIn.kind === "key" &&
		signIn.installedAt === null &&
		last?.ok !== true &&
		reason === null
	)
		return {
			...own,
			condition: "key-missing",
			dot: "warn",
			line: "neod's key is not on the server yet",
			row: ["set-up-key"],
		};
	if (!last)
		return {
			...own,
			condition: "unused",
			dot: "neutral",
			line: "Not used yet",
		};
	if (last.ok)
		return {
			...own,
			condition: "reached",
			dot: "running",
			line: `Reached ${ago(last.at, now)}`,
		};
	if (reason !== null)
		return {
			...own,
			condition: "unreachable",
			dot: "error",
			line: `Not reachable since ${since(last.at, now)}: ${reason}`,
			text,
		};
	if (keyRefused)
		return {
			...own,
			condition: "key-refused",
			dot: "error",
			line: "neod's key was refused",
			text,
			row: ["set-up-key", "open"],
		};
	return {
		...own,
		condition: "failed",
		dot: "error",
		line: `Failed at ${since(last.at, now)}`,
		text: text || null,
	};
}
