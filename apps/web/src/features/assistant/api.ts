import type {
	AssistantApproval,
	AssistantChat,
	AssistantMessage,
	AssistantModel,
	AssistantSettings,
	AssistantWatchEvent,
	AutonomyLevel,
} from "@neo/shared";
import type { ChatTransport, UIMessage } from "ai";
import { createContext, useContext } from "react";
import type { Filed } from "./attach";

// The data layer of the Assistant page, behind one small interface. The page never calls tRPC or fetch itself: it talks to an
// `AssistantApi` (chats, settings, approvals, the watch, uploads) and to a chat transport (the stream). The real ones are
// `createTrpcAssistantApi` and `createHttpTransport`; the fake ones (`fake-api.ts`) let the page run without the server and
// are what the tests use. Wiring the page to the real router is `createTrpcAssistantApi(trpcClient.assistant)`.

/**
 * What `chats.get` (and `chats.export`) answer: the chat with its branch, the cards that wait for the owner (with the exact input),
 * and the machine the running run drives.
 */
export type ChatDetail = {
	chat: AssistantChat;
	messages: AssistantMessage[];
	approvals: AssistantApproval[];
	machine: string | null;
	/** The tokens of the chat's last request with its answer; null before the first. */
	context: number | null;
};

/** What `assistant.config` serves: the limits the page applies and whether an API key is set. */
export type AssistantConfig = {
	maxSteps: number;
	continueSteps: number;
	attachments: { perMessage: number; imageBytes: number; fileBytes: number };
	keySet: boolean;
};

export type ApproveInput = {
	chatId: string;
	approvalId: string;
	decision: "allow" | "deny";
	/** "Allow for this chat": all control on the machine the call names, for this chat only. */
	grantMachine?: boolean;
	/** "Allow for this conversation" on the web card: web access for every later run of this chat (Normal only). */
	grantWeb?: boolean;
};

export type WatchHandlers = {
	onEvent(event: AssistantWatchEvent): void;
	onError?(error: unknown): void;
	/**
	 * The subscription (re)started. After a reconnect the server replays the slot, the machine and the open cards,
	 * but not the chats, so the page reads the list again.
	 */
	onStarted?(): void;
};

/** The answer of an upload: the file the server holds, or the server's own sentence for refusing it. */
export type UploadResult =
	{ ok: true; file: Filed } | { ok: false; problem: string };

export type AssistantApi = {
	chats: {
		list(): Promise<AssistantChat[]>;
		get(id: string): Promise<ChatDetail>;
		/** The same answer as `get` for an export. Reading it is not seeing the chat: "needs you", the Dock badge and Home stay as they were. */
		export(id: string): Promise<ChatDetail>;
		create(input?: {
			model?: AssistantModel;
			level?: AutonomyLevel;
		}): Promise<AssistantChat>;
		remove(id: string): Promise<void>;
		setModel(id: string, model: AssistantModel): Promise<AssistantChat>;
		setLevel(id: string, level: AutonomyLevel): Promise<AssistantChat>;
	};
	/** Stop the run of a chat. */
	stop(chatId: string): Promise<void>;
	/** Take over: pause at the next step boundary and hand the console to the owner (A9 wires the console). */
	pause(chatId: string): Promise<void>;
	/** Hand back: the run continues. */
	resume(chatId: string): Promise<void>;
	/** After a step-limit end: 30 more steps. */
	continueRun(chatId: string): Promise<void>;
	approve(input: ApproveInput): Promise<void>;
	/** Take back "Allow for this chat" for one machine. */
	revokeGrant(input: { chatId: string; machine: string }): Promise<void>;
	/** Take back "Allow for this conversation" for web access. */
	revokeWeb(input: { chatId: string }): Promise<void>;
	/** The watch stream: slot, chats, cost, approvals. Returns the function that ends it. */
	watch(handlers: WatchHandlers): () => void;
	settings(): Promise<AssistantSettings>;
	/** The limits the server applies and whether an API key is set (`assistant.config`). */
	config(): Promise<AssistantConfig>;
	/** The cost of the month so far, in micro-dollars. */
	monthMicros(): Promise<number>;
	/** Uploads one waiting file into a chat. Never throws for a refusal: the server's sentence comes back in the result. */
	upload(chatId: string, file: Blob, name: string): Promise<UploadResult>;
	/** Deletes a file that was uploaded and not sent. */
	removeAttachment(id: string): Promise<void>;
	/** The address of a screenshot. Built from the id only. */
	shotUrl(shotId: string): string | undefined;
};

export type AssistantTransportFactory = (
	chatId: string,
) => ChatTransport<UIMessage>;

const unwired = (): never => {
	throw new Error("The Assistant page is not connected to the server yet.");
};

/** The default api of the page until the real router is wired: every call fails with one clear sentence. */
export const unwiredAssistantApi: AssistantApi = {
	chats: {
		list: unwired,
		get: unwired,
		export: unwired,
		create: unwired,
		remove: unwired,
		setModel: unwired,
		setLevel: unwired,
	},
	stop: unwired,
	pause: unwired,
	resume: unwired,
	continueRun: unwired,
	approve: unwired,
	revokeGrant: unwired,
	revokeWeb: unwired,
	watch: () => () => {},
	settings: unwired,
	config: unwired,
	monthMicros: unwired,
	upload: unwired,
	removeAttachment: unwired,
	shotUrl: () => undefined,
};

export const AssistantApiContext =
	createContext<AssistantApi>(unwiredAssistantApi);
export const useAssistantApi = () => useContext(AssistantApiContext);

/** Makes the stream transport of a chat. The default is the real HTTP one (`http.ts`); tests and the demo give a fake. */
export const AssistantTransportContext =
	createContext<AssistantTransportFactory | null>(null);
export const useAssistantTransportFactory = () =>
	useContext(AssistantTransportContext);
