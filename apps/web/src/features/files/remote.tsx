import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { fetchMachines, machinesKey } from "@/features/machines/queries";
import { useScreen } from "@/features/native/ScreenChrome";
import { deviceId } from "@/features/terminal/device";
import { useSessionList } from "@/features/terminal/queries";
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
