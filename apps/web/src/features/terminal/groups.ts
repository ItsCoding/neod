import type {
	Color,
	TargetAnswer,
	TerminalSession,
	TerminalTarget,
} from "@neo/shared";

/** Whether the machine can be reached right now. `unknown`: neo has sessions there but no longer lists the machine. */
export type GroupState = "online" | "stopped" | "unreachable" | "unknown";

export type SessionGroup = {
	/** The target id. */
	id: string;
	label: string;
	kind: "host" | "vm" | "container" | "box" | "server";
	state: GroupState;
	/** The box of a machine that is away, by its name. */
	away?: string;
	/** The colour of the target's tabs, when it has one. */
	colour?: Color;
	/** Newest activity first. */
	sessions: TerminalSession[];
	ended: number;
};

/**
 * Whether nothing can be done with the sessions of a group but forgetting them. A saved server is never that: neod holds
 * the connection, so its sessions can still be detached or killed (which says so when the server cannot be reached).
 */
export const isOffline = (
	group: Pick<SessionGroup, "state" | "kind">,
): boolean => group.state !== "online" && group.kind !== "server";

/**
 * How the target of a group answers, when that holds for every running session of it. A saved server that lost tmux says "not
 * responding" only of the sessions that were in tmux: the shells neod keeps there work, or are slow with the server, so the rows
 * carry their own tags then, not the group.
 */
export function groupAnswer(group: SessionGroup): TargetAnswer | undefined {
	const running = group.sessions.filter((s) => s.state === "running");
	const first = running[0]?.answering;
	return first && running.every((s) => s.answering?.state === first.state)
		? first
		: undefined;
}

const stateOf = (target: TerminalTarget): GroupState =>
	target.kind === "host" || target.state === undefined
		? "online"
		: target.state === "available"
			? "online"
			: target.state;

/**
 * The sessions grouped by the machine they run on: this host first, then every machine by name. A machine without
 * sessions has no group. `targets` is what the server lists; before it has answered a group is named by its id and
 * counted as online, so the page is usable meanwhile.
 */
export function groupSessions(
	sessions: readonly TerminalSession[],
	targets: readonly TerminalTarget[] | undefined,
): SessionGroup[] {
	const byTarget = new Map<string, TerminalSession[]>();
	for (const session of sessions) {
		const list = byTarget.get(session.target);
		if (list) list.push(session);
		else byTarget.set(session.target, [session]);
	}
	const groups: SessionGroup[] = [];
	for (const [id, list] of byTarget) {
		const target = targets?.find((candidate) => candidate.id === id);
		const kind = target?.kind ?? (id === "host" ? "host" : "vm");
		groups.push({
			id,
			label: target?.label ?? (id === "host" ? "This host" : id),
			kind,
			...(target?.away ? { away: target.away } : {}),
			...(target?.colour ? { colour: target.colour } : {}),
			state: target
				? stateOf(target)
				: targets && id !== "host"
					? "unknown"
					: "online",
			sessions: [...list].sort((a, b) => b.lastActivityAt - a.lastActivityAt),
			ended: list.filter((s) => s.state === "ended").length,
		});
	}
	// this server first, the saved servers last (the order of `places.ts`), the rest by name
	const rank = (kind: SessionGroup["kind"]) =>
		kind === "host" ? 0 : kind === "server" ? 2 : 1;
	return groups.sort(
		(a, b) => rank(a.kind) - rank(b.kind) || a.label.localeCompare(b.label),
	);
}
