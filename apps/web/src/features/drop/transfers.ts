import type { DropItemView } from "@neo/shared";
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
	/** The same upload can be finished (a card may also start one anew, which `retryable` covers). */
	resumable?: boolean;
	/**
	 * Put in on Drop's own page, where the card that asks who it is for shows it: not listed with the other uploads, and
	 * it stays until the card is closed. Try again starts it anew when nothing of it is left on the server.
	 */
	card?: boolean;
	/** A folder is uploaded. */
	folder?: boolean;
	/** The server's id of the upload, once it has one. */
	uploadId?: string;
	/** What the upload made. */
	item?: DropItemView;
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
/** What a card's upload sends, to start it anew. */
const cardSources = new Map<number, UploadSource>();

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
	cardSources.delete(id);
	emit();
};

/** A finished upload stays on the list for a moment, then goes. */
const DONE_SHOWN_MS = 4000;

export const subscribeTransfers = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};
export const transfersNow = () => transfers;

export function useTransfers() {
	const queryClient = useQueryClient();
	const list = useSyncExternalStore(
		subscribeTransfers,
		transfersNow,
		transfersNow,
	);

	/** Runs one attempt of transfer `id` and records how it ended. */
	const follow = useCallback(
		(
			id: number,
			source: UploadSource,
			total: number,
			attempt: (options: {
				signal: AbortSignal;
				onProgress: (sent: number) => void;
				onBegun: (uploadId: string) => void;
			}) => Promise<unknown>,
			resume: typeof resumeDropUpload,
		): Promise<boolean> => {
			const controller = new AbortController();
			aborts.set(id, controller);
			resumes.delete(id);
			return attempt({
				signal: controller.signal,
				onProgress: (sent) => update(id, { sent }),
				onBegun: (uploadId) => update(id, { uploadId }),
			}).then(
				(made) => {
					update(id, {
						state: "done",
						sent: total,
						item: made as DropItemView,
					});
					refreshHistory(queryClient);
					if (!cardSources.has(id)) setTimeout(() => drop(id), DONE_SHOWN_MS);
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
						retryable: uploadId !== undefined || cardSources.has(id),
						resumable: uploadId !== undefined,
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
			/** For the card: told the id of the transfer at once. */
			card?: (id: number) => void,
		): Promise<boolean> => {
			const id = ++nextId;
			const total =
				source.kind === "folder"
					? source.files.reduce((n, f) => n + f.file.size, 0)
					: source.blob.size;
			transfers = [
				...transfers,
				{
					id,
					name: source.name,
					sent: 0,
					total,
					state: "uploading",
					...(card ? { card: true } : {}),
					...(source.kind === "folder" ? { folder: true } : {}),
				},
			];
			if (card) cardSources.set(id, source);
			card?.(id);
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
			const anew = cardSources.get(id);
			if (!transfer || (!pending && !anew)) return Promise.resolve(false);
			update(id, {
				state: "uploading",
				error: undefined,
				retryable: false,
				...(pending ? {} : { sent: 0, uploadId: undefined }),
			});
			if (!pending) {
				return follow(
					id,
					anew as UploadSource,
					transfer.total,
					(options) => uploadToDrop(anew as UploadSource, options),
					resumeDropUpload,
				);
			}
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

/** The card has moved on but still waits for this upload: it is listed with the others from now on. */
export function showInList(id: number): void {
	update(id, { card: false });
}

/** The card is done with this upload: a finished one goes, any other carries on in the list like every upload. */
export function letGo(id: number): void {
	const transfer = transfers.find((t) => t.id === id);
	if (!transfer) return;
	cardSources.delete(id);
	if (transfer.state === "done") {
		drop(id);
		return;
	}
	update(id, {
		card: false,
		retryable: transfer.state === "error" ? resumes.has(id) : undefined,
	});
}

/** Forgets every transfer (tests). */
export function resetTransfers() {
	for (const controller of aborts.values()) controller.abort();
	aborts.clear();
	resumes.clear();
	cardSources.clear();
	transfers = [];
	emit();
}
