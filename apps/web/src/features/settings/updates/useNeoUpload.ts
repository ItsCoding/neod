import { NEO_UPDATE } from "@neo/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { getCsrfToken } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";

export type NeoUploadPhase =
	"idle" | "uploading" | "checking" | "done" | "failed";

export type NeoUploadProgress = {
	phase: NeoUploadPhase;
	sentBytes: number;
	totalBytes: number;
	error: string | null;
};

const IDLE: NeoUploadProgress = {
	phase: "idle",
	sentBytes: 0,
	totalBytes: 0,
	error: null,
};

/** Waits before a retry of a chunk after a network error: 1, 2, 5, 10 s. */
const RETRY_MS = [1000, 2000, 5000, 10000];

type Attempt =
	| { kind: "ok"; received: number }
	| { kind: "resume"; receivedBytes: number }
	| { kind: "fail"; error: string };

const fail = (error: string): Attempt => ({ kind: "fail", error });

/** One chunk, `PUT /upload/neo-update/<uploadId>` with the offset in `x-neo-offset` (same protocol as the ISO upload). */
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
			response = await fetch(`${NEO_UPDATE.PATH}${uploadId}`, {
				method: "PUT",
				credentials: "same-origin",
				headers: {
					"content-type": "application/octet-stream",
					[NEO_UPDATE.OFFSET_HEADER]: String(offset),
					...(csrf ? { "x-neo-csrf": csrf } : {}),
				},
				body,
			});
		} catch {
			const delay = retryDelays[attempt];
			if (delay === undefined)
				return fail("The connection dropped. Pick the same file to continue.");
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
		if (response.status === 401 || response.status === 403)
			return fail("Your session expired. Sign in again and pick the file.");
		return fail(`The upload stopped with status ${response.status}.`);
	}
}

const messageOf = (error: unknown) =>
	errorText(error, "The upload stopped. Try again.");

/**
 * Uploads a release tarball to neo in chunks (`neoUpdate.upload.begin`, then `PUT /upload/neo-update/<id>`, then
 * `neoUpdate.upload.finish` with the manifest and signature text, which makes the server check and preview it). The texts are checked for
 * being there before anything is sent. Given `resume` (the upload the server still holds, same
 * file name and size) it continues from what the server has. Leaving the page stops the sending, not the upload.
 */
export function useNeoUpload(options: {
	onFinished: () => void;
	retryDelaysMs?: readonly number[];
}) {
	const retryDelays = options.retryDelaysMs ?? RETRY_MS;
	const retryAfterConfirm = useRetryAfterConfirm();
	const [progress, setProgress] = useState<NeoUploadProgress>(IDLE);
	const cancelled = useRef(false);
	const running = useRef(false);
	const onFinished = useRef(options.onFinished);
	onFinished.current = options.onFinished;

	useKeepMounted(
		progress.phase === "uploading" || progress.phase === "checking",
	);

	const update = useCallback((patch: Partial<NeoUploadProgress>) => {
		setProgress((p) => ({ ...p, ...patch }));
	}, []);

	const start = useCallback(
		async (
			file: File,
			manifest: string,
			signature: string,
			resume?: { uploadId: string; receivedBytes: number },
		) => {
			if (running.current) return;
			if (manifest.trim() === "" || signature.trim() === "") {
				setProgress({
					...IDLE,
					phase: "failed",
					error:
						"Pick the release manifest and its signature as well as the tarball.",
				});
				return;
			}
			running.current = true;
			cancelled.current = false;
			setProgress({ ...IDLE, phase: "uploading", totalBytes: file.size });
			try {
				let uploadId: string;
				let chunkBytes: number = NEO_UPDATE.CHUNK_BYTES;
				let offset = 0;
				if (resume) {
					uploadId = resume.uploadId;
					offset = (
						await trpcClient.neoUpdate.upload.status.query({ uploadId })
					).receivedBytes;
				} else {
					const begun = await retryAfterConfirm(() =>
						trpcClient.neoUpdate.upload.begin.mutate({
							fileName: file.name,
							sizeBytes: file.size,
						}),
					);
					uploadId = begun.uploadId;
					chunkBytes = begun.chunkBytes;
				}
				update({ sentBytes: offset });
				while (offset < file.size) {
					if (cancelled.current) return;
					const chunk = file.slice(
						offset,
						Math.min(file.size, offset + chunkBytes),
					);
					const attempt = await sendChunk(uploadId, offset, chunk, retryDelays);
					if (cancelled.current) return;
					if (attempt.kind === "fail") {
						update({ phase: "failed", error: attempt.error });
						return;
					}
					offset =
						attempt.kind === "ok" ? attempt.received : attempt.receivedBytes;
					update({ sentBytes: offset });
				}
				update({ phase: "checking" });
				await trpcClient.neoUpdate.upload.finish.mutate({
					uploadId,
					manifest,
					signature,
				});
				update({ phase: "done" });
				onFinished.current();
			} catch (error) {
				update({ phase: "failed", error: messageOf(error) });
			} finally {
				running.current = false;
			}
		},
		[retryAfterConfirm, retryDelays, update],
	);

	const reset = useCallback(() => {
		cancelled.current = true;
		running.current = false;
		setProgress(IDLE);
	}, []);

	// Leaving the page stops the sending only: the server keeps the upload, and the card offers to continue it.
	useEffect(
		() => () => {
			cancelled.current = true;
		},
		[],
	);

	return { start, reset, progress };
}
