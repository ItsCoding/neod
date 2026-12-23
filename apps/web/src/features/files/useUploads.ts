import { FileName } from "@neo/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { neoCode } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import { useFilesApi } from "./client";
import { joinPath } from "./paths";
import { sendUpload, UploadError } from "./upload";

export type UploadState =
	| "queued"
	| "checking"
	| "uploading"
	| "done"
	| "error"
	/** The name is taken: waiting for "Replace" or "Skip". */
	| "exists"
	| "cancelled";

export interface UploadItem {
	id: number;
	dir: string;
	name: string;
	file: File;
	state: UploadState;
	loaded: number;
	/** When the bytes started to go (the speed and the time left come from it). */
	startedAt?: number;
	error?: string;
}

/** Files that go up at the same time; the server takes four transfers in all. */
const PARALLEL = 2;
let nextId = 1;

/**
 * The upload queue of a folder view: checks whether the name is taken (and asks), streams the file, and reports.
 * `onSettled(dir)` runs after a file landed, so the view can list the folder again.
 */
export function useUploads(options: {
	maxBytes?: number;
	onSettled?: (dir: string) => void;
	/** A file landed (once per file): `name` in `dir`. The browser asks about extracting a `.zip` here. */
	onDone?: (upload: { dir: string; name: string }) => void;
}) {
	const api = useFilesApi();
	const [items, setItems] = useState<UploadItem[]>([]);
	const controllers = useRef(new Map<number, AbortController>());
	const started = useRef(new Set<number>());
	const overwrites = useRef(new Set<number>());
	const settled = useRef(options.onSettled);
	settled.current = options.onSettled;
	const landed = useRef(options.onDone);
	landed.current = options.onDone;

	const patch = useCallback((id: number, change: Partial<UploadItem>) => {
		setItems((all) =>
			all.map((item) => (item.id === id ? { ...item, ...change } : item)),
		);
	}, []);

	const run = useCallback(
		async (item: UploadItem) => {
			const overwrite = overwrites.current.has(item.id);
			const path = joinPath(item.dir, item.name);
			if (!overwrite) {
				patch(item.id, { state: "checking" });
				try {
					await api.stat(path);
					patch(item.id, { state: "exists" });
					return;
				} catch (error) {
					if (neoCode(error) !== "NOT_FOUND") {
						patch(item.id, {
							state: "error",
							error:
								error instanceof Error
									? error.message
									: "Could not check the name",
						});
						return;
					}
				}
			}
			const controller = new AbortController();
			controllers.current.set(item.id, controller);
			patch(item.id, { state: "uploading", loaded: 0, startedAt: Date.now() });
			const send = () =>
				sendUpload({
					dir: item.dir,
					name: item.name,
					overwrite,
					file: item.file,
					where: api.where,
					signal: controller.signal,
					onProgress: (loaded) => patch(item.id, { loaded }),
				});
			try {
				await send();
				patch(item.id, { state: "done", loaded: item.file.size });
				settled.current?.(item.dir);
				landed.current?.({ dir: item.dir, name: item.name });
			} catch (error) {
				if (error instanceof UploadError && error.code === "ABORTED") {
					patch(item.id, { state: "cancelled" });
				} else if (error instanceof UploadError && error.code === "EXISTS") {
					patch(item.id, { state: "exists" });
				} else {
					patch(item.id, {
						state: "error",
						error: error instanceof Error ? error.message : "The upload failed",
					});
				}
			} finally {
				controllers.current.delete(item.id);
			}
		},
		[api, patch],
	);

	// Starts queued files while fewer than PARALLEL are on their way.
	useEffect(() => {
		let active = items.filter(
			(i) => i.state === "checking" || i.state === "uploading",
		).length;
		for (const item of items) {
			if (active >= PARALLEL) break;
			if (item.state !== "queued" || started.current.has(item.id)) continue;
			started.current.add(item.id);
			active += 1;
			void run(item).finally(() => started.current.delete(item.id));
		}
	}, [items, run]);

	useEffect(
		() => () => {
			for (const controller of controllers.current.values()) controller.abort();
		},
		[],
	);

	const add = useCallback(
		(files: File[], dir: string) => {
			const fresh: UploadItem[] = files.map((file) => {
				const item: UploadItem = {
					id: nextId++,
					dir,
					name: file.name,
					file,
					state: "queued",
					loaded: 0,
				};
				if (!FileName.safeParse(file.name).success) {
					return {
						...item,
						state: "error",
						error: `That name cannot be used on ${api.serverName ?? "the host"}`,
					};
				}
				if (options.maxBytes !== undefined && file.size > options.maxBytes) {
					return {
						...item,
						state: "error",
						error: `Larger than the upload limit (${formatBytes(options.maxBytes)})`,
					};
				}
				return item;
			});
			setItems((all) => [...all, ...fresh]);
		},
		[options.maxBytes, api.serverName],
	);

	const restart = useCallback(
		(id: number, overwrite: boolean) => {
			if (overwrite) overwrites.current.add(id);
			else overwrites.current.delete(id);
			patch(id, { state: "queued", loaded: 0, error: undefined });
		},
		[patch],
	);

	return {
		items,
		add,
		/** Stops a transfer (the host removes the partial file) or drops a queued one. */
		cancel: useCallback(
			(id: number) => {
				const controller = controllers.current.get(id);
				if (controller) controller.abort();
				else patch(id, { state: "cancelled" });
			},
			[patch],
		),
		replace: useCallback((id: number) => restart(id, true), [restart]),
		retry: useCallback(
			(id: number) => restart(id, overwrites.current.has(id)),
			[restart],
		),
		skip: useCallback(
			(id: number) => patch(id, { state: "cancelled" }),
			[patch],
		),
		dismiss: useCallback(
			(id: number) => setItems((all) => all.filter((i) => i.id !== id)),
			[],
		),
		clearFinished: useCallback(
			() =>
				setItems((all) =>
					all.filter(
						(i) =>
							i.state === "queued" ||
							i.state === "checking" ||
							i.state === "uploading" ||
							i.state === "exists",
					),
				),
			[],
		),
	};
}

export type Uploads = ReturnType<typeof useUploads>;
