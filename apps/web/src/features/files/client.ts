import type { FileExtractInput, FileSaveInput } from "@neo/shared";
import { useMemo, useRef } from "react";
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
	// The way to a place can change while something runs (the terminal session ends): every call takes the way of now, also
	// one made by a folder upload or a batch that started before.
	const way = useRef(whereOf(target));
	way.current = whereOf(target);
	return useMemo(() => {
		/** A cache key of this place: `["files", "list", path]` for the host, its scope in between for any other. */
		const key = (...parts: string[]) => ["files", ...scopeOf(target), ...parts];
		// A saved server's address or account can change under the same id: its home and listings are kept per account. The text
		// open in the editor keeps its key (it stays on screen, and its save compares the file before it writes).
		const account = target?.kind === "server" ? [target.account] : [];
		return {
			home: () =>
				retry(() =>
					target
						? trpcClient.files.home.query(way.current)
						: trpcClient.files.home.query(),
				),
			list: (path: string) =>
				retry(() => trpcClient.files.list.query({ path, ...way.current })),
			stat: (path: string) =>
				retry(() => trpcClient.files.stat.query({ path, ...way.current })),
			read: (path: string) =>
				retry(() => trpcClient.files.read.query({ path, ...way.current })),
			/** `stat` with the owner and group. */
			info: (path: string) =>
				retry(() => trpcClient.files.info.query({ path, ...way.current })),
			/** The size of a folder. */
			count: (path: string) =>
				retry(() => trpcClient.files.count.query({ path, ...way.current })),
			save: (input: FileSaveInput) =>
				retry(() => trpcClient.files.save.mutate({ ...input, ...way.current })),
			create: (path: string, kind: "file" | "dir") =>
				retry(() =>
					trpcClient.files.create.mutate({ path, kind, ...way.current }),
				),
			rename: (from: string, to: string) =>
				retry(() =>
					trpcClient.files.rename.mutate({ from, to, ...way.current }),
				),
			/** A copy of a file or folder to a new name; nothing is replaced. */
			copy: (from: string, to: string) =>
				retry(() => trpcClient.files.copy.mutate({ from, to, ...way.current })),
			/** Gets a zip of entries of a folder ready; the answer has the ticket to open `archiveUrl` with. */
			archivePrepare: (dir: string, names: string[]) =>
				retry(() =>
					trpcClient.files.archivePrepare.mutate({
						dir,
						names,
						...way.current,
					}),
				),
			remove: (path: string, recursive: boolean) =>
				retry(() =>
					trpcClient.files.remove.mutate({ path, recursive, ...way.current }),
				),
			/** Unpacks a `.zip` of the host (`onConflict: "ask"` writes nothing and lists the names that already exist). */
			extract: (input: Omit<FileExtractInput, "session" | "device">) =>
				retry(() =>
					trpcClient.files.extract.mutate({ ...input, ...way.current }),
				),
			key,
			/** The query key of the home answer / of a folder's listing. */
			homeKey: key("home", ...account),
			listKey: (path: string) => key("list", ...account, path),
			/** What the owner calls the saved server these are on; undefined elsewhere. */
			serverName: target?.kind === "server" ? target.name : undefined,
			/** The fields a download or upload request adds for a machine or a server. */
			get where() {
				return way.current;
			},
			retry,
		};
	}, [retry, target]);
}

export type FilesApi = ReturnType<typeof useFilesApi>;
