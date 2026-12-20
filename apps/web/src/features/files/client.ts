import type { FileExtractInput, FileSaveInput } from "@neo/shared";
import { useMemo } from "react";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { useFilesTarget, whereOf } from "./target";

export const homeKey = ["files", "home"] as const;
export const listKey = (path: string) => ["files", "list", path] as const;

/** Cache keys of one machine's files: apart from the host's and from every other machine's. */
const scopedHomeKey = (machine: string) =>
	["files", "machine", machine, "home"] as const;
const scopedListKey = (machine: string, path: string) =>
	["files", "machine", machine, "list", path] as const;

/**
 * The calls of the file browser. Each one runs again after a sign-in when the server asks for one
 * (the confirm dialog opens), like creating a terminal session does. Beside a terminal session on a machine they carry
 * the session id (and this device's id), which is how the server knows to go to that machine.
 */
export function useFilesApi() {
	const retry = useRetryAfterConfirm();
	const target = useFilesTarget();
	return useMemo(() => {
		const where = whereOf(target);
		return {
			home: () =>
				retry(() =>
					target
						? trpcClient.files.home.query(where)
						: trpcClient.files.home.query(),
				),
			list: (path: string) =>
				retry(() => trpcClient.files.list.query({ path, ...where })),
			stat: (path: string) =>
				retry(() => trpcClient.files.stat.query({ path, ...where })),
			read: (path: string) =>
				retry(() => trpcClient.files.read.query({ path, ...where })),
			/** `stat` with the owner and group. */
			info: (path: string) =>
				retry(() => trpcClient.files.info.query({ path, ...where })),
			/** The size of a folder. */
			count: (path: string) =>
				retry(() => trpcClient.files.count.query({ path, ...where })),
			save: (input: FileSaveInput) =>
				retry(() => trpcClient.files.save.mutate({ ...input, ...where })),
			create: (path: string, kind: "file" | "dir") =>
				retry(() => trpcClient.files.create.mutate({ path, kind, ...where })),
			rename: (from: string, to: string) =>
				retry(() => trpcClient.files.rename.mutate({ from, to, ...where })),
			/** A copy of a file or folder to a new name; nothing is replaced. */
			copy: (from: string, to: string) =>
				retry(() => trpcClient.files.copy.mutate({ from, to, ...where })),
			/** Gets a zip of entries of a folder ready; the answer has the ticket to open `archiveUrl` with. */
			archivePrepare: (dir: string, names: string[]) =>
				retry(() =>
					trpcClient.files.archivePrepare.mutate({ dir, names, ...where }),
				),
			remove: (path: string, recursive: boolean) =>
				retry(() =>
					trpcClient.files.remove.mutate({ path, recursive, ...where }),
				),
			/** Unpacks a `.zip` of the host (`onConflict: "ask"` writes nothing and lists the names that already exist). */
			extract: (input: Omit<FileExtractInput, "session" | "device">) =>
				retry(() => trpcClient.files.extract.mutate({ ...input, ...where })),
			/** The query key of the home answer / of a folder's listing: scoped to the machine, if any. */
			homeKey: target ? scopedHomeKey(target.machine) : homeKey,
			listKey: (path: string) =>
				target ? scopedListKey(target.machine, path) : listKey(path),
			/** The fields a download or upload request adds for a machine's session. */
			where,
			retry,
		};
	}, [retry, target]);
}

export type FilesApi = ReturnType<typeof useFilesApi>;
