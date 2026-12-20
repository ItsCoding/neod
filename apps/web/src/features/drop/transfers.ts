import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { refreshHistory } from "./queries";
import {
	forgetDropUpload,
	resumeDropUpload,
	UploadError,
	type UploadSource,
	uploadToDrop,
} from "./upload-client";

// The uploads this browser has going, kept outside the components so that leaving the page (or the window of the app) does not
// forget them: an upload runs on until it is done, failed or cancelled.

export interface Transfer {
	id: number;
	name: string;
	sent: number;
	total: number;
	state: "uploading" | "done" | "error";
	error?: string;
	/** The upload is still on the server with its bytes: Retry finishes it. */
	retryable?: boolean;
}

let transfers: readonly Transfer[] = [];
let nextId = 0;
const aborts = new Map<number, AbortController>();
/** How to finish a failed transfer that can be retried, and the server's id of its upload. */
const resumes = new Map<
	number,
	{ uploadId: string; source: UploadSource; resume: typeof resumeDropUpload }
>();
const listeners = new Set<() => void>();

const emit = () => {
	for (const listener of listeners) listener();
};
const update = (id: number, patch: Partial<Transfer>) => {
	transfers = transfers.map((t) => (t.id === id ? { ...t, ...patch } : t));
	emit();
};
const drop = (id: number) => {
	transfers = transfers.filter((t) => t.id !== id);
	aborts.delete(id);
	resumes.delete(id);
	emit();
};

/** A finished upload stays on the list for a moment, then goes. */
const DONE_SHOWN_MS = 4000;

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};
const snapshot = () => transfers;

export function useTransfers() {
	const queryClient = useQueryClient();
	const list = useSyncExternalStore(subscribe, snapshot, snapshot);

	/** Runs one attempt of transfer `id` and records how it ended. */
	const follow = useCallback(
		(
			id: number,
			source: UploadSource,
			total: number,
			attempt: (options: {
				signal: AbortSignal;
				onProgress: (sent: number) => void;
			}) => Promise<unknown>,
			resume: typeof resumeDropUpload,
		): Promise<boolean> => {
			const controller = new AbortController();
			aborts.set(id, controller);
			resumes.delete(id);
			return attempt({
				signal: controller.signal,
				onProgress: (sent) => update(id, { sent }),
			}).then(
				() => {
					update(id, { state: "done", sent: total });
					refreshHistory(queryClient);
					setTimeout(() => drop(id), DONE_SHOWN_MS);
					return true;
				},
				(error: unknown) => {
					if (controller.signal.aborted) {
						drop(id);
						return false;
					}
					const uploadId =
						error instanceof UploadError ? error.uploadId : undefined;
					if (uploadId) resumes.set(id, { uploadId, source, resume });
					update(id, {
						state: "error",
						error: error instanceof Error ? error.message : "The upload failed",
						retryable: uploadId !== undefined,
					});
					return false;
				},
			);
		},
		[queryClient],
	);

	const start = useCallback(
		(
			source: UploadSource,
			run: typeof uploadToDrop = uploadToDrop,
			resume: typeof resumeDropUpload = resumeDropUpload,
		): Promise<boolean> => {
			const id = ++nextId;
			const total =
				source.kind === "folder"
					? source.files.reduce((n, f) => n + f.file.size, 0)
					: source.blob.size;
			transfers = [
				...transfers,
				{ id, name: source.name, sent: 0, total, state: "uploading" },
			];
			emit();
			return follow(
				id,
				source,
				total,
				(options) => run(source, options),
				resume,
			);
		},
		[follow],
	);

	/** Finishes a transfer that failed but whose upload is still on the server (what arrived is not sent again). */
	const retry = useCallback(
		(id: number): Promise<boolean> => {
			const pending = resumes.get(id);
			const transfer = transfers.find((t) => t.id === id);
			if (!pending || !transfer) return Promise.resolve(false);
			update(id, { state: "uploading", error: undefined, retryable: false });
			return follow(
				id,
				pending.source,
				transfer.total,
				(options) => pending.resume(pending.uploadId, pending.source, options),
				pending.resume,
			);
		},
		[follow],
	);

	const cancel = useCallback((id: number) => {
		aborts.get(id)?.abort();
		drop(id);
	}, []);
	/** Takes a finished or failed transfer off the list; one Retry could still finish is forgotten on the server too. */
	const dismiss = useCallback((id: number) => {
		const pending = resumes.get(id);
		if (pending) forgetDropUpload(pending.uploadId);
		drop(id);
	}, []);
	return { transfers: list, start, retry, cancel, dismiss };
}

/** Forgets every transfer (tests). */
export function resetTransfers() {
	for (const controller of aborts.values()) controller.abort();
	aborts.clear();
	resumes.clear();
	transfers = [];
	emit();
}
