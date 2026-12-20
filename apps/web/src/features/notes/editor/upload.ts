// Attachments of a note: `POST /api/notes/:noteId/files` (docs/superpowers/specs/notes-N2-as-built.md). The file is the raw
// body (`application/octet-stream`) with its size in `Content-Length` (the browser sets it for a Blob), the display name
// percent-encoded in `X-File-Name` and the CSRF token in `X-Neo-Csrf`. XHR is used for the upload progress.
import { NOTES_LIMITS, NoteFileInfo } from "@neo/shared";
import { formatBytes } from "@/lib/format";
import { getCsrfToken } from "@/lib/session";

export type UploadFailure =
	| "empty"
	| "too-large"
	| "type"
	| "rate"
	| "storage-down"
	| "no-space"
	| "signed-out"
	| "network"
	| "other";

/** An upload that did not happen. `message` is meant for the person; the document is never touched by a failure. */
export class UploadError extends Error {
	constructor(
		message: string,
		readonly kind: UploadFailure,
		readonly status: number,
	) {
		super(message);
		this.name = "UploadError";
	}
}

export const uploadUrl = (noteId: string) => `/api/notes/${noteId}/files`;

function messageFor(status: number, serverMessage: string | null): UploadError {
	const detail = serverMessage ? ` (${serverMessage})` : "";
	switch (status) {
		case 401:
		case 403:
			return new UploadError(
				"You are signed out; sign in again and retry",
				"signed-out",
				status,
			);
		case 413:
			return new UploadError(
				`The file is larger than ${formatBytes(NOTES_LIMITS.maxFileBytes)}`,
				"too-large",
				status,
			);
		case 415:
			return new UploadError(
				`This type of file is not accepted${detail}`,
				"type",
				status,
			);
		case 429:
			return new UploadError(
				"Too many uploads at once; wait a moment and retry",
				"rate",
				status,
			);
		case 503:
			return new UploadError(
				`The NAS storage is down, so the file was not saved${detail}. Try again when the share is back`,
				"storage-down",
				status,
			);
		case 507:
			return new UploadError(
				"The storage is full, so the file was not saved",
				"no-space",
				status,
			);
		default:
			return new UploadError(
				`The upload failed (${status})${detail}`,
				"other",
				status,
			);
	}
}

/** Why a file is not worth sending, or null. The server checks the same limits again. */
export function uploadProblem(
	file: Pick<File, "name" | "size">,
): UploadError | null {
	if (file.size === 0) {
		return new UploadError(
			`${file.name || "The file"} is empty (or a folder, which cannot be uploaded)`,
			"empty",
			0,
		);
	}
	if (file.size > NOTES_LIMITS.maxFileBytes) {
		return new UploadError(
			`${file.name || "The file"} is larger than ${formatBytes(NOTES_LIMITS.maxFileBytes)}`,
			"too-large",
			0,
		);
	}
	return null;
}

export type UploadOptions = {
	/** 0..100 */
	onProgress?: (percent: number) => void;
	signal?: AbortSignal;
};

/** Sends one file to a note. Resolves with the stored file (`url` is same-origin); rejects with an `UploadError`. */
function sendOne(
	noteId: string,
	file: File,
	options: UploadOptions,
): Promise<NoteFileInfo> {
	const problem = uploadProblem(file);
	if (problem) return Promise.reject(problem);
	return new Promise<NoteFileInfo>((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		xhr.open("POST", uploadUrl(noteId));
		xhr.setRequestHeader("content-type", "application/octet-stream");
		xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
		const token = getCsrfToken();
		if (token) xhr.setRequestHeader("x-neo-csrf", token);
		xhr.upload.onprogress = (event) => {
			if (event.lengthComputable && event.total > 0) {
				options.onProgress?.(Math.round((event.loaded / event.total) * 100));
			}
		};
		xhr.onerror = () =>
			reject(
				new UploadError("The connection broke off", "network", xhr.status),
			);
		xhr.onabort = () =>
			reject(new UploadError("The upload was cancelled", "network", 0));
		xhr.onload = () => {
			let body: unknown = null;
			try {
				body = JSON.parse(xhr.responseText);
			} catch {
				// Not JSON (a proxy's page): the status says enough.
			}
			if (xhr.status >= 200 && xhr.status < 300) {
				const parsed = NoteFileInfo.safeParse(body);
				if (parsed.success) {
					options.onProgress?.(100);
					resolve(parsed.data);
				} else {
					reject(
						new UploadError(
							"The server's answer was not understood",
							"other",
							xhr.status,
						),
					);
				}
				return;
			}
			const serverMessage =
				body && typeof body === "object" && "error" in body
					? String((body as { error: unknown }).error)
					: null;
			reject(messageFor(xhr.status, serverMessage));
		};
		options.signal?.addEventListener("abort", () => xhr.abort(), {
			once: true,
		});
		xhr.send(file);
	});
}

// The server answers 429 beyond four uploads at once, so a paste of many files goes through a small queue.
const MAX_CONCURRENT = 3;
let running = 0;
const waiting: (() => void)[] = [];

const release = () => {
	running -= 1;
	waiting.shift()?.();
};

/** Resolves when a slot is free (the caller then owns it and must `release`). Free slot: the caller starts at once. */
function slot(signal: AbortSignal | undefined): Promise<void> | null {
	if (running < MAX_CONCURRENT) {
		running += 1;
		return null;
	}
	return new Promise<void>((resolve, reject) => {
		const turn = () => {
			signal?.removeEventListener("abort", onAbort);
			running += 1;
			resolve();
		};
		const onAbort = () => {
			const at = waiting.indexOf(turn);
			if (at >= 0) waiting.splice(at, 1);
			reject(new UploadError("The upload was cancelled", "network", 0));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		waiting.push(turn);
	});
}

/**
 * Sends one file to a note. Resolves with the stored file (`url` is same-origin); rejects with an `UploadError`. The request
 * starts at once when fewer than three are running, otherwise as soon as one is done.
 */
export function uploadNoteFile(
	noteId: string,
	file: File,
	options: UploadOptions = {},
): Promise<NoteFileInfo> {
	const problem = uploadProblem(file);
	if (problem) return Promise.reject(problem);
	const run = () => sendOne(noteId, file, options).finally(release);
	const queued = slot(options.signal);
	return queued ? queued.then(run) : run();
}
