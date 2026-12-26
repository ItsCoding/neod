/**
 * The rules of starting a session without the dialog (card 14, 3.5): which target "+" takes, why a target cannot be used,
 * what is sent to the server, and what this browser remembers. Pure but for `localStorage`; `useNewSession` talks to neod.
 */
import {
	type AppId,
	CreateSessionInput,
	type Level,
	type QuickStart,
	ResourceName,
	type TerminalSession,
	type TerminalTarget,
} from "@neo/shared";
import { autoName } from "./names";

export const LAST_TARGET_KEY = "neo-terminal-last-target";
const SEEN_KEY = "neo-terminal-seen-quick-starts";

export const NO_NETWORK_REASON =
	"Not available from here: this network can only look at the session list.";
export const STOPPED_REASON = "Stopped. Start it to open a terminal.";

/** The target a session was started on last, from any entry point; this host until then. */
export function readLastTarget(): string {
	const stored = localStorage.getItem(LAST_TARGET_KEY);
	return ResourceName.safeParse(stored).success ? (stored as string) : "host";
}

const RECENT_KEY = "neo-terminal-recent-targets";

/** The places sessions were started on, newest first: the chips under the place field. */
export function readRecentTargets(): string[] {
	const stored = localStorage.getItem(RECENT_KEY);
	// a browser from before knows only the last one
	if (stored === null)
		return localStorage.getItem(LAST_TARGET_KEY) ? [readLastTarget()] : [];
	try {
		const value: unknown = JSON.parse(stored);
		return Array.isArray(value)
			? value.filter((id): id is string => ResourceName.safeParse(id).success)
			: [];
	} catch {
		return [];
	}
}

export function rememberTarget(target: string): void {
	const before = readRecentTargets().filter((id) => id !== target);
	localStorage.setItem(
		RECENT_KEY,
		JSON.stringify([target, ...before].slice(0, 4)),
	);
	localStorage.setItem(LAST_TARGET_KEY, target);
}

/** "+" follows the terminal in front; with none, or an ended one, it takes the last used target (owner decision 1). */
export function plusTarget(
	active: Pick<TerminalSession, "target" | "state"> | undefined,
	last: string,
): { target: string; from: "tab" | "last" } {
	return active?.state === "running"
		? { target: active.target, from: "tab" }
		: { target: last, from: "last" };
}

type Levels = Partial<Record<AppId, Level>> | undefined;

/** The access app of a new session on `target`, as `appOfSession` judges a running one. */
export function appOfTarget(
	id: string,
	target: TerminalTarget | undefined,
): AppId {
	if (id === "host" || target?.kind === "box") return "hostTerminal";
	if (target?.kind === "container") return target.app ?? "hostTerminal";
	return "shells";
}

/**
 * Whether a question about a shell on `id` would be answered over this connection. False: the server would refuse it and
 * audit the refusal (the network only looks, or a shell is not allowed over plain HTTP), so it is not asked. Where the
 * server has not said, it decides.
 */
export function shellAnswers(
	access: { levels: Levels; shellTransport?: boolean | undefined } | null,
	id: string,
	targets: readonly TerminalTarget[] | undefined,
): boolean {
	if (access?.shellTransport === false) return false;
	const target = targets?.find((t) => t.id === id);
	const level = access?.levels?.[appOfTarget(id, target)];
	return level === undefined || level === "full";
}

/** Why nothing is started on the target `id`; undefined: it can be. The server judges every call again. */
export function blockedReason({
	id,
	targets,
	levels,
	server,
}: {
	id: string;
	targets: readonly TerminalTarget[];
	/** Undefined where the server could not say: it decides. */
	levels: Levels;
	/** What neod knows of the saved server, when the target is one. */
	server?: { blocked: boolean; line: string } | undefined;
}): string | undefined {
	const target = targets.find((t) => t.id === id);
	const level = levels?.[appOfTarget(id, target)];
	if (level === "view" || level === "hidden") return NO_NETWORK_REASON;
	if (!target) return "neod does not list it any more.";
	if (server?.blocked) return server.line;
	if (target.kind === "server") return undefined;
	if (target.state === "stopped") return STOPPED_REASON;
	if (target.away) return `${target.away} is away. Sessions in it are kept.`;
	if (target.state === "unreachable")
		return "Not reachable over ssh right now.";
	return undefined;
}

/** For a button that starts something: a held Enter would click it again and again, so its repeats are no clicks. */
export const oneEnter = (event: {
	key: string;
	repeat: boolean;
	preventDefault: () => void;
}): void => {
	if (event.key === "Enter" && event.repeat) event.preventDefault();
};

/** What `terminal.sessions.create` is sent. A container's shell is `docker exec -it`: no start folder and no command. */
export function startInput(
	target: TerminalTarget,
	sessions: readonly TerminalSession[],
	extra: {
		name?: string | undefined;
		cwd?: string | undefined;
		command?: string | undefined;
	},
): CreateSessionInput {
	const inContainer = target.kind === "container";
	const name =
		extra.name ??
		autoName(
			target.label,
			sessions
				.filter((s) => s.target === target.id && s.state === "running")
				.map((s) => s.name),
		);
	return CreateSessionInput.parse({
		target: target.id,
		name,
		// a typed name stays; one made up here gives way to what runs there
		named: extra.name !== undefined,
		...(!inContainer && extra.cwd ? { cwd: extra.cwd } : {}),
		...(!inContainer && extra.command ? { command: extra.command } : {}),
	});
}

/**
 * "Start again" of an ended session: its target, its name and the folder neod last saw it in. The server keeps no start
 * command and no start folder, so this is always a plain shell.
 */
export function startAgainInput(session: TerminalSession): CreateSessionInput {
	return CreateSessionInput.parse({
		target: session.target,
		name: session.name.slice(0, 60),
		named: session.named !== false,
		...(session.cwd.startsWith("/") ? { cwd: session.cwd } : {}),
	});
}

/** 53 bits of the text (cyrb53): enough to notice a change, and the text itself is not stored a second time. */
function fingerprint(text: string): string {
	let a = 0xdeadbeef;
	let b = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		a = Math.imul(a ^ code, 2654435761);
		b = Math.imul(b ^ code, 1597334677);
	}
	a = Math.imul(a ^ (a >>> 16), 2246822507);
	a ^= Math.imul(b ^ (b >>> 13), 3266489909);
	b = Math.imul(b ^ (b >>> 16), 2246822507);
	b ^= Math.imul(a ^ (a >>> 13), 3266489909);
	return `${text.length}-${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

const printOf = (quick: QuickStart) =>
	fingerprint(
		JSON.stringify([quick.target, quick.cwd ?? "", quick.command ?? ""]),
	);

function seen(): Record<string, string> {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
		return typeof value === "object" && value !== null
			? (value as Record<string, string>)
			: {};
	} catch {
		return {};
	}
}

/** True when the command of a quick start has not been shown in this browser as it is now: it is shown before it runs. */
export function isUnseen(quick: QuickStart): boolean {
	return quick.command !== undefined && seen()[quick.id] !== printOf(quick);
}

/** The owner wrote it here, or read it and said to run it. */
export function markSeen(quick: QuickStart): void {
	localStorage.setItem(
		SEEN_KEY,
		JSON.stringify({ ...seen(), [quick.id]: printOf(quick) }),
	);
}

/** A command as the question shows it: control, direction and invisible characters are written out. Line breaks stay. */
export function visibleCommand(command: string): string {
	return command.replace(
		/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		(char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
	);
}
