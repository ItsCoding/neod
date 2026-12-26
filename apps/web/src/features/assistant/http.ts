import { DefaultChatTransport, type UIMessage } from "ai";
import { getCsrfToken } from "@/lib/session";
import type { AssistantTransportFactory, UploadResult } from "./api";
import { headerName, isKind, refusalText } from "./attach";

// The two non-tRPC calls of the Assistant: the chat stream and the file upload. Both go out like every other call of the web
// app: the session cookie (same origin) and the CSRF header.

const CSRF_HEADER = "x-neo-csrf";

const csrfHeaders = (): Record<string, string> => {
	const token = getCsrfToken();
	return token ? { [CSRF_HEADER]: token } : {};
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The path of a chat's id in a request: ids are the server's UUIDs; anything else is encoded and cannot reach another route. */
const chatPath = (chatId: string) =>
	UUID.test(chatId) ? chatId : encodeURIComponent(chatId);

/** The options of the message a send carries, as the stream route takes them (text, pasted, parentId, attachments). */
export type SendBody = {
	parentId?: string | null;
	/** What of the text came in by paste or drop (`pasted.ts`); without it the server takes all of it as pasted. */
	pasted?: { at: number; text: string }[];
	attachments?: string[];
};

/** The most pasted pieces the stream route takes; with more the note is left out, and all of the text counts as pasted. */
const MAX_PIECES = 200;

/**
 * The stream transport of a chat: `POST /api/assistant/chats/:id/messages`, answered with the AI SDK's UI message stream.
 * The request carries the new message's text and the files it names, never the whole history (the server holds it).
 */
export const createHttpTransport: AssistantTransportFactory = (chatId) =>
	new DefaultChatTransport<UIMessage>({
		api: `/api/assistant/chats/${chatPath(chatId)}/messages`,
		credentials: "same-origin",
		headers: () => csrfHeaders(),
		prepareSendMessagesRequest: ({ messages, body, headers, credentials }) => {
			const last = messages.at(-1);
			const text = (last?.parts ?? [])
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
			const extra = (body ?? {}) as SendBody;
			return {
				body: {
					...(text ? { text } : {}),
					...(extra.pasted && extra.pasted.length <= MAX_PIECES
						? { pasted: extra.pasted }
						: {}),
					...(extra.parentId !== undefined ? { parentId: extra.parentId } : {}),
					...(extra.attachments?.length
						? { attachments: extra.attachments }
						: {}),
				},
				headers,
				credentials,
			};
		},
	});

/** The address of a screenshot, from its id only (`GET /api/assistant/shots/:id.png`). An id of another shape has no address. */
export const shotUrl = (shotId: string): string | undefined =>
	SHOT_ID.test(shotId) ? `/api/assistant/shots/${shotId}.png` : undefined;

const FAILED = "The file could not be sent.";
const LOST = "The connection was lost.";

/** `POST /api/assistant/chats/:id/attachments`: the file as the body, its name in a header. 201 with the file's id, name, kind and size. */
export async function uploadAttachment(
	chatId: string,
	file: Blob,
	name: string,
): Promise<UploadResult> {
	try {
		const res = await fetch(
			`/api/assistant/chats/${chatPath(chatId)}/attachments`,
			{
				method: "POST",
				credentials: "same-origin",
				headers: {
					"content-type": "application/octet-stream",
					"x-file-name": headerName(name),
					...csrfHeaders(),
				},
				body: file,
			},
		);
		const answer: unknown = await res.json().catch(() => undefined);
		const a = (typeof answer === "object" && answer !== null ? answer : {}) as {
			id?: unknown;
			name?: unknown;
			kind?: unknown;
			bytes?: unknown;
		};
		if (
			res.status === 201 &&
			typeof a.id === "string" &&
			typeof a.name === "string" &&
			typeof a.kind === "string" &&
			isKind(a.kind) &&
			typeof a.bytes === "number"
		) {
			return {
				ok: true,
				file: { id: a.id, name: a.name, kind: a.kind, bytes: a.bytes },
			};
		}
		return { ok: false, problem: refusalText(answer, FAILED) };
	} catch {
		return { ok: false, problem: LOST };
	}
}

export async function deleteAttachment(id: string): Promise<void> {
	if (!UUID.test(id)) return;
	await fetch(`/api/assistant/attachments/${id}`, {
		method: "DELETE",
		credentials: "same-origin",
		headers: csrfHeaders(),
	}).catch(() => undefined);
}
