import { z } from "zod";

// The Assistant (docs/superpowers/specs/2026-11-21-assistant-design.md): the zod schemas and the autonomy rule that the server,
// the browser and the tests share. Nothing here touches the database, the network or a machine.

/** The Anthropic models the Assistant may use (spec 2.5). Any other model is refused. */
export const AssistantModel = z.enum([
	"claude-sonnet-5-6",
	"claude-opus-5-6",
	"claude-haiku-5-5",
]);
export type AssistantModel = z.infer<typeof AssistantModel>;

/**
 * How many tokens one request of a model can hold, from the provider's documentation. The one place for it: a model that
 * is not here has a limit neod does not know.
 */
export const MODEL_CONTEXT_TOKENS: Partial<Record<AssistantModel, number>> = {
	"claude-sonnet-5-6": 1_000_000,
	"claude-opus-5-6": 1_000_000,
	"claude-haiku-5-5": 1_000_000,
};

/** neod's Sonnet: what the Assistant and the drawing of Memory's facts use until the owner picks another. */
export const ASSISTANT_DEFAULT_MODEL: AssistantModel = "claude-sonnet-5-6";

/** What neod says when Anthropic refuses Opus 5.6 because the account keeps less than 30 days: Sonnet 5.6 works without it. */
export const NEEDS_RETENTION =
	"Opus 5.6 needs Anthropic to keep what you send for 30 days, and your account does not allow that. Choose Sonnet 5.6 instead.";

// What the database holds of a chosen model keeps the name an older neod knows: after going back, that neod reads the settings
// and the chats again and refuses a name it does not know. Costs and reports keep the name of the model that was called.
// Write today's names from the first release from which going back to a neod without 5.6 is no longer supported; keep
// reading the older ones. Until then neod cannot offer 5.5 as a choice of its own.
const OLDER_NAMES = ["claude-sonnet-5-5", "claude-opus-5-5"] as const;
const BY_OLDER_NAME = {
	"claude-sonnet-5-5": "claude-sonnet-5-6",
	"claude-opus-5-5": "claude-opus-5-6",
} as const satisfies Record<(typeof OLDER_NAMES)[number], AssistantModel>;

/** The model that a name means today. A name this does not know is left as it is. */
export function currentModelName(name: string): string {
	return Object.hasOwn(BY_OLDER_NAME, name)
		? BY_OLDER_NAME[name as keyof typeof BY_OLDER_NAME]
		: name;
}

/** The name a chosen model is stored under. */
export function storedModelName(model: AssistantModel): string {
	return OLDER_NAMES.find((older) => BY_OLDER_NAME[older] === model) ?? model;
}

/** A chosen model as it comes in (from the database, or from a page left open over an update): an older name is today's. */
export const ChosenModel = z
	.enum([...AssistantModel.options, ...OLDER_NAMES])
	.transform((name) => currentModelName(name) as AssistantModel);

/** The autonomy of a chat (spec 2.3). */
export const AutonomyLevel = z.enum(["ask", "normal", "auto"]);
export type AutonomyLevel = z.infer<typeof AutonomyLevel>;

/**
 * The class of a tool call (spec 2.3). `web` is the gate tool `web_access` (web access spec 4.1): its answer decides whether the
 * server tools `web_search` and `web_fetch` go into the next request.
 */
export const ToolRisk = z.enum([
	"read",
	"safe",
	"control",
	"shell",
	"always",
	"web",
]);
export type ToolRisk = z.infer<typeof ToolRisk>;

/**
 * Whether a call runs or waits for the owner (spec 2.3, the autonomy table, implemented once). `machineGranted` is true when the
 * machine was created in this chat or "Allow for this chat" was given for it; it lifts the control row in Normal only. In Ask
 * every control call asks, and an always-ask call asks at every level. `webGranted` is the conversation's grant of web access (the
 * chat's `webGranted`); it lifts the `web` row in Normal only: Ask always asks, Auto always runs.
 */
export function decideApproval(input: {
	level: AutonomyLevel;
	risk: ToolRisk;
	machineGranted: boolean;
	webGranted?: boolean;
}): "run" | "ask" {
	switch (input.risk) {
		case "read":
			return "run";
		case "safe":
			return input.level === "ask" ? "ask" : "run";
		case "control":
			if (input.level === "auto") return "run";
			return input.level === "normal" && input.machineGranted ? "run" : "ask";
		case "shell":
			return input.level === "auto" ? "run" : "ask";
		case "web":
			if (input.level === "auto") return "run";
			return input.level === "normal" && input.webGranted === true
				? "run"
				: "ask";
		default:
			// "always", and any value outside the enum at runtime, ask (fail safe).
			return "ask";
	}
}

/** The state of a run. A run that waits for an approval keeps the one run slot (spec 2.4). */
export const RunState = z.enum([
	"running",
	"waiting",
	"paused",
	"stopping",
	"done",
	"failed",
	"interrupted",
]);
export type RunState = z.infer<typeof RunState>;

/** The state of a chat: its run's state, or idle when no run is active. */
export const ChatState = z.union([RunState, z.literal("idle")]);
export type ChatState = z.infer<typeof ChatState>;

export const AssistantChat = z.object({
	id: z.string().min(1),
	title: z.string(),
	model: AssistantModel,
	level: AutonomyLevel,
	state: ChatState,
	/** The cost of every model call of the chat, in micro-dollars (rounded up per call). */
	costMicros: z.number().int().nonnegative(),
	/** An approval waits, a run failed, or a run finished and nobody has seen it (spec 2.6). */
	needsYou: z.boolean(),
	/** The machines the owner gave "Allow for this chat" (spec 3), by name. */
	grantedMachines: z.array(z.string()),
	/** The owner gave "Allow for this conversation" for web access (web access spec 4.1). */
	webGranted: z.boolean(),
	createdAt: z.number().int(),
	updatedAt: z.number().int(),
});
export type AssistantChat = z.infer<typeof AssistantChat>;

export const MessageRole = z.enum(["user", "assistant", "system"]);
export type MessageRole = z.infer<typeof MessageRole>;

export const MessageStatus = z.enum([
	"streaming",
	"complete",
	"stopped",
	"failed",
]);
export type MessageStatus = z.infer<typeof MessageStatus>;

export const AssistantMessage = z.object({
	id: z.string().min(1),
	chatId: z.string().min(1),
	/** The message this one answers; null for the first message of a chat. Messages form a tree with a leaf (spec 4). */
	parentId: z.string().min(1).nullable(),
	role: MessageRole,
	/** The UI message parts (text, reasoning, tool calls and results, data parts), as the AI SDK stores them. */
	content: z.array(z.looseObject({ type: z.string() })),
	status: MessageStatus,
	runId: z.string().min(1).nullable(),
	createdAt: z.number().int(),
});
export type AssistantMessage = z.infer<typeof AssistantMessage>;

export const AssistantSettings = z.object({
	defaultModel: ChosenModel.default(ASSISTANT_DEFAULT_MODEL),
	defaultLevel: AutonomyLevel.default("normal"),
	/** The non-blocking warning for one chat, in dollars (spec 2.5). */
	warnChatUsd: z.number().positive().default(5),
	/** The non-blocking warning for the month, in dollars (spec 2.5). */
	warnMonthUsd: z.number().positive().default(100),
	/** Model steps per run before the run ends with a banner (spec 2.5). */
	maxSteps: z.number().int().min(1).default(150),
	/** One editable text in every prompt (spec 2.8). */
	houseRules: z.string().default(""),
});
export type AssistantSettings = z.infer<typeof AssistantSettings>;

export const MemoryEntry = z.object({
	id: z.string().min(1),
	text: z.string().trim().min(1),
	createdAt: z.number().int(),
	/** The chat the entry came from, if it still exists (the id is cleared when the chat is deleted). */
	sourceChatId: z.string().min(1).nullable(),
	sourceTitle: z.string().nullable(),
	/** True when the owner wrote the entry; the Assistant may not forget it (spec 9). */
	manual: z.boolean(),
	/** With Memory on: the fact behind the entry, to open it there. */
	fact: z.string().min(1).optional(),
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

/** The tokens and the cost of one model call, as the usage meter records them (spec 8). */
export const AssistantUsage = z.object({
	chatId: z.string().min(1),
	runId: z.string().min(1).nullable(),
	model: AssistantModel,
	inputTokens: z.number().int().nonnegative(),
	outputTokens: z.number().int().nonnegative(),
	cacheWriteTokens: z.number().int().nonnegative(),
	cacheReadTokens: z.number().int().nonnegative(),
	costMicros: z.number().int().nonnegative(),
	createdAt: z.number().int(),
});
export type AssistantUsage = z.infer<typeof AssistantUsage>;

const costFields = {
	costMicros: z.number().int().nonnegative(),
	monthMicros: z.number().int().nonnegative(),
	/** What the chat's last request held: its input, cached and new, and its answer. */
	contextTokens: z.number().int().nonnegative().optional(),
};
const coordinate = z.number().int().nonnegative();

/**
 * The data parts of the chat stream (AI SDK `data-*` parts: `{ type, id?, data }`). The browser reads them as they come; a
 * reload gets the stored messages instead.
 */
export const AssistantDataPart = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("data-run-state"),
		id: z.string().optional(),
		data: z.object({ chatId: z.string().min(1), state: RunState }),
	}),
	z.object({
		type: z.literal("data-cost"),
		id: z.string().optional(),
		data: z.object({ chatId: z.string().min(1), ...costFields }),
	}),
	z.object({
		type: z.literal("data-console-action"),
		id: z.string().optional(),
		data: z.object({
			machine: z.string().min(1),
			/** What the Assistant did in the console (for example click, type, key, scroll, move). */
			kind: z.string().min(1),
			/** Null for an action without a place on the screen (a key or typed text). */
			x: coordinate.nullable(),
			y: coordinate.nullable(),
			label: z.string(),
			at: z.number().int(),
		}),
	}),
	z.object({
		type: z.literal("data-step"),
		id: z.string().optional(),
		data: z.object({
			stepNo: z.number().int().min(1),
			machine: z.string().min(1),
			/** The screenshot taken for the step, if the step took one. */
			shotId: z.string().min(1).nullable(),
			x: coordinate.nullable(),
			y: coordinate.nullable(),
			label: z.string(),
		}),
	}),
	z.object({
		type: z.literal("data-approval"),
		/** The approval id, so a later part of the same call replaces this one in the client. */
		id: z.string().optional(),
		/**
		 * Where a call stands that needs the owner. `pending`: it waits (the page draws the card from the watch's `approval` event or
		 * from `chats.get`, which carry the exact input). `allowed` / `denied`: the owner answered. `ended`: Stop or the end of the
		 * run closed it. The part has no input: the tool part already carries it.
		 */
		data: z.object({
			chatId: z.string().min(1),
			approvalId: z.string().min(1),
			state: z.enum(["pending", "allowed", "denied", "ended"]),
		}),
	}),
	z.object({
		/**
		 * A call that waits for a job says which one, as the wait begins, so the page can follow it. Ids only: what the job
		 * says is read from the job itself. It is not part of the message (`transient`).
		 */
		type: z.literal("data-job"),
		id: z.string().optional(),
		transient: z.literal(true),
		data: z.object({
			toolCallId: z.string().min(1),
			jobId: z.string().min(1),
		}),
	}),
]);
export type AssistantDataPart = z.infer<typeof AssistantDataPart>;

/** The payload of each data part, by its type. */
export type AssistantDataParts = {
	[K in AssistantDataPart["type"]]: Extract<
		AssistantDataPart,
		{ type: K }
	>["data"];
};

const approvalFields = {
	chatId: z.string().min(1),
	/** The id of the tool call (`toolCallId`) the card is for; `assistant.approve` takes it back. */
	approvalId: z.string().min(1),
	tool: z.string().min(1),
	/** One line (the tool, the machine, the start of the input, cut at 200 characters). */
	summary: z.string(),
	risk: ToolRisk,
	/** The machine the call acts on (for `computer`, the one `machine_use` chose), when it acts on one. Needed for "Allow for this chat". */
	machine: z.string().min(1).optional(),
	/**
	 * The full input exactly as the model gave it (parsed JSON). The card shows the exact command or action from it. It is model
	 * output and may hold secrets the model typed into a guest form: it goes only to the owner's authenticated sessions (the watch and
	 * `chats.get` need the session) and is stored in the message's tool part anyway.
	 */
	input: z.unknown(),
	/**
	 * What the server says about the call, composed from what it has stored, never from the model's words. A card with it
	 * shows these lines instead of the input.
	 */
	card: z
		.object({
			title: z.string(),
			lines: z.array(z.object({ label: z.string(), text: z.string() })),
			/** The change of a text: "- " removed, "+ " added, "  " the line above it. The card draws it in place of the input. */
			change: z.array(z.string()).optional(),
			/** What stands over the change, where it is not "The change". */
			heading: z.string().optional(),
		})
		.optional(),
};

/** One open approval of a chat: the watch's `approval` event without its `type`, and the entries of `chats.get`'s `approvals`. */
export const AssistantApproval = z.object(approvalFields);
export type AssistantApproval = z.infer<typeof AssistantApproval>;

/**
 * What became of a tool call, on the stored tool part (`outcome`): `ran` (it ran and returned), `denied` (the owner did not allow
 * it), `stopped` (Stop came while it waited or ran), `failed` (it ran or was refused and gave a failure sentence).
 */
export const StoredToolOutcome = z.enum(["ran", "denied", "stopped", "failed"]);
export type StoredToolOutcome = z.infer<typeof StoredToolOutcome>;

/** Why a run ended in failure; the reasons of the stored `error` part. */
export const RunFailureReason = z.enum([
	"step-limit",
	"output-limit",
	"model-error",
	"request-too-large",
	"no-key",
	"model-refused",
]);
export type RunFailureReason = z.infer<typeof RunFailureReason>;

/**
 * The stored part of a failed run (in the message with status `failed`). `message` is the fixed sentence for the owner, one per
 * reason: draw it. `text` is the cause as the run saw it (for a model error the API's own words): not to be drawn.
 */
export const AssistantErrorPart = z.object({
	type: z.literal("error"),
	reason: RunFailureReason,
	message: z.string(),
	text: z.string(),
});
export type AssistantErrorPart = z.infer<typeof AssistantErrorPart>;

/** What the owner's other tabs watch (the watch stream of the Assistant, spec 4). */
export const AssistantWatchEvent = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("slot"),
		/** The chat that holds the one run slot of the server, or null when the slot is free. */
		owner: z.string().min(1).nullable(),
		state: ChatState,
	}),
	z.object({ type: z.literal("chat"), chat: AssistantChat }),
	z.object({
		type: z.literal("cost"),
		chatId: z.string().min(1),
		...costFields,
	}),
	z.object({ type: z.literal("approval"), ...approvalFields }),
	/** An open card closed: the owner answered (`allow` / `deny`, here or in another tab), or Stop or the end of the run closed it (`ended`). */
	z.object({
		type: z.literal("approval-closed"),
		chatId: z.string().min(1),
		approvalId: z.string().min(1),
		answer: z.enum(["allow", "deny", "ended"]),
	}),
	/** A chat was deleted: its row leaves the list. (A chat that is created or changed is a `chat` event.) */
	z.object({ type: z.literal("chat-removed"), chatId: z.string().min(1) }),
	/** The machine the run of this chat drives changed (`null`: none, or the run ended). Also sent first to a page that connects mid-run. */
	z.object({
		type: z.literal("machine"),
		chatId: z.string().min(1),
		machine: z.string().min(1).nullable(),
	}),
]);
export type AssistantWatchEvent = z.infer<typeof AssistantWatchEvent>;
