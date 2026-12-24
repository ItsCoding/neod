import { refusalMessage, type SshServerView } from "@neo/shared";
import { type QueryKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { useAccess } from "@/features/access/useAccess";
import { fetchMachines, machinesKey } from "@/features/machines/queries";
import { useScreen } from "@/features/native/ScreenChrome";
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
import { type FilesTarget, FilesTargetProvider } from "./target";

/** What the remote view knows about the machine it was asked to show. */
export type RemoteTarget =
	/** The session list is not there yet: nothing is asked of any machine. */
	| { status: "loading" }
	/** The address does not match what the session reaches: nothing is shown, and `reason` says why. */
	| { status: "refused"; reason: string }
	| {
			status: "ready";
			/** The target that goes to the files calls. */
			files: FilesTarget;
			/** The machine's address, for the banner. */
			address: string | undefined;
	  };

/**
 * What the remote view needs to know about the machine it shows: the target that goes to the files calls (the terminal
 * session that reaches the machine, this device, and whether this device only watches that session), and the machine's
 * address for the banner.
 *
 * The server finds the machine from the session alone, so the machine's name is the session's, never the address's: a
 * `?target=` that the session does not reach (a host session, another machine's, one that is gone) is refused rather than
 * labelled with a name the files do not belong to. Until the session list is known nothing is asked. The session list also
 * says who controls the session (as the Terminal's own view does): until it is known the device counts as watching, so
 * nothing can be changed by a guess. The server decides in the end.
 */
export function useRemoteTarget(
	target: string | undefined,
	session: string | undefined,
): RemoteTarget {
	const sessions = useSessionList();
	const features = useFeatures();
	const found = sessions.data?.find((s) => s.id === session);
	const machine = found?.target;
	const machines = useQuery({
		queryKey: machinesKey,
		queryFn: fetchMachines,
		enabled: target !== undefined && features?.includes("machines") === true,
		staleTime: 30_000,
	});
	const controls = found?.controller?.device.id === deviceId();
	const verified = target !== undefined && machine === target;
	const files = useMemo<FilesTarget | null>(
		() =>
			verified && session !== undefined
				? {
						kind: "machine",
						sessionId: session,
						device: deviceId(),
						machine: target,
						readOnly: !controls,
					}
				: null,
		[verified, target, session, controls],
	);
	if (target === undefined || session === undefined)
		return { status: "refused", reason: "No terminal session was named." };
	if (sessions.data === undefined) {
		return sessions.isError
			? {
					status: "refused",
					reason: "The terminal sessions could not be read.",
				}
			: { status: "loading" };
	}
	if (found === undefined)
		return {
			status: "refused",
			reason: `The terminal session that reached ${target} is not there any more. Open the files again from the Terminal.`,
		};
	if (files === null)
		return {
			status: "refused",
			reason:
				machine === "host"
					? `That terminal session runs on the host, not on ${target}. Its files are the host's own.`
					: `That terminal session runs on ${machine}, not on ${target}.`,
		};
	return {
		status: "ready",
		files,
		address: machines.data?.find((m) => m.name === target)?.ip ?? undefined,
	};
}

/**
 * Hands `children` what the remote view knows about its machine, with the browser's calls pointed at that machine. Only the
 * remote view mounts it: the host's files need neither the terminal's sessions nor the machines. A machine the session does
 * not reach is not shown: the refusal says so, and the window does not carry the machine's name while it is unverified.
 */
export function WithRemote({
	target,
	session,
	home = "/files",
	children,
}: {
	target: string;
	session: string;
	/** The address of the host's own files in this window (it keeps the window's instance). */
	home?: string;
	children: (address: string | undefined) => ReactNode;
}) {
	const remote = useRemoteTarget(target, session);
	const go = useGo();
	// The window's own title is made from the address; until the session confirms it, it says nothing about the machine.
	useScreen(remote.status === "ready" ? null : { title: "Files" });
	if (remote.status === "loading") return null;
	if (remote.status === "refused")
		return (
			<div className="fb-state">
				<Empty
					icon="alert-circle"
					title={`Cannot open the files of ${target}`}
					text={remote.reason}
					actions={
						<Button size="sm" icon="arrow-left" onClick={() => go(home)}>
							Back to your files
						</Button>
					}
				/>
			</div>
		);
	return (
		<FilesTargetProvider target={remote.files}>
			{children(remote.address)}
		</FilesTargetProvider>
	);
}

/** What the view of a saved server's files knows about it. */
export type ServerPlace =
	/** The list of servers (or the sessions) is not there yet: nothing is asked of any server. */
	| { status: "loading" }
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
			problem?: { line: string; text: string };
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
	const sessions = useSessionList();
	const access = useAccess();
	const now = useNow();
	const opened = useRef<SshServerView>(undefined);
	useNoAskingOnFocus();
	const found = list.data?.find((s) => s.id === id);
	const state = found && serverState(found, list.data ?? [], now);
	// a session that has ended, or is another place's, is not gone through: the server is then named itself
	const live = sessions.data?.find(
		(s) => s.id === session && s.target === id && s.state !== "ended",
	);
	const through = live?.controller ? live.id : undefined;
	const controls = live?.controller?.device.id === deviceId();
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
	const asked =
		session === undefined || sessions.data !== undefined || sessions.isError;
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
		if (!asked) return { status: "loading" };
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
	return {
		status: "ready",
		files,
		server,
		problem,
		viewOnly:
			access?.levels?.shells === "view" && access.network
				? refusalMessage("shells", access.network, "view")
				: undefined,
	};
}

/**
 * Each call to a saved server that neod cannot reach, or that refused its key, is one ssh sign-in. While the last thing
 * heard of a server is that, nothing of it is asked again by itself when the tab gets the focus or the network is back:
 * "Try again" does that, and once something of it was read again, asking goes on as before.
 */
function useNoAskingOnFocus() {
	const queryClient = useQueryClient();
	useState(() => {
		const ask = (query: { queryKey: QueryKey }) => {
			const all = queryClient
				.getQueryCache()
				// ["files", "server", id]
				.findAll({ queryKey: query.queryKey.slice(0, 3) });
			const failed = Math.max(
				0,
				...all.map((q) =>
					neoCode(q.state.error) === "UNAVAILABLE" ? q.state.errorUpdatedAt : 0,
				),
			);
			return failed === 0 || all.some((q) => q.state.dataUpdatedAt > failed);
		};
		queryClient.setQueryDefaults(["files", "server"], {
			refetchOnWindowFocus: ask,
			refetchOnReconnect: ask,
		});
	});
}
