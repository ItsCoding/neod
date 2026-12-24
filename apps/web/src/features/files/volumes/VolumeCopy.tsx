import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { runBatch } from "../bulk";
import { FolderPickerDialog } from "../bulk-dialogs";
import { useFilesApi } from "../client";
import { joinPath } from "../paths";

/**
 * "Copy to…" for one file of a volume: the folder picker of Files over this server's folders, starting in Home. The server
 * writes the copy as the login user and replaces nothing; what it refuses is said in the dialog, where the name can be
 * changed for another try. A copy that runs is
 * called off by "Stop", by closing the dialog and by leaving the view; the server then leaves nothing behind.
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
	/** The copy that runs, so that it can be called off. */
	const running = useRef<AbortController | null>(null);
	useEffect(() => {
		gone.current = false;
		return () => {
			gone.current = true;
			running.current?.abort();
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
			onStop={() => running.current?.abort()}
			onSubmit={async (dir, [as = name]) => {
				const call = new AbortController();
				running.current = call;
				const results = await runBatch([as], async () => {
					await trpcClient.docker.volumes.files.copyOut.mutate(
						{ volume, path, dir, name: as },
						{ context: { skipBatch: true }, signal: call.signal },
					);
				});
				const failure = results.find((r) => !r.ok);
				// The server may have been done before the stop reached it: look, so as not to say the wrong thing.
				const done =
					!failure ||
					(call.signal.aborted &&
						(await api.stat(joinPath(dir, as)).then(
							() => true,
							() => false,
						)));
				if (done) {
					toast(`Copied “${as}” to ${dir}`, { kind: "success" });
					void queryClient.invalidateQueries({ queryKey: api.listKey(dir) });
				} else if (call.signal.aborted)
					toast("Copy stopped. Nothing was copied.", { kind: "info" });
				else if (gone.current)
					toast(`Could not copy “${name}”`, {
						kind: "error",
						sub: failure.error,
					});
				if (call.signal.aborted && !gone.current) onClose();
				return results;
			}}
			onClose={onClose}
		/>
	);
}
