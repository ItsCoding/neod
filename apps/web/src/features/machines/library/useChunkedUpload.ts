import { ISO_UPLOAD } from "@neo/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "@/lib/errors";
import { getCsrfToken } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";

export type UploadState =
	"idle" | "uploading" | "paused" | "finishing" | "done" | "failed";

export type UploadProgress = {
	sentBytes: number;
	totalBytes: number;
	state: UploadState;
	error: string | null;
	/** The job that copies the upload into the library, once the upload is finished. */
	jobId: string | null;
};

const IDLE: UploadProgress = {
	sentBytes: 0,
	totalBytes: 0,
	state: "idle",
	error: null,
	jobId: null,
};

/** Waits before a retry of a chunk after a network error: 1, 2, 5, 10 s. */
const RETRY_MS = [1000, 2000, 5000, 10000];

const SESSION_KEY = "neo.iso-uploads";

type Remembered = {
	uploadId: string;
	name: string;
	size: number;
	lastModified: number;
	chunkBytes: number;
	/** The box the upload goes to; none means this server. */
	box?: string;
};

/** Open uploads of this browser tab, so a reload can continue them with the same file. */
function remembered(): Remembered[] {
	try {
		return JSON.parse(
			sessionStorage.getItem(SESSION_KEY) ?? "[]",
		) as Remembered[];
	} catch {
		return [];
	}
}

function writeRemembered(list: Remembered[]) {
	try {
		sessionStorage.setItem(SESSION_KEY, JSON.stringify(list));
	} catch {
		// Storage is full or blocked: the upload still works, it just cannot resume after a reload.
	}
}

const forget = (uploadId: string) =>
	writeRemembered(remembered().filter((r) => r.uploadId !== uploadId));

type Attempt =
	| { kind: "ok"; received: number }
	| { kind: "resume"; receivedBytes: number }
	| { kind: "fail"; error: string };

const fail = (error: string): Attempt => ({ kind: "fail", error });

/**
 * One chunk, `PUT /upload/iso/<uploadId>` with the offset in `x-neo-offset`. A network error retries the same chunk
 * after the back-off; 409 says where the server is (the caller resumes there); 413, 404 and 401/403 end the upload.
 */
async function sendChunk(
	uploadId: string,
	offset: number,
	body: Blob,
	retryDelays: readonly number[],
): Promise<Attempt> {
	for (let attempt = 0; ; attempt += 1) {
		const csrf = getCsrfToken();
		let response: Response;
		try {
			response = await fetch(`${ISO_UPLOAD.PATH}${uploadId}`, {
				method: "PUT",
				credentials: "same-origin",
				headers: {
					"content-type": "application/octet-stream",
					[ISO_UPLOAD.OFFSET_HEADER]: String(offset),
					...(csrf ? { "x-neo-csrf": csrf } : {}),
				},
				body,
			});
		} catch {
			const delay = retryDelays[attempt];
			if (delay === undefined) {
				return fail(
					"The connection dropped. Resume the upload when the host is reachable.",
				);
			}
			await new Promise((resolve) => setTimeout(resolve, delay));
			continue;
		}
		if (response.status === 204) {
			const received = Number(response.headers.get("x-neo-received"));
			return {
				kind: "ok",
				received: Number.isFinite(received) ? received : offset + body.size,
			};
		}
		if (response.status === 409) {
			const json = (await response.json().catch(() => ({}))) as {
				receivedBytes?: number;
			};
			return { kind: "resume", receivedBytes: json.receivedBytes ?? offset };
		}
		if (response.status === 413)
			return fail("The file is larger than the size declared at the start.");
		if (response.status === 404)
			return fail("The upload expired. Start it again.");
		if (response.status === 401 || response.status === 403) {
			return fail("Your session expired. Sign in again and resume the upload.");
		}
		return fail(`The upload stopped with status ${response.status}.`);
	}
}

type Controller = {
	uploadId: string;
	cancelled: boolean;
	pauseRequested: boolean;
	wake: (() => void) | null;
};

const messageOf = (error: unknown) =>
	errorText(error, "The upload stopped. Try again.");

/**
 * Uploads an ISO in chunks of the server's size (`iso.upload.begin` gives `chunkBytes`), one at a time. A file with
 * an open upload in this tab resumes where the server says it stopped. `pause` stops after the current chunk.
 * Unmounting stops the sending but keeps the upload open for a later resume; `abort` deletes it on the server.
 */
export function useChunkedUpload(
	options: { retryDelaysMs?: readonly number[] } = {},
) {
	const retryDelays = options.retryDelaysMs ?? RETRY_MS;
	const [progress, setProgress] = useState<UploadProgress>(IDLE);
	const current = useRef<Controller | null>(null);

	const update = useCallback((patch: Partial<UploadProgress>) => {
		setProgress((p) => ({ ...p, ...patch }));
	}, []);

	const run = useCallback(
		async (ctl: Controller, file: File, chunkBytes: number, from: number) => {
			let offset = from;
			update({ sentBytes: offset });
			while (offset < file.size) {
				if (ctl.pauseRequested) {
					await new Promise<void>((resolve) => {
						ctl.wake = resolve;
					});
					ctl.wake = null;
				}
				if (ctl.cancelled) return;
				const chunk = file.slice(
					offset,
					Math.min(file.size, offset + chunkBytes),
				);
				const attempt = await sendChunk(
					ctl.uploadId,
					offset,
					chunk,
					retryDelays,
				);
				if (ctl.cancelled) return;
				if (attempt.kind === "fail") {
					current.current = null;
					update({ state: "failed", error: attempt.error });
					return;
				}
				offset =
					attempt.kind === "ok" ? attempt.received : attempt.receivedBytes;
				update({ sentBytes: offset });
			}
			update({ state: "finishing" });
			try {
				const { jobId } = await trpcClient.iso.upload.finish.mutate({
					uploadId: ctl.uploadId,
				});
				forget(ctl.uploadId);
				update({ state: "done", jobId });
			} catch (error) {
				update({ state: "failed", error: messageOf(error) });
			} finally {
				current.current = null;
			}
		},
		[retryDelays, update],
	);

	const start = useCallback(
		async (file: File, name: string, box?: string) => {
			if (current.current) return;
			update({ ...IDLE, state: "uploading", totalBytes: file.size });
			const saved = remembered().find(
				(r) =>
					r.name === name &&
					r.box === box &&
					r.size === file.size &&
					r.lastModified === file.lastModified,
			);
			let uploadId: string;
			let chunkBytes: number;
			let offset = 0;
			try {
				if (saved) {
					uploadId = saved.uploadId;
					chunkBytes = saved.chunkBytes;
					offset = (await trpcClient.iso.upload.status.query({ uploadId }))
						.receivedBytes;
				} else {
					const begun = await trpcClient.iso.upload.begin.mutate({
						name,
						sizeBytes: file.size,
						...(box ? { box } : {}),
					});
					uploadId = begun.uploadId;
					chunkBytes = begun.chunkBytes;
					writeRemembered([
						...remembered(),
						{
							uploadId,
							name,
							size: file.size,
							lastModified: file.lastModified,
							chunkBytes,
							...(box ? { box } : {}),
						},
					]);
				}
			} catch (error) {
				update({ state: "failed", error: messageOf(error) });
				return;
			}
			const ctl: Controller = {
				uploadId,
				cancelled: false,
				pauseRequested: false,
				wake: null,
			};
			current.current = ctl;
			void run(ctl, file, chunkBytes, offset);
		},
		[run, update],
	);

	const pause = useCallback(() => {
		const ctl = current.current;
		if (!ctl) return;
		ctl.pauseRequested = true;
		update({ state: "paused" });
	}, [update]);

	const resume = useCallback(() => {
		const ctl = current.current;
		if (!ctl) return;
		ctl.pauseRequested = false;
		ctl.wake?.();
		update({ state: "uploading" });
	}, [update]);

	const abort = useCallback(() => {
		const ctl = current.current;
		current.current = null;
		if (ctl) {
			ctl.cancelled = true;
			ctl.wake?.();
			forget(ctl.uploadId);
			trpcClient.iso.upload.abort
				.mutate({ uploadId: ctl.uploadId })
				.catch(() => {});
		}
		setProgress(IDLE);
	}, []);

	// Leaving the page stops the sending only: the server keeps the upload, the tab can resume it.
	useEffect(
		() => () => {
			const ctl = current.current;
			if (ctl) {
				ctl.cancelled = true;
				ctl.wake?.();
				current.current = null;
			}
		},
		[],
	);

	return { start, pause, resume, abort, progress };
}
