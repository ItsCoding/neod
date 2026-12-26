import { type DeviceInfo, hasProgram, type TerminalSession } from "@neo/shared";

// What one row of the open sessions says (the owner's approved look): where it is, what runs there, and how it stands.

/** What Claude Code says of a session, where one runs in it. */
export type ClaudeSays = string | null | undefined;

export type RowStand = { tone: "ok" | "warn" | "quiet"; text: string };

/** "12 min", "2 h", "3 d" since `then`; "" under a minute. */
export function span(then: number, now: number): string {
	const minutes = Math.floor(Math.max(0, now - then) / 60_000);
	if (minutes < 1) return "";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

export function rowStand({
	session,
	device,
	now,
	claude,
	unreachable,
}: {
	session: TerminalSession;
	device: DeviceInfo;
	now: number;
	claude?: ClaudeSays;
	/** Why its place cannot be reached, when it cannot. */
	unreachable?: string | undefined;
}): RowStand {
	if (unreachable) return { tone: "warn", text: unreachable };
	const { controller, mirrors } = session;
	if (controller && controller.device.id !== device.id)
		return {
			tone: "quiet",
			text:
				controller.device.kind === "phone"
					? "Open on your phone"
					: "Open on your computer",
		};
	const reader = mirrors.find((m) => m.device.id !== device.id);
	if (reader)
		return { tone: "quiet", text: `Read-only by ${reader.device.label}` };
	if (!controller && mirrors.length > 0)
		return { tone: "quiet", text: "Read-only here" };
	// a shell neod keeps itself has no folder, and what runs in it cannot be seen
	const working =
		claude === "busy" ||
		(claude !== "idle" && !!session.cwd && hasProgram(session.paneCommand));
	if (working) return { tone: "ok", text: "Working" };
	// since it was last attached or typed into: neod does not watch the output
	const quiet = span(session.lastActivityAt, now);
	return { tone: "quiet", text: quiet ? `Quiet for ${quiet}` : "Quiet" };
}

/** The login user's home is written `~`. */
function shortFolder(cwd: string, user: string): string {
	const home = user === "root" ? "/root" : `/home/${user}`;
	if (cwd === home) return "~";
	return cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
}

/** The second line of a row: the place, then what runs there and in which folder. */
export function detailOf(
	session: TerminalSession,
	place: string,
): { place: string; what: string } {
	const folder = session.cwd ? shortFolder(session.cwd, session.user) : "";
	const command = session.paneCommand ?? "";
	return {
		place,
		what: command && folder ? `${command} in ${folder}` : command || folder,
	};
}

export type OpenPlace = { id: string; label: string; count: number };

/** The places the sessions are in, in the order of their first one. */
export function placesOf(
	sessions: readonly TerminalSession[],
	labelOf: (target: string) => string,
): OpenPlace[] {
	const places = new Map<string, OpenPlace>();
	for (const { target } of sessions) {
		const known = places.get(target);
		if (known) known.count += 1;
		else places.set(target, { id: target, label: labelOf(target), count: 1 });
	}
	return [...places.values()];
}
