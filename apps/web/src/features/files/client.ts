import type { FileExtractInput, FileSaveInput } from "@neo/shared";
import { useMemo } from "react";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { scopeOf, useFilesTarget, whereOf } from "./target";

export const homeKey = ["files", "home"] as const;
export const listKey = (path: string) => ["files", "list", path] as const;

/**
 * The calls of the file browser. Each one runs again after a sign-in when the server asks for one
 * (the confirm dialog opens), like creating a terminal session does. For a machine or a saved server they carry what names
 * it (`whereOf`), and their cache keys are its own (`scopeOf`).
 */
export function useFilesApi() {
	const retry = useRetryAfterConfirm();
	const target = useFilesTarget();
	return useMemo(() => {
		const where = whereOf(target);
		/** A cache key of this place: `["files", "list", path]` for the host, its scope in between for any other. */
		const key = (...parts: string[]) => ["files", ...scopeOf(target), ...parts];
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
			key,
			/** The query key of the home answer / of a folder's listing. */
			homeKey: key("home"),
			listKey: (path: string) => key("list", path),
			/** What the owner calls the saved server these are on; undefined elsewhere. */
			serverName: target?.kind === "server" ? target.name : undefined,
			/** The fields a download or upload request adds for a machine or a server. */
			where,
			retry,
		};
	}, [retry, target]);
}

export type FilesApi = ReturnType<typeof useFilesApi>;
