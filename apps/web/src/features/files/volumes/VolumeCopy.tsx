import { VOLUME_COPY_STOPPED } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { runBatch } from "../bulk";
import { FolderPickerDialog } from "../bulk-dialogs";
import { useFilesApi } from "../client";

const TOO_LATE = "The file is being written; it may be too late to stop.";

/**
 * "Copy to…" for one file of a volume: the folder picker of Files over this server's folders, starting in Home. The server
 * writes the copy as the login user and replaces nothing; what it refuses is said in the dialog, where the name can be
 * changed for another try. "Stop", closing the dialog and leaving the view ask the server to call a running copy off.
 * The copy's own call stays open and says what happened: the server decides, as a stop can come too late. Only where the
 * view is gone and the stop could not be asked for is that call ended, which stops the copy by the same rule.
 */
export function VolumeCopy({
	volume,
	path,
	name,
	onClose,
}: {
	volume: string;
	/** The file, inside the volume. */
	path: string;
	name: string;
	onClose: () => void;
}) {
	const api = useFilesApi();
	const toast = useToast();
	const queryClient = useQueryClient();
	const home = useQuery({
		queryKey: api.key("home"),
		queryFn: () => api.home(),
		retry: false,
		networkMode: "always",
	});
	/** The dialog is gone: its `onClose` is not called any more, it may belong to another copy by now. */
	const gone = useRef(false);
	/** The id of the copy that runs, so that it can be called off. */
	const running = useRef<string | null>(null);
	/** The copy's own call, to end it where no stop can be asked for. */
	const copying = useRef<AbortController | null>(null);
	/** The server took the stop and the copy still runs a second later. */
	const [late, setLate] = useState(false);
	const stop = () => {
		const id = running.current;
		const call = copying.current;
		if (!id) return;
		trpcClient.docker.volumes.files.stopCopy.mutate({ id }).then(
			() =>
				setTimeout(() => {
					if (running.current === id) setLate(true);
				}, 1000),
			(error: unknown) => {
				// logged out, or the network may only look now: neod refuses the stop, and would leave the copy running
				if (gone.current) call?.abort();
				// where neod answered, ending the call reaches it too; where it did not, nobody can tell
				if (!gone.current || neoCode(error) === undefined)
					toast.error("Could not stop the copy", error);
			},
		);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, at mount and unmount; `stop` reads a ref
	useEffect(() => {
		gone.current = false;
		return () => {
			gone.current = true;
			stop();
		};
	}, []);
	const failed = home.isError && !home.data;
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, when it fails
	useEffect(() => {
		if (!failed) return;
		toast.error("Could not open your folders", home.error);
		onClose();
	}, [failed]);

	if (!home.data) return null;
	return (
		<FolderPickerDialog
			verb="Copy"
			names={[name]}
			from={home.data.home}
			outside
			api={api}
			places={home.data.places}
			grouped={home.data.favorites !== undefined}
			home={home.data.home}
			onStop={stop}
			note={late ? TOO_LATE : undefined}
			onSubmit={async (dir, [as = name]) => {
				const id = crypto.randomUUID();
				running.current = id;
				const call = new AbortController();
				copying.current = call;
				setLate(false);
				const results = await runBatch([as], async () => {
					await trpcClient.docker.volumes.files.copyOut.mutate(
						{ volume, path, dir, name: as, id },
						{ context: { skipBatch: true }, signal: call.signal },
					);
				});
				running.current = null;
				const failure = results.find((r) => !r.ok);
				const stopped = failure?.error === VOLUME_COPY_STOPPED;
				if (!failure) {
					toast(`Copied “${as}” to ${dir}`, { kind: "success" });
					void queryClient.invalidateQueries({ queryKey: api.listKey(dir) });
				} else if (stopped) toast(VOLUME_COPY_STOPPED, { kind: "info" });
				// ended by this page: what came of it is not known here
				else if (gone.current && !call.signal.aborted)
					toast(`Could not copy “${name}”`, {
						kind: "error",
						sub: failure.error,
					});
				if (stopped && !gone.current) onClose();
				return results;
			}}
			// a copy can end after the view was left: `onClose` may belong to another copy by then
			onClose={() => {
				if (!gone.current) onClose();
			}}
		/>
	);
}
