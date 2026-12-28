import { Chat, useChat } from "@ai-sdk/react";
import type { AssistantChat, ChatState } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatStatus, UIMessage } from "ai";
import {
	useCallback,
	useEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import {
	type ChatDetail,
	useAssistantApi,
	useAssistantTransportFactory,
} from "./api";
import { createHttpTransport } from "./http";
import {
	EMPTY_RUN_VIEW,
	foldMessages,
	type RunView,
	reduceDataPart,
	stepLimitNotice,
	toUiMessages,
} from "./run-view";
import { describeSendError } from "./send-error";

// The chat of the open page: the AI SDK's `Chat` (one per chat id, kept while the page lives, so a run keeps streaming into its
// chat when the owner looks at another one) with the stream's data parts folded into a `RunView`. What the server stores is the
// truth: after a stream ends, and whenever the watch says an idle tab's chat moved on, the stored messages replace the local ones.

export const chatKey = (id: string) => ["assistant", "chat", id] as const;

export type Notice = {
	id: number;
	at: number;
	text: string;
	kind: "info" | "warn";
};

type RunAction =
	| { type: "part"; chatId: string; part: unknown }
	| { type: "fold"; chatId: string; messages: UIMessage[] };

function runReducer(
	state: Record<string, RunView>,
	action: RunAction,
): Record<string, RunView> {
	const current = state[action.chatId] ?? EMPTY_RUN_VIEW;
	if (action.type === "part") {
		const next = reduceDataPart(action.chatId, current, action.part);
		return next === current ? state : { ...state, [action.chatId]: next };
	}
	// A reload or a refresh: the stored parts say what the page may show of steps; a state a stream said stays.
	const folded = foldMessages(action.chatId, action.messages, {
		...EMPTY_RUN_VIEW,
		state: current.state,
		costMicros: current.costMicros,
		monthMicros: current.monthMicros,
	});
	return { ...state, [action.chatId]: folded };
}

export type SendOptions = {
	attachments?: string[];
	/** What of the text came in by paste or drop (`pasted.ts`); Memory does not take it for typed words. */
	pasted?: { at: number; text: string }[];
};

/**
 * The server refused the message (no key, another run holds the slot, a file is gone...). Nothing was stored or started. `message`
 * is the owner's sentence. The AI SDK's `Chat` never rethrows a failed request, so `send` raises this itself.
 */
export class SendRefused extends Error {
	constructor(
		message: string,
		readonly chatId: string,
	) {
		super(message);
		this.name = "SendRefused";
	}
}

/**
 * Whether a `Chat` that ended in `error` was refused before the answer began. A refusal is a failed request: the owner's message is
 * the last message and no assistant message exists yet. An error after the answer started (the stream's own error chunk) belongs to a
 * run the server accepted; its message is stored and must stay.
 */
export function wasRefused(chat: {
	status: ChatStatus;
	messages: readonly { role: string }[];
}): boolean {
	return chat.status === "error" && chat.messages.at(-1)?.role === "user";
}

export type AssistantChatState = {
	loading: boolean;
	/** The chat could not be read. */
	error: Error | null;
	/** The stream of the run ended in an error (its own error chunk, or the connection). A refused send is `SendRefused`, not this. */
	streamError: Error | null;
	/** The chat as the server last said (with its model, level, grants). */
	chat: AssistantChat | null;
	/** The messages the thread shows: stored ones, plus what streams now. System messages are the harness's own and are left out. */
	messages: UIMessage[];
	status: ChatStatus;
	run: RunView;
	/** The state of the run, from one source: the live stream while this tab streams, else what the server last pushed. */
	state: ChatState;
	notices: Notice[];
	stepLimit: ReturnType<typeof stepLimitNotice>;
	notify(text: string, kind?: Notice["kind"]): void;
	/** Sends a message; resolves with the chat's id. Throws `SendRefused` when the server refused it (nothing was stored). */
	send(text: string, options?: SendOptions): Promise<string>;
	/** What `chats.get` last said: the cards that wait and the machine (a reload draws them from here). */
	stored: Pick<ChatDetail, "approvals" | "machine" | "context"> | null;
	refresh(): Promise<void>;
};

const noopTransport = {
	sendMessages: async () => {
		throw new Error("There is no chat open.");
	},
	reconnectToStream: async () => null,
};

/**
 * @param chatId the open chat, or null for a new one (created by the first send).
 * @param watched the chat as the watch last pushed it (it is newer than the page's own read).
 * @param create makes the chat of the first send and opens it.
 */
export function useAssistantChat(input: {
	chatId: string | null;
	watched: AssistantChat | undefined;
	create(): Promise<AssistantChat>;
	onCreated(id: string): void;
	/** A new chat the server refused the first message of was removed again (no chat exists before an accepted run). */
	onDiscarded?(id: string): void;
}): AssistantChatState {
	const api = useAssistantApi();
	const factory = useAssistantTransportFactory() ?? createHttpTransport;
	const { chatId, watched } = input;
	const queryClient = useQueryClient();
	const chats = useRef(new Map<string, Chat<UIMessage>>());
	const [runs, dispatchRun] = useReducer(runReducer, {});
	const [notices, addNotice] = useReducer(
		(
			list: Record<string, Notice[]>,
			action: { chatId: string; notice: Notice },
		) => ({
			...list,
			[action.chatId]: [...(list[action.chatId] ?? []), action.notice],
		}),
		{},
	);
	const noticeSeq = useRef(0);
	// The chat the first send made, until the address names it: it is drawn at once, before the router has moved.
	const [creating, setCreating] = useState<string | null>(null);
	const activeId = chatId ?? creating;
	useEffect(() => {
		if (chatId !== null) setCreating(null);
	}, [chatId]);

	const detail = useQuery({
		queryKey: chatKey(chatId ?? "none"),
		queryFn: () => api.chats.get(chatId as string),
		enabled: chatId !== null,
	});

	const refresh = useCallback(async () => {
		if (chatId === null) return;
		await queryClient.invalidateQueries({ queryKey: chatKey(chatId) });
	}, [chatId, queryClient]);

	const make = useCallback(
		(id: string, initial: UIMessage[]): Chat<UIMessage> => {
			const known = chats.current.get(id);
			if (known) return known;
			const chat = new Chat<UIMessage>({
				id,
				messages: initial,
				transport: factory(id),
				onData: (part) => dispatchRun({ type: "part", chatId: id, part }),
				onFinish: () => {
					void queryClient.invalidateQueries({ queryKey: chatKey(id) });
				},
			});
			chats.current.set(id, chat);
			return chat;
		},
		[factory, queryClient],
	);

	const stored = useMemo(
		() => (detail.data ? toUiMessages(detail.data.messages) : null),
		[detail.data],
	);
	// A chat that exists is made when its stored messages arrive; the first send of a new chat makes its own.
	const live =
		chatId !== null && stored !== null ? make(chatId, stored) : undefined;
	const placeholder = useMemo(
		() =>
			new Chat<UIMessage>({
				id: "none",
				messages: [],
				transport: noopTransport,
			}),
		[],
	);
	const current =
		live ??
		(activeId !== null ? chats.current.get(activeId) : undefined) ??
		placeholder;

	// The current chat's messages, status and error as React state.
	const snapshot = useChat({ chat: current });

	// What the server stored replaces the local messages when this tab is not streaming them.
	useEffect(() => {
		if (!stored || chatId === null) return;
		const chat = chats.current.get(chatId);
		if (!chat) return;
		if (chat.status === "submitted" || chat.status === "streaming") return;
		chat.messages = stored;
		dispatchRun({ type: "fold", chatId, messages: stored });
	}, [stored, chatId]);

	// A chat that moved on while this tab was not streaming it (another tab, "continue", a reload during a run): read it again.
	const watchedSig = watched
		? `${watched.state}|${watched.costMicros}|${watched.updatedAt}|${watched.needsYou}`
		: "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: the signature is the trigger
	useEffect(() => {
		if (!watched || chatId === null) return;
		const chat = chats.current.get(chatId);
		if (chat && (chat.status === "submitted" || chat.status === "streaming"))
			return;
		void refresh();
	}, [watchedSig]);

	const run =
		(activeId !== null ? runs[activeId] : undefined) ?? EMPTY_RUN_VIEW;
	const streaming =
		snapshot.status === "submitted" || snapshot.status === "streaming";
	const state: ChatState =
		(streaming && run.state ? run.state : undefined) ??
		watched?.state ??
		detail.data?.chat.state ??
		"idle";

	const messages = useMemo(
		() => snapshot.messages.filter((m) => m.role !== "system"),
		[snapshot.messages],
	);

	const send = useCallback(
		async (text: string, options: SendOptions = {}) => {
			let id = chatId;
			let initial: UIMessage[] = [];
			let navigate: (() => void) | null = null;
			if (id === null) {
				const created = await input.create();
				id = created.id;
				const madeId = id;
				// The chat is drawn at once; the address follows after the request has started (the page stays mounted: the two
				// routes of the Assistant share one component, so the live chat is not lost by the move).
				setCreating(madeId);
				navigate = () => input.onCreated(madeId);
			} else {
				initial = stored ?? [];
			}
			const chat = make(id, initial);
			// The last stored message is the one this message answers (the server's head); a chat made now has none.
			const parent = (
				initial.length > 0 ? initial[initial.length - 1] : undefined
			)?.id;
			const sending = chat.sendMessage(
				{ text },
				{
					body: {
						...(parent ? { parentId: parent } : {}),
						...(options.pasted && { pasted: options.pasted }),
						...(options.attachments?.length
							? { attachments: options.attachments }
							: {}),
					},
				},
			);
			navigate?.();
			await sending;
			if (wasRefused(chat)) {
				const sentence = describeSendError(chat.error);
				if (navigate) {
					// The chat was made for this message only: with the message refused, nothing of it is left.
					chats.current.delete(id);
					setCreating(null);
					await api.chats.remove(id).catch(() => undefined);
					input.onDiscarded?.(id);
				}
				// Not part of the thread: the owner's message was never stored. The text and files go back to the composer.
				chat.messages = initial;
				chat.clearError();
				throw new SendRefused(sentence, id);
			}
			return id;
		},
		[api, chatId, input, make, stored],
	);

	const notify = useCallback(
		(text: string, kind: Notice["kind"] = "info") => {
			if (chatId === null) return;
			noticeSeq.current += 1;
			addNotice({
				chatId,
				notice: {
					id: noticeSeq.current,
					at: chats.current.get(chatId)?.messages.length ?? 0,
					text,
					kind,
				},
			});
		},
		[chatId],
	);

	return {
		loading: chatId !== null && detail.isPending,
		error: (detail.error as Error | null) ?? null,
		streamError: snapshot.error ?? null,
		chat: watched ?? detail.data?.chat ?? null,
		messages,
		status: snapshot.status,
		run,
		state,
		notices: (chatId !== null ? notices[chatId] : undefined) ?? [],
		stepLimit: stepLimitNotice(snapshot.messages),
		notify,
		send,
		stored: detail.data
			? {
					approvals: detail.data.approvals,
					machine: detail.data.machine,
					context: detail.data.context,
				}
			: null,
		refresh,
	};
}
