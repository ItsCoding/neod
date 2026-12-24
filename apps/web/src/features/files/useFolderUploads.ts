import { useCallback, useEffect, useRef, useState } from "react";
import { useFilesApi } from "./client";
import type { FolderPlan, PlanResult } from "./folder-plan";
import {
	FolderUploadError,
	inspect,
	type Made,
	rollback,
	type SendInput,
	uploadFolder,
} from "./folder-upload";

export type FolderState =
	/** Waiting for the folders before it. */
	| "queued"
	| "checking"
	/** Some files are taken: waiting for "Replace" or "Skip". */
	| "exists"
	| "uploading"
	| "done"
	| "error"
	| "cancelled";

export interface FolderUploadItem {
	id: number;
	/** The folder it goes into. */
	dir: string;
	name: string;
	state: FolderState;
	files: number;
	dirs: number;
	bytes: number;
	/** Files in place (or left alone), and the bytes sent so far. */
	doneFiles: number;
	loaded: number;
	/** When the bytes started to go (the speed and the time left come from it). */
	startedAt?: number;
	/** Files whose name is taken in the destination. */
	conflicts: number;
	skipped: number;
	error?: string;
	/** After a failure: what is on the host from this upload, and can be removed. */
	removable?: number;
	/** After a cancel or a removal: what the clean-up did. */
	note?: string;
	/** `api.refusals()` when it was queued: a saved server that refused since is not tried again by itself. */
	since?: number;
	/** Not uploaded because the saved server refused; `error` is what it said. */
	stopped?: boolean;
}

let nextId = 1;
/** The screen is updated at most this often while files go up. */
const PAINT_MS = 120;

/**
 * The folders that go up from this view, one at a time (each uses two transfers, and a file upload next to it two more: the
 * server takes four). A folder is looked at first (what is there already), asks Replace or Skip once for the whole folder,
 * then makes its folders and sends its files. A cancel takes away what it made; after a failure it is the person's choice.
 */
export function useFolderUploads(options: {
	onSettled?: (dir: string) => void;
}) {
	const api = useFilesApi();
	const [items, setItems] = useState<FolderUploadItem[]>([]);
	const plans = useRef(new Map<number, FolderPlan>());
	const made = useRef(new Map<number, Made>());
	const controllers = useRef(new Map<number, AbortController>());
	const decisions = useRef(new Map<number, (replace: boolean) => void>());
	const started = useRef(new Set<number>());
	const settled = useRef(options.onSettled);
	settled.current = options.onSettled;
	const pending = useRef(new Map<number, Partial<FolderUploadItem>>());
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const flush = useCallback(() => {
		timer.current = null;
		const changes = new Map(pending.current);
		pending.current.clear();
		if (changes.size === 0) return;
		setItems((all) =>
			all.map((item) => {
				const change = changes.get(item.id);
				return change ? { ...item, ...change } : item;
			}),
		);
	}, []);
	/** A change now (`urgent`) or with the next paint: progress comes in by the hundred. */
	const patch = useCallback(
		(id: number, change: Partial<FolderUploadItem>, urgent = true) => {
			pending.current.set(id, { ...pending.current.get(id), ...change });
			if (urgent) {
				if (timer.current) clearTimeout(timer.current);
				flush();
			} else timer.current ??= setTimeout(flush, PAINT_MS);
		},
		[flush],
	);

	const send = useCallback(
		async (input: SendInput) => {
			await api.upload({
				dir: input.dir,
				name: input.name,
				overwrite: input.overwrite,
				file: input.file,
				signal: input.signal,
				onProgress: input.onProgress,
			});
		},
		[api],
	);

	const run = useCallback(
		async (item: FolderUploadItem) => {
			const plan = plans.current.get(item.id) as FolderPlan;
			const controller = new AbortController();
			controllers.current.set(item.id, controller);
			patch(item.id, { state: "checking" });
			let replace = false;
			try {
				const found = await inspect(item.dir, plan, api);
				if (found.clash) {
					patch(item.id, { state: "error", error: found.clash });
					return;
				}
				if (found.files.size > 0) {
					patch(item.id, { state: "exists", conflicts: found.files.size });
					replace = await new Promise<boolean>((resolve, reject) => {
						decisions.current.set(item.id, resolve);
						controller.signal.addEventListener(
							"abort",
							() => reject(new Error("Cancelled")),
							{ once: true },
						);
					});
					decisions.current.delete(item.id);
				}
				patch(item.id, {
					state: "uploading",
					doneFiles: 0,
					loaded: 0,
					startedAt: Date.now(),
				});
				const result = await uploadFolder({
					dest: item.dir,
					plan,
					inspection: found,
					replace,
					api,
					send,
					signal: controller.signal,
					onProgress: (progress) =>
						patch(
							item.id,
							{ doneFiles: progress.files, loaded: progress.bytes },
							false,
						),
				});
				made.current.set(item.id, result);
				patch(item.id, {
					state: "done",
					doneFiles: plan.files,
					loaded: plan.bytes,
					skipped: result.skipped,
				});
			} catch (error) {
				decisions.current.delete(item.id);
				const partial =
					error instanceof FolderUploadError ? error.made : undefined;
				if (partial) made.current.set(item.id, partial);
				const cancelled =
					controller.signal.aborted ||
					(error instanceof FolderUploadError && error.aborted);
				if (cancelled) {
					// A cancel takes away what this upload made.
					const outcome = partial
						? await rollback(partial, api).catch(() => null)
						: { removed: 0, left: [] as string[] };
					made.current.delete(item.id);
					patch(item.id, {
						state: "cancelled",
						note: outcome
							? outcome.left.length === 0
								? outcome.removed === 0
									? "Cancelled; nothing was made."
									: `Cancelled; ${outcome.removed} ${outcome.removed === 1 ? "item" : "items"} removed again.`
								: `Cancelled; ${outcome.left.length} ${outcome.left.length === 1 ? "item" : "items"} could not be removed (${outcome.left[0]}).`
							: "Cancelled; what was made could not be removed.",
					});
				} else {
					const left = partial ? partial.files.length + partial.dirs.length : 0;
					patch(item.id, {
						state: "error",
						stopped: api.refusedSince(item.since ?? 0) !== undefined,
						error: error instanceof Error ? error.message : "The upload failed",
						removable: left,
					});
				}
			} finally {
				controllers.current.delete(item.id);
				settled.current?.(item.dir);
			}
		},
		[api, patch, send],
	);

	// Starts the next queued folder when none is on its way (or waiting for an answer).
	useEffect(() => {
		const busy = items.some(
			(i) =>
				i.state === "checking" ||
				i.state === "uploading" ||
				i.state === "exists",
		);
		if (busy) return;
		const next = items.find(
			(i) => i.state === "queued" && !started.current.has(i.id),
		);
		if (!next) return;
		const refusal = api.refusedSince(next.since ?? 0);
		if (refusal !== undefined) {
			patch(next.id, { state: "error", stopped: true, error: refusal });
			return;
		}
		started.current.add(next.id);
		void run(next).finally(() => started.current.delete(next.id));
	}, [items, run, api, patch]);

	useEffect(
		() => () => {
			for (const controller of controllers.current.values()) controller.abort();
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);

	const add = useCallback(
		(results: readonly PlanResult[], dir: string) => {
			const since = api.refusals();
			const fresh: FolderUploadItem[] = results.map((result) => {
				if (!result.ok) {
					return {
						since,
						id: nextId++,
						dir,
						name: result.name,
						state: "error",
						files: 0,
						dirs: 0,
						bytes: 0,
						doneFiles: 0,
						loaded: 0,
						conflicts: 0,
						skipped: 0,
						error: result.error,
					};
				}
				const id = nextId++;
				plans.current.set(id, result.plan);
				return {
					since,
					id,
					dir,
					name: result.plan.name,
					state: "queued",
					files: result.plan.files,
					dirs: result.plan.dirs,
					bytes: result.plan.bytes,
					doneFiles: 0,
					loaded: 0,
					conflicts: 0,
					skipped: 0,
				};
			});
			setItems((all) => [...all, ...fresh]);
		},
		[api],
	);

	return {
		items,
		add,
		/** "Try again" after a saved server refused: the folders it held back. */
		retryStopped: () => {
			for (const item of items)
				if (item.stopped)
					patch(item.id, {
						state: "queued",
						stopped: false,
						error: undefined,
						removable: undefined,
						since: api.refusals(),
					});
		},
		/** The answer to "some files exist": replace them, or leave them. */
		decide: useCallback(
			(id: number, replace: boolean) => decisions.current.get(id)?.(replace),
			[],
		),
		/** Breaks off what is on its way (the host removes its half file) and takes away what was made. */
		cancel: useCallback(
			(id: number) => {
				const controller = controllers.current.get(id);
				if (controller) controller.abort();
				else {
					plans.current.delete(id);
					patch(id, { state: "cancelled", note: "Cancelled." });
				}
			},
			[patch],
		),
		/** After a failure: removes what this upload made (new files and new folders; replaced files stay as they are now). */
		undo: useCallback(
			async (id: number) => {
				const partial = made.current.get(id);
				if (!partial) return;
				patch(id, { removable: undefined, note: "Removing…" });
				const outcome = await rollback(partial, api).catch(() => null);
				made.current.delete(id);
				patch(id, {
					state: "cancelled",
					error: undefined,
					note: outcome
						? outcome.left.length === 0
							? `${outcome.removed} ${outcome.removed === 1 ? "item" : "items"} removed again.`
							: `${outcome.removed} removed; ${outcome.left.length} could not be (${outcome.left[0]}).`
						: "What was made could not be removed.",
				});
				settled.current?.(items.find((i) => i.id === id)?.dir ?? "/");
			},
			[api, items, patch],
		),
		dismiss: useCallback((id: number) => {
			plans.current.delete(id);
			made.current.delete(id);
			setItems((all) => all.filter((i) => i.id !== id));
		}, []),
		clearFinished: useCallback(
			() =>
				setItems((all) =>
					all.filter(
						(i) =>
							i.state === "queued" ||
							i.state === "checking" ||
							i.state === "exists" ||
							i.state === "uploading",
					),
				),
			[],
		),
	};
}

export type FolderUploads = ReturnType<typeof useFolderUploads>;
