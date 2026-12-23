// What can be done with a session, decided once: the tab's menu, the ⋮ menu, the sidebar and the sessions list show it.
import type { DeviceInfo, TerminalSession } from "@neo/shared";
import type { MenuItem } from "@/components/ui/menu";
import { otherController } from "./close-ask";
import { isOffline, type SessionGroup } from "./groups";
import { noConnection, type ServerState } from "./servers/server-state";

export type SessionEntryId =
	"open" | "open-window" | "rename" | "detach" | "kill" | "forget" | "remove";

export type SessionEntry = {
	id: SessionEntryId;
	label: string;
	danger?: boolean;
	disabled?: boolean;
	/** A second line, shown by the tab's menu. */
	sub?: string;
};

/** How a session can be reached now, from its group and what neod knows of its saved server. */
export function reachOf(
	session: TerminalSession,
	group: SessionGroup,
	server?: ServerState | undefined,
	lost?: boolean | undefined,
) {
	// Only not answering: the session is kept, so it is opened as usual, and Forget…, which drops its name, waits in the menu.
	// A machine of a box that is away is online here while neod still has its address: a try is worth it, and it is like any other.
	const silent =
		session.answering?.state === "silent" &&
		(group.state === "online" ||
			(group.state === "unreachable" && !group.away));
	return {
		silent,
		offline: isOffline(group) && !silent,
		// a server that did not answer keeps every action, and its sessions can also be dropped from the list
		unreached: group.kind === "server" && group.state !== "online",
		// neod signs in there only after the owner acts, and a tab opens no connection until then (`gate.ts`). A shell that neod
		// holds is still killed: that takes no connection.
		noSignIn: server?.blocked === true && !session.kept,
		// no tab gets a connection there, or the session was in a tmux that is gone
		noAttach:
			server !== undefined && noConnection(server, lost === true, session.kept),
	};
}

export function sessionEntries({
	session,
	group,
	server,
	lost,
	device,
	place,
	newWindow,
}: {
	session: TerminalSession;
	group: SessionGroup;
	server?: ServerState | undefined;
	lost?: boolean | undefined;
	device: DeviceInfo;
	/** A tab is open already, and it has its own rows for moving; a row is in a list or the sidebar. */
	place: "tab" | "row";
	/** Whether there are windows to open (the desktop). */
	newWindow: boolean;
}): SessionEntry[] {
	const ended = session.state === "ended";
	const { silent, offline, unreached, noSignIn, noAttach } = reachOf(
		session,
		group,
		server,
		lost,
	);
	const controlledBy =
		place === "tab" ? otherController(session, device) : undefined;
	const attached = session.controller !== null || session.mirrors.length > 0;
	const list: (SessionEntry | false)[] = [
		place === "row" && { id: "open", label: "Open" },
		place === "row" &&
			newWindow && { id: "open-window", label: "Open in a new window" },
		{ id: "rename", label: "Rename…" },
		!ended && !offline && attached && { id: "detach", label: "Detach" },
		// A machine that is only stopped is not asked; one that does not answer or is not listed may still take a kill
		// (the server says if it cannot), so a session there is never stuck without a way out.
		!ended &&
			!noSignIn &&
			(!offline || group.state !== "stopped") && {
				id: "kill",
				label:
					isOffline(group) || group.away
						? "Try to kill session…"
						: "Kill session…",
				danger: true,
				...(place === "tab"
					? {
							sub:
								controlledBy === undefined
									? "Asks first"
									: `Controlled by ${controlledBy}`,
						}
					: {}),
				...(controlledBy === undefined ? {} : { disabled: true }),
			},
		// never for a shell that neod holds: the server refuses it (the shell runs), and Kill always ends such a shell
		!session.kept &&
			(silent || (!ended && (offline || unreached || noAttach))) && {
				id: "forget",
				label: "Forget…",
				danger: true,
			},
		ended && { id: "remove", label: "Remove" },
	];
	return list.filter((entry) => entry !== false);
}

/** The entries as a menu's items, a line before the first one that destroys something. */
export function toMenuItems(
	entries: readonly SessionEntry[],
	run: (id: SessionEntryId) => void,
): MenuItem[] {
	const first = entries.findIndex((e) => e.danger);
	return entries.flatMap((entry, i): MenuItem[] => [
		...(i === first ? [{ divider: true } as const] : []),
		{
			label: entry.label,
			...(entry.danger ? { danger: true } : {}),
			...(entry.disabled ? { disabled: true } : {}),
			onSelect: () => run(entry.id),
		},
	]);
}
