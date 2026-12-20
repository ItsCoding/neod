import type {
	AssistantApproval,
	AssistantChat,
	AssistantModel,
	AssistantSettings,
	AssistantWatchEvent,
	AutonomyLevel,
} from "@neo/shared";
import type {
	ApproveInput,
	AssistantApi,
	AssistantConfig,
	ChatDetail,
	WatchHandlers,
} from "./api";
import { deleteAttachment, shotUrl, uploadAttachment } from "./http";

/** `chats.get` as it comes over the wire: an approval whose input is `null` or missing has no `input` key after the router's typing. */
export type WireChatDetail = Omit<ChatDetail, "approvals"> & {
	approvals: (Omit<AssistantApproval, "input"> & { input?: unknown })[];
};

type ApprovalEvent = Extract<AssistantWatchEvent, { type: "approval" }>;

/** The watch's events over the wire: the `approval` event has an optional `input` there (an `unknown` field has no required key). */
export type WireWatchEvent =
	| Exclude<AssistantWatchEvent, { type: "approval" }>
	| (Omit<ApprovalEvent, "input"> & { input?: unknown });

const eventOf = (wire: WireWatchEvent): AssistantWatchEvent =>
	wire.type === "approval" ? { ...wire, input: wire.input ?? null } : wire;

const detailOf = (wire: WireChatDetail): ChatDetail => ({
	...wire,
	approvals: wire.approvals.map((a) => ({ ...a, input: a.input ?? null })),
});

/**
 * The part of the server's `assistant` tRPC router that the page uses, written out so this file compiles before the router
 * exists (milestone A2 builds it). When it does, `trpcClient.assistant` has to fit this type; a mismatch is a type error at
 * the one wiring line, not a surprise at run time. Names follow the plan: `chats.list|get|create|remove|setModel|setLevel`,
 * `stop`, `pause`, `resume`, `continueRun`, `approve`, `grants.revoke`, `grants.revokeWeb`, `watch`, `usage.summary`; `settings.get` is A7's.
 */
export type AssistantTrpc = {
	chats: {
		list: { query(): Promise<AssistantChat[]> };
		get: { query(input: { id: string }): Promise<WireChatDetail> };
		export: { query(input: { id: string }): Promise<WireChatDetail> };
		create: {
			mutate(input: {
				model?: AssistantModel;
				level?: AutonomyLevel;
			}): Promise<AssistantChat>;
		};
		remove: { mutate(input: { id: string }): Promise<unknown> };
		setModel: {
			mutate(input: {
				id: string;
				model: AssistantModel;
			}): Promise<AssistantChat>;
		};
		setLevel: {
			mutate(input: {
				id: string;
				level: AutonomyLevel;
			}): Promise<AssistantChat>;
		};
	};
	stop: { mutate(input: { chatId: string }): Promise<unknown> };
	pause: { mutate(input: { chatId: string }): Promise<unknown> };
	resume: { mutate(input: { chatId: string }): Promise<unknown> };
	continueRun: { mutate(input: { chatId: string }): Promise<unknown> };
	approve: { mutate(input: ApproveInput): Promise<unknown> };
	grants: {
		revoke: {
			mutate(input: { chatId: string; machine: string }): Promise<unknown>;
		};
		revokeWeb: { mutate(input: { chatId: string }): Promise<unknown> };
	};
	watch: {
		subscribe(
			input: undefined,
			handlers: {
				onData(event: WireWatchEvent): void;
				onError?(error: unknown): void;
				onStarted?(): void;
			},
		): { unsubscribe(): void };
	};
	usage: { summary: { query(): Promise<{ monthMicros: number }> } };
	settings: { get: { query(): Promise<AssistantSettings> } };
	config: { query(): Promise<AssistantConfig> };
};

/** The real api of the page: the tRPC router for everything but the stream, the uploads and the shots. */
export function createTrpcAssistantApi(client: AssistantTrpc): AssistantApi {
	return {
		chats: {
			list: () => client.chats.list.query(),
			get: async (id) => detailOf(await client.chats.get.query({ id })),
			export: async (id) => detailOf(await client.chats.export.query({ id })),
			create: (input) => client.chats.create.mutate(input ?? {}),
			remove: async (id) => {
				await client.chats.remove.mutate({ id });
			},
			setModel: (id, model) => client.chats.setModel.mutate({ id, model }),
			setLevel: (id, level) => client.chats.setLevel.mutate({ id, level }),
		},
		stop: async (chatId) => {
			await client.stop.mutate({ chatId });
		},
		pause: async (chatId) => {
			await client.pause.mutate({ chatId });
		},
		resume: async (chatId) => {
			await client.resume.mutate({ chatId });
		},
		continueRun: async (chatId) => {
			await client.continueRun.mutate({ chatId });
		},
		approve: async (input) => {
			await client.approve.mutate(input);
		},
		revokeGrant: async (input) => {
			await client.grants.revoke.mutate(input);
		},
		revokeWeb: async (input) => {
			await client.grants.revokeWeb.mutate(input);
		},
		watch: ({ onEvent, onError, onStarted }: WatchHandlers) => {
			const subscription = client.watch.subscribe(undefined, {
				onData: (event) => onEvent(eventOf(event)),
				onError,
				onStarted,
			});
			return () => subscription.unsubscribe();
		},
		settings: () => client.settings.get.query(),
		config: () => client.config.query(),
		monthMicros: async () => (await client.usage.summary.query()).monthMicros,
		upload: uploadAttachment,
		removeAttachment: deleteAttachment,
		shotUrl,
	};
}
