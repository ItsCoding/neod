import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { runBatch } from "../bulk";
import { FolderPickerDialog } from "../bulk-dialogs";
import { useFilesApi } from "../client";

/**
 * "Copy to…" for one file of a volume: the folder picker of Files over this server's folders, starting in Home. The server
 * writes the copy as the login user and replaces nothing; what it refuses is listed in the dialog.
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
	/** The page was left while the copy ran: the dialog is gone, and a failure has to be said another way. */
	const gone = useRef(false);
	useEffect(() => {
		gone.current = false;
		return () => {
			gone.current = true;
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
			onSubmit={async (dir) => {
				const results = await runBatch([name], async () => {
					await trpcClient.docker.volumes.files.copyOut.mutate(
						{ volume, path, dir, name },
						{ context: { skipBatch: true } },
					);
				});
				const failure = results.find((r) => !r.ok);
				if (!failure) {
					toast(`Copied “${name}” to ${dir}`, { kind: "success" });
					void queryClient.invalidateQueries({ queryKey: api.listKey(dir) });
				} else if (gone.current)
					toast(`Could not copy “${name}”`, {
						kind: "error",
						sub: failure.error,
					});
				return results;
			}}
			onClose={onClose}
		/>
	);
}
