import {
	type FilesMachineView,
	refusalMessage,
	type SshServerView,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccess } from "@/features/access/useAccess";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { usePower } from "@/features/machines/useMachines";
import { errorText } from "@/features/settings/format";
import { deviceId } from "@/features/terminal/device";
import { useSessionList } from "@/features/terminal/queries";
import {
	useNow,
	useServers,
	useServersFeature,
} from "@/features/terminal/servers/queries";
import { serverState } from "@/features/terminal/servers/server-state";
import { neoCode } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { useWindowVisible } from "@/lib/window";
import { boxNameOf } from "./machines/MachinesNav";
import {
	type MachineRow,
	troubleOf,
	useMachineAccess,
	useMachineRows,
	useMachineState,
	useMachinesOn,
} from "./machines/queries";
import type { FilesTarget } from "./target";

/**
 * The terminal session the files of a machine or a saved server were opened from, while it runs and is one of that place
 * (`target` is what a session calls it). `asked` is false while a session is named and the list is not there yet.
 */
function useOpenedFrom(
	session: string | undefined,
	target: string | undefined,
) {
	const sessions = useSessionList();
	// a session that has ended, or is another place's, is not gone through: the place is then opened by itself
	const live = sessions.data?.find(
		(s) => s.id === session && s.target === target && s.state !== "ended",
	);
	// with no controller (the Terminal page was left) there is no one to watch
	const through = live?.controller ? live.id : undefined;
	return {
		through,
		controls: live?.controller?.device.id === deviceId(),
		asked:
			session === undefined || sessions.data !== undefined || sessions.isError,
	};
}

/** Why nothing can be changed in a machine or a server from this network. */
function useShellsViewOnly(): string | undefined {
	const access = useAccess();
	return access?.levels?.shells === "view" && access.network
		? refusalMessage("shells", access.network, "view")
		: undefined;
}

/** What stands in the way since the files were opened: a short line for the banner, and the whole sentence. */
export interface PlaceProblem {
	line: string;
	text: string;
}

/** After "Start machine", how often a machine that does not answer yet is tried, and how far apart. */
export const START_TRIES = 6;
export const START_WAIT_MS = 10_000;

/** What the view of a machine's files knows about it. */
export type MachinePlace =
	/** neod is asked: nothing is shown of the machine yet. */
	| { status: "loading" }
	/** Its files are not opened, and `reason` says why. */
	| { status: "refused"; reason: string; retry?: () => void }
	/** It cannot show its files now; `view.state` says why. */
	| {
			status: "state";
			view: FilesMachineView;
			row: MachineRow | undefined;
			box: string;
			machines: boolean;
			checking: boolean;
			starting: boolean;
			/** Why neod refused the latest question, when it did after `view` was answered. */
			refusal?: string;
			retry: () => void;
			start: () => void;
	  }
	| {
			status: "ready";
			/** The target that goes to the files calls. */
			files: FilesTarget & { kind: "machine" };
			/** What `files.machine` answered when the files were opened. */
			view: FilesMachineView;
			row: MachineRow | undefined;
			viewOnly?: string;
			problem?: PlaceProblem;
			/** The session to offer "Open this folder in the terminal" for: one this device controls. */
			session?: string;
			/** The files were opened by a button that is gone now: the focus goes to the banner. */
			focus: boolean;
			/** The banner has it: a banner drawn later does not take it again. */
			tookFocus: () => void;
	  };

/**
 * The machine whose files are shown. The window's address has its name; `files.machine` answers the UUID once and every
 * call after that carries the UUID alone, so a machine made again under the same name is another one. That question is an
 * ssh sign-in: it is asked when the files are opened (a window nobody has looked at yet waits with it), and again only
 * while the page of its state is on screen (another state or address in neod's list, another terminal access, "Try
 * again", "Look again", the tries after "Start machine").
 *
 * Once the files are open they stay open whatever the list or the sessions say next: the browser holds unsaved text and
 * running uploads, which taking it away would drop. The server decides about every call anyway. Files opened from a
 * terminal session that another device controls are looked at, not changed.
 */
export function useMachinePlace(
	name: string,
	session: string | undefined,
): MachinePlace {
	const on = useMachinesOn();
	const { rows, failed } = useMachineRows(on === true);
	const boxes = useMachineBoxes(on === true, false);
	const opened = useRef<FilesMachineView>(undefined);
	const from = useOpenedFrom(session, name);
	const viewOnly = useShellsViewOnly();
	const power = usePower();
	useNoAskingOnFocus();
	const row = rows?.find((r) =>
		opened.current ? r.id === opened.current.id : r.name === name,
	);
	const listed = on === false || rows !== undefined || failed;
	const looked = useLookedAt();
	const query = useMachineState(
		name,
		row,
		opened.current === undefined &&
			looked &&
			on !== undefined &&
			listed &&
			from.asked,
	);
	if (
		opened.current === undefined &&
		!query.isPlaceholderData &&
		query.data?.state === "ready"
	)
		opened.current = query.data;

	const [powering, setPowering] = useState(false);
	const [started, setStarted] = useState(false);
	// the person used a button of the state page, which goes when the files open
	const [acted, setActed] = useState(false);
	const tries = useRef(0);
	const counted = useRef(0);
	const silent =
		!query.isPlaceholderData && query.data?.state === "unreachable";
	const answeredAt = query.dataUpdatedAt;
	const refetch = query.refetch;
	// A machine that was just started is not there at once: it is tried a few times, only while this page is on screen.
	useEffect(() => {
		if (!started || !silent) return;
		if (counted.current !== answeredAt) {
			counted.current = answeredAt;
			tries.current += 1;
		}
		if (tries.current >= START_TRIES) return;
		const timer = setTimeout(() => void refetch(), START_WAIT_MS);
		return () => clearTimeout(timer);
	}, [started, silent, answeredAt, refetch]);

	// The page of a state that terminal access ends: neod's record of the access is watched (nothing is asked of the
	// machine for it), and the machine is asked again when the record changes, so the page goes on by itself.
	const answered = query.isPlaceholderData ? undefined : query.data?.state;
	const awaitsAccess =
		opened.current === undefined &&
		(answered === "setup" ||
			answered === "hostkey" ||
			answered === "keyrefused");
	// It is watched under open files too (not of a deleted machine, whose name may be another's): for the account.
	const record = useMachineAccess(
		row?.name ?? name,
		awaitsAccess || (opened.current !== undefined && row !== undefined),
	);
	const access = record && `${record.enrolled} ${record.user}`;
	// a record that has the access while the machine said "no access" is news at the first look too
	const overtaken = answered === "setup" && record?.enrolled === true;
	const accessSeen = useRef<string>(undefined);
	useEffect(() => {
		if (!awaitsAccess || access === undefined) return;
		const before = accessSeen.current;
		accessSeen.current = access;
		if (before === access || (before === undefined && !overtaken)) return;
		void refetch({ cancelRefetch: false });
	}, [awaitsAccess, access, overtaken, refetch]);

	const tookFocus = useCallback(() => setActed(false), []);
	const view = opened.current;
	const current = row?.name ?? view?.name ?? name;
	// The account of now: access can be set up anew with another one while the files are open, and the home folder and
	// the listings held are of the account that read them.
	const latest = useRef<string>(undefined);
	if (view && row && record?.user) latest.current = record.user;
	const account = latest.current ?? view?.user ?? "";
	const readOnly = from.through !== undefined && !from.controls;
	const id = view?.id;
	const files = useMemo<(FilesTarget & { kind: "machine" }) | null>(
		() =>
			id === undefined
				? null
				: {
						kind: "machine",
						machineId: id,
						machine: current,
						account,
						readOnly,
					},
		[id, current, account, readOnly],
	);

	if (view && files) {
		const trouble = row && troubleOf(row, boxNameOf(boxes, row.box));
		const problem =
			rows && !row
				? {
						line: `${current} was deleted`,
						text: `${current} was deleted. What is open here stays until you close it.`,
					}
				: trouble
					? {
							line: trouble,
							text: "Files of a machine can be seen only while it runs.",
						}
					: undefined;
		return {
			status: "ready",
			files,
			view,
			row,
			focus: acted,
			tookFocus,
			...(problem ? { problem } : {}),
			...(viewOnly ? { viewOnly } : {}),
			...(from.through !== undefined && from.controls
				? { session: from.through }
				: {}),
		};
	}
	if (!query.data) {
		if (!query.isError) return { status: "loading" };
		return {
			status: "refused",
			reason: errorText(query.error),
			// the list was not read yet, or the call did not arrive: asking again can help
			...(neoCode(query.error) === "UNAVAILABLE" ||
			neoCode(query.error) === undefined
				? { retry: () => void refetch() }
				: {}),
		};
	}
	const machine = query.data;
	return {
		status: "state",
		view: machine,
		row,
		box: boxNameOf(boxes, machine.box),
		machines: on === true,
		checking: query.isFetching,
		starting: powering,
		// a failed question keeps the answer before it: without this the button would seem to do nothing
		...(query.isError && query.errorUpdatedAt > query.dataUpdatedAt
			? { refusal: errorText(query.error) }
			: {}),
		retry: () => {
			setActed(true);
			void refetch();
		},
		start: () => {
			setActed(true);
			setStarted(true);
			setPowering(true);
			tries.current = 0;
			void power(machine.name, "start").finally(() => setPowering(false));
		},
	};
}

/** What the view of a saved server's files knows about it. */
export type ServerPlace =
	/** The list, the sessions or a first look at the window is not there yet: nothing is asked of any server. */
	| { status: "loading"; name?: string }
	/** Its files are not opened: `reason` says why, and `subject` is the server whose details settle it. */
	| { status: "refused"; reason: string; name?: string; subject?: string }
	| {
			status: "ready";
			/** The target that goes to the files calls. */
			files: FilesTarget & { kind: "server" };
			server: SshServerView;
			/** Why nothing can be changed here from this network. */
			viewOnly?: string;
			/** What stands in the way since the files were opened. */
			problem?: PlaceProblem;
	  };

/**
 * The saved server whose files are shown. It is named by its id and needs no terminal session; files opened from one of its
 * terminals go through that session while it runs and a device controls it, so a device that only watches it cannot change
 * them. With no controller (the Terminal page was left) there is no one to watch. A server neod does not
 * sign in to (a refused password, a host key that is not the trusted one) is not opened, and nothing is asked of it.
 *
 * Once the files are open they stay open whatever the list or the sessions say next: the browser holds unsaved text and
 * running uploads, which taking it away would drop. The server decides about every call anyway.
 */
export function useServerPlace(
	id: string,
	session: string | undefined,
): ServerPlace {
	const features = useFeatures();
	const on = useServersFeature();
	const list = useServers(on);
	const now = useNow();
	const opened = useRef<SshServerView>(undefined);
	const from = useOpenedFrom(session, id);
	const viewOnly = useShellsViewOnly();
	useNoAskingOnFocus();
	const looked = useLookedAt();
	const found = list.data?.find((s) => s.id === id);
	const state = found && serverState(found, list.data ?? [], now);
	const { through, controls } = from;
	const name = found?.name ?? opened.current?.name;
	const at = found ?? opened.current;
	const account = at
		? `${at.user}@${at.address}:${at.port}${at.jumpId ? ` via ${at.jumpId}` : ""}`
		: "";
	const files = useMemo<FilesTarget & { kind: "server" }>(
		() => ({
			kind: "server",
			serverId: id,
			name: name ?? "",
			account,
			...(through === undefined
				? {}
				: { sessionId: through, device: deviceId(), readOnly: !controls }),
		}),
		[id, name, account, through, controls],
	);
	if (opened.current === undefined) {
		if (features === undefined) return { status: "loading" };
		if (!on)
			return {
				status: "refused",
				reason: "Saved servers are not available here.",
			};
		if (list.data === undefined)
			return list.isError
				? { status: "refused", reason: errorText(list.error) }
				: { status: "loading" };
		if (!found || !state)
			return { status: "refused", reason: "There is no such server" };
		if (state.blocked)
			return {
				status: "refused",
				name: found.name,
				reason: state.text ?? state.line,
				subject: state.subject,
			};
		if (!from.asked || !looked) return { status: "loading", name: found.name };
	}
	const server = (found ?? opened.current) as SshServerView;
	opened.current = server;
	const problem = !found
		? {
				line: "This server was removed",
				text: "This server is not saved any more.",
			}
		: state?.blocked
			? { line: state.line, text: state.text ?? state.line }
			: undefined;
	return { status: "ready", files, server, problem, viewOnly };
}

/**
 * Asking a machine or a saved server is an ssh sign-in, or goes over one, and a failed one can get neod banned. So
 * nothing of either is asked again by itself when the tab gets the focus or the network is back: coming back is not a
 * reason to sign in. "Refresh" reads again, and "Try again" asks after a failure.
 */
function useNoAskingOnFocus() {
	const queryClient = useQueryClient();
	useState(() => {
		for (const kind of ["server", "machine"])
			queryClient.setQueryDefaults(["files", kind], {
				refetchOnWindowFocus: false,
				refetchOnReconnect: false,
			});
	});
}

/** A window that is restored minimized or on another desktop signs in to nothing until it has been looked at. */
function useLookedAt(): boolean {
	const visible = useWindowVisible();
	const looked = useRef(visible);
	looked.current ||= visible;
	return looked.current;
}
