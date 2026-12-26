import {
	MEMORY_IMPORT_OFFSET_HEADER,
	MEMORY_IMPORT_PART_BYTES,
	MEMORY_IMPORT_PATH,
	MEMORY_IMPORT_TOTAL_HEADER,
	MemoryImportReceived,
} from "@neo/shared";
import { useSyncExternalStore } from "react";
import { getCsrfToken } from "@/lib/session";

// Sending the export ZIP in parts. Kept outside the page, so that going to another screen does not end it; the file's name
// is shown from memory only and stored nowhere.

export interface ChatUpload {
	name: string;
	size: number;
	sent: number;
	/** Why it ended before the end; absent while it goes on. */
	error?: string;
}

let state: ChatUpload | null = null;
let stopped: AbortController | null = null;
const listeners = new Set<() => void>();
const set = (next: ChatUpload | null) => {
	state = next;
	for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};
export const useChatUpload = () => useSyncExternalStore(subscribe, () => state);

export function resetChatUpload(): void {
	stopped?.abort();
	stopped = null;
	set(null);
}

/** Waits before a part is sent again after a network error. neod ends an upload after 60 s without a byte. */
const RETRY_MS = [1000, 2000, 5000, 10_000];

const said = async (response: Response) => {
	const body = (await response.json().catch(() => ({}))) as {
		error?: unknown;
		received?: unknown;
	};
	return body;
};

/** Sends the file; `started` once neod has the first part, so the screen reads its state. */
export async function uploadChats(
	file: File,
	started: () => void,
): Promise<void> {
	resetChatUpload();
	const abort = new AbortController();
	stopped = abort;
	const upload: ChatUpload = { name: file.name, size: file.size, sent: 0 };
	set(upload);
	const fail = (error: string) => {
		if (!abort.signal.aborted) set({ ...upload, error });
	};
	let id = "";
	let offset = 0;
	let attempt = 0;
	while (!abort.signal.aborted) {
		const token = getCsrfToken();
		let response: Response;
		try {
			response = await fetch(
				id ? `${MEMORY_IMPORT_PATH}/${id}` : MEMORY_IMPORT_PATH,
				{
					method: "PUT",
					credentials: "same-origin",
					signal: abort.signal,
					headers: {
						"content-type": "application/zip",
						...(id
							? { [MEMORY_IMPORT_OFFSET_HEADER]: String(offset) }
							: { [MEMORY_IMPORT_TOTAL_HEADER]: String(file.size) }),
						...(token ? { "x-neo-csrf": token } : {}),
					},
					body: file.slice(offset, offset + MEMORY_IMPORT_PART_BYTES),
				},
			);
		} catch {
			const wait = RETRY_MS[attempt++];
			if (wait === undefined) return fail("The connection dropped.");
			await new Promise((resolve) => setTimeout(resolve, wait));
			continue;
		}
		const answer = MemoryImportReceived.safeParse(
			response.ok ? await response.json().catch(() => null) : null,
		);
		if (answer.success) {
			attempt = 0;
			const first = id === "";
			id = answer.data.id;
			offset = answer.data.received;
			upload.sent = offset;
			set({ ...upload });
			if (first) started();
			if (offset >= file.size) return;
			continue;
		}
		const body = await said(response);
		// neod has another amount than was thought: it goes on from there
		if (response.status === 409 && id && typeof body.received === "number") {
			if (attempt++ >= RETRY_MS.length) return fail("The upload got stuck.");
			offset = body.received;
			continue;
		}
		if (response.status === 409)
			return fail("Another import is running already.");
		if (response.status === 503)
			return fail("neod has no room for the file right now.");
		return fail(
			typeof body.error === "string"
				? body.error
				: `neod did not take the file (${response.status}).`,
		);
	}
}
