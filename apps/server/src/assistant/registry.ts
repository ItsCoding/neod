import {
	type AssistantDataPart,
	NeoError,
	type ResultKind,
	type ToolResultView,
	type ToolRisk,
} from "@neo/shared";
import type { Tool } from "ai";
import type { ZodType } from "zod";
import type { AppId, Kind } from "../access/policy.js";
import type { AppRouter } from "../routers/index.js";
import {
	dateProvider,
	FIXED_RULES,
	houseRulesProvider,
	WEB_RULES,
} from "./prompt.js";
import type { StoredMessage } from "./store.js";
import { toolModules } from "./tools/index.js";
import type { ViewFacts } from "./views/index.js";

// The Assistant's tool registry (spec 4 and 5). The types at the top are lane A0's (other lanes build on these names); the registry
// body, `createRegistry`, is below them (lane A1).

/** What a tool returns: the text the model reads (the harness fences it as data) and the screenshots it shows. */
export interface ToolResult {
	text: string;
	/**
	 * Something in the text was hidden behind neod's mark, so a line that says what the mark is follows it. Stored with the
	 * result: a chat read again sends the model the same words, and one stored before is sent as it was.
	 */
	hid?: boolean;
	/** Ids from `ToolCtx.shots.save`. The model reads about the last 5 of them (the API clears older results, `screenshotClearing`); the page keeps all of them. */
	shotIds?: string[];
	/** The readable form of the text for the page. The turn builds it (`views/`); the model never reads it. */
	view?: ToolResultView;
	/** What the view needs that the text does not say. The turn takes it off the result again. */
	facts?: ViewFacts;
	/**
	 * The Memory projects the view holds words of. Stored beside it, for a deletion to find the call by (`scrub-memory.ts`);
	 * the model never reads it.
	 */
	projects?: string[];
}

/** The context of one tool call (spec 4). */
export interface ToolCtx {
	chatId: string;
	runId: string;
	/** The id of this call, in a turn of the Assistant. */
	callId?: string;
	/**
	 * True only in a turn of the owner's own sign-in. Where it is not, a tool keeps to itself what Memory adds to what it
	 * reads: a token's call and a guest's run hear nothing Memory knows.
	 */
	ownersRun?: boolean;
	/**
	 * True in a turn of the Assistant, which stores the call with its view. Where it is not (a token's call over MCP), a
	 * tool reads nothing that only the view would show.
	 */
	keepsView?: boolean;
	/** Fires when the run stops; a tool must end when it does. */
	signal: AbortSignal;
	/** The owner's session, through the existing routers: every guard (session, transport rule) applies. */
	caller: ReturnType<AppRouter["createCaller"]>;
	/**
	 * Writes an audit row with the actor `assistant` (spec 7). `action` is a short verb phrase; `target` is the chat id or a machine.
	 * The turn writes one row for every call that reaches the runner (`assistant.tool.ran|denied|stopped <name>`, never the input).
	 * A tool that calls this during a call writes its own, richer row and the turn then writes none for that call.
	 */
	audit(action: string, target?: string): void;
	/**
	 * Judges the network access policy for a call that does not go through `caller` (a tool that reaches a service or a driver
	 * directly declares it with `ToolDef.policy`, and the registry calls this before `execute`). It uses the network and the session of
	 * the run's request (or of the API token's call) and throws `NeoError("FORBIDDEN")` with the policy's sentence.
	 */
	access(apps: AppId | readonly AppId[], kind: Kind): void;
	machines: {
		/** True when the owner gave "Allow for this chat" for the machine, or this chat created it (spec 3). */
		granted(name: string): boolean;
		/** Records that this chat created the machine, which grants its control for this chat. */
		created(name: string): void;
		/** The machine the run acts on (`machine_use`, spec 5), or undefined. */
		active(): string | undefined;
		setActive(name: string): void;
	};
	shots: {
		save(
			png: Buffer,
			meta: { machine: string; stepNo: number },
		): Promise<{ id: string }>;
	};
	/** True while the owner has the console (take over, spec 4): input tools are refused then. */
	ownerControls(): boolean;
	/** For a tool with `fullRights`: whether the chat is still on Auto, to ask again after slow work, before the change. */
	stillAllowed?(): boolean;
	/** What the run may do on the web right now (web access spec 4.1); the `web_access` tool tells the model. */
	web: {
		status(): WebStatus;
	};
	/** Sends a data part to the chat stream and the page. */
	emit(part: AssistantDataPart): void;
}

/** Web access as the run stands: where it comes from (null: not granted), and what is left of the run's budget of uses (0 for a tool the next request does not offer). */
export interface WebStatus {
	scope: "auto" | "conversation" | "run" | null;
	searchesLeft: number;
	fetchesLeft: number;
}

/**
 * What the turn gives a provider-defined tool to wrap (`ToolDef.providerTool`): the `execute` that runs the approval-checked,
 * audited, abortable call, and the `toModelOutput` that fences the text and turns screenshot ids into pictures.
 */
export interface ProviderToolHooks {
	execute: NonNullable<Tool["execute"]>;
	toModelOutput: NonNullable<Tool["toModelOutput"]>;
}

/** What `ToolDef.machine` is told about the run: the machine `machine_use` set, so a tool without a machine parameter can act on it. */
export interface MachineRun {
	active: string | undefined;
}

/** The app of the network access policy a tool acts in, and whether the call changes anything. */
export interface ToolPolicy {
	app: AppId | readonly AppId[];
	kind: Kind;
}

/** The lines of an approval card that the server composed. */
export interface ApprovalCardData {
	title: string;
	lines: { label: string; text: string }[];
	/** The change of a text, line by line (`shownChange`), shown below the lines. It is not part of the one-line summary. */
	change?: string[];
	/** What stands over the change; "The change" where none is given. */
	heading?: string;
}

/** A tool as the registry takes it. `I` is the parsed input. */
export interface ToolDef<I> {
	name: string;
	/**
	 * Required for a tool that acts without calling a router through `ctx.caller` (a driver, a service, the notes live editor): the
	 * routers judge the policy themselves, a direct call does not. The registry judges it before `execute`, for the Assistant's turns
	 * and for MCP calls alike. A tool that only calls routers leaves it out.
	 */
	policy?: ToolPolicy | ((input: I) => ToolPolicy);
	description: string;
	/** The kind of card its result has in the chat. A built-in tool must say one (`BuiltinTool`); absent: `none`. */
	shows?: ResultKind;
	/** The class of the call (spec 2.3). A function when the class depends on the input. */
	risk: ToolRisk | ((input: I) => ToolRisk);
	input: ZodType<I>;
	/**
	 * The machine the call acts on, for the grant check and the approval card; undefined when no machine is involved. A tool that
	 * has no machine parameter and acts on the run's active machine (the computer toolset) returns `run.active`; without that, a
	 * call never counts as granted and Normal mode asks for each one.
	 */
	machine?(input: I, run: MachineRun): string | undefined;
	execute(input: I, ctx: ToolCtx): Promise<ToolResult>;
	/**
	 * What the card of a call that asks shows beside the tool's name, composed by the server from what it has stored. A
	 * `ToolFailure` or `NeoError` means there is nothing to ask: the model gets the reason and no card is shown.
	 */
	card?(
		input: I,
		call: string,
		read: { caller: ToolCtx["caller"] },
	): ApprovalCardData | Promise<ApprovalCardData>;
	/**
	 * The word the owner must have typed into the chat for a call to run without asking, where the level would run it (the name
	 * of the machine a move takes). Read from the stored messages at the call (`standsTyped`); without it the owner is asked
	 * with the card, every time. It plays no part over MCP, where the token's ceiling counts.
	 */
	asksUnlessTyped?(input: I): string;
	/**
	 * A tool for a chat with full rights only (Auto): below that a call of it is refused without asking. The model is told of
	 * it at every level, because the tool list of a conversation may not change (the API refuses the history then).
	 * Over MCP the token's ceiling is what counts, as for every tool.
	 */
	fullRights?: boolean;
	/**
	 * True for a tool whose result can carry screenshots (`ToolResult.shotIds`). Only these results are cleared when they get old
	 * (`screenshotClearing` in `messages.ts`); every other tool's results are kept for good. A tool that returns pictures and
	 * lacks the flag is simply not cleared, so its pictures stay in the model's context.
	 */
	returnsScreenshots?: boolean;
	/**
	 * A tool of Memory: the owner's own runs have it, never an API token, at any level, and never a run that is not the owner's
	 * own sign-in. `registerToolModules` sets it on every tool of a module that takes something of Memory (`isMemoryTool`).
	 */
	memory?: boolean;
	/**
	 * Registers the tool with the model provider as a provider-defined tool (the Anthropic computer toolset:
	 * `providerTool: (hooks) => anthropic.tools.computerToolset_20260801(hooks)`) instead of a plain function tool. The turn gives
	 * it the same wrapped `execute` and `toModelOutput` as a function tool, so approval, audit, Stop and the screenshot rules are
	 * the same. The provider's own schema validates the input first, then `input` does. `name` is the key the call comes back under.
	 */
	providerTool?(hooks: ProviderToolHooks): Tool;
}

/** A tool of neod's own: it says what its result looks like, so that a new one cannot be added without saying it. */
export type BuiltinTool<I> = ToolDef<I> & { shows: ResultKind };

/** Takes tools (spec 4: tools are registered through the registry). */
export interface ToolRegistry {
	registerTool<I>(tool: BuiltinTool<I>): void;
}

/** The services a tool module may use. Each lane adds the ones it needs. */
export type ToolDeps = Record<string, unknown>;

/** A module of tools: it registers its tools on the registry. `tools/index.ts` lists the modules. */
export type ToolModule = (registry: ToolRegistry, deps: ToolDeps) => void;

/**
 * A failure the model may read: its message goes to the model, the stored turn and the page (spec 5). Any other error gives
 * all three the fixed sentence "The tool failed." and writes the detail to the log.
 */
export class ToolFailure extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolFailure";
	}
}

// ---- The registry body ----

/** A part of the system prompt. The sections are joined in `order`, then by id. */
export interface PromptSection {
	id: string;
	order: number;
	text: string;
}

export type HookName = "beforeTurn" | "afterTurn";
export type Hook = (event: {
	chatId: string;
	runId: string;
}) => void | Promise<void>;
/** Where a failure goes that the owner is not shown the cause of. */
export type Logger = (
	message: string,
	detail: Record<string, unknown>,
	/** `info` for a line that is no failure (counts, never content); the default is an error. */
	level?: "info",
) => void;

/** What a context provider is given: the chat, the stored messages that lead to the owner's message (that one last), and a log. */
export interface TurnContext {
	chatId: string;
	history: StoredMessage[];
	log: Logger;
}
/** Says what the model should be told for this turn (memory, the date, house rules), or undefined for nothing. */
export type ContextProvider = (
	context: TurnContext,
) => Promise<string | undefined> | string | undefined;

/** The registry with the parts a tool module does not need: the extension points and the read side the harness uses. */
export interface Registry extends ToolRegistry {
	/** Takes any tool (the tests' too); `ToolRegistry`, which the modules get, asks for `shows`. */
	registerTool<I>(tool: ToolDef<I>): void;
	/** A part of the system prompt. Only for text that never changes from turn to turn; anything else is a context provider. */
	registerPromptSection(section: PromptSection): void;
	/** Runs before or after every turn. A failing hook is logged and never breaks the turn. */
	registerHook(name: HookName, hook: Hook): void;
	/**
	 * What a provider returns is stored as one `system` message directly under the owner's message (never in the system prompt,
	 * which would break the cached prefix). A failing provider is logged and left out.
	 */
	registerContextProvider(id: string, provider: ContextProvider): void;
	/** Every registered tool, by name. */
	tools(): ToolDef<unknown>[];
	tool(name: string): ToolDef<unknown> | undefined;
	/** The system prompt: every section in order. */
	systemPrompt(): string;
	runHooks(
		name: HookName,
		event: { chatId: string; runId: string },
		log: Logger,
	): Promise<void>;
	/** What all providers have to say for one turn, in the order of their ids, joined; undefined when none has anything. */
	turnContext(context: TurnContext): Promise<string | undefined>;
}

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * The registry of one server. It starts with the fixed rules as the first prompt section, and the date and the owner's house
 * rules as context providers (`options`). Tool modules (`tools/index.ts`) add the rest through `registerToolModules`.
 */
export function createRegistry(
	options: { houseRules?: () => string; clock?: () => number } = {},
): Registry {
	const tools = new Map<string, ToolDef<unknown>>();
	const sections = new Map<string, PromptSection>();
	const hooks: Record<HookName, Hook[]> = { beforeTurn: [], afterTurn: [] };
	const providers = new Map<string, ContextProvider>();

	const registry: Registry = {
		registerTool<I>(tool: ToolDef<I>) {
			if (!TOOL_NAME.test(tool.name))
				throw new Error(`invalid tool name: ${tool.name}`);
			if (tools.has(tool.name))
				throw new Error(`tool already registered: ${tool.name}`);
			const { policy } = tool;
			const registered: ToolDef<I> = policy
				? {
						...tool,
						execute: async (input, ctx) => {
							const needed =
								typeof policy === "function" ? policy(input) : policy;
							try {
								ctx.access(needed.app, needed.kind);
							} catch (error) {
								// The policy's sentence is for the owner and the model to read ("… Changes need a 2FA code."), not "The tool failed."
								if (error instanceof NeoError && error.code !== "INTERNAL")
									throw new ToolFailure(error.message);
								throw error;
							}
							return tool.execute(input, ctx);
						},
					}
				: tool;
			tools.set(tool.name, registered as ToolDef<unknown>);
		},
		registerPromptSection(section) {
			if (sections.has(section.id))
				throw new Error(`prompt section already registered: ${section.id}`);
			sections.set(section.id, section);
		},
		registerHook(name, hook) {
			hooks[name].push(hook);
		},
		registerContextProvider(id, provider) {
			if (providers.has(id))
				throw new Error(`context provider already registered: ${id}`);
			providers.set(id, provider);
		},
		tools: () =>
			[...tools.values()].sort((a, b) =>
				a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
			),
		tool: (name) => tools.get(name),
		systemPrompt: () =>
			[...sections.values()]
				.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
				.map((section) => section.text.trim())
				.join("\n\n"),
		async runHooks(name, event, log) {
			for (const hook of hooks[name]) {
				try {
					await hook(event);
				} catch (error) {
					log(`hook ${name} failed`, errorDetail(error));
				}
			}
		},
		async turnContext(context) {
			const parts: string[] = [];
			for (const id of [...providers.keys()].sort()) {
				try {
					const text = (await providers.get(id)?.(context))?.trim();
					if (text) parts.push(text);
				} catch (error) {
					context.log(`context provider ${id} failed`, errorDetail(error));
				}
			}
			return parts.length > 0 ? parts.join("\n\n") : undefined;
		},
	};

	registry.registerPromptSection({ id: "rules", order: 0, text: FIXED_RULES });
	registry.registerPromptSection({ id: "web", order: 1, text: WEB_RULES });
	registry.registerContextProvider(
		"date",
		dateProvider(options.clock ?? Date.now),
	);
	if (options.houseRules)
		registry.registerContextProvider(
			"house-rules",
			houseRulesProvider(options.houseRules),
		);
	return registry;
}

/** What goes to the log of a failure: the name and message of an error, never a request or a key. */
export function errorDetail(error: unknown): Record<string, unknown> {
	return error instanceof Error
		? { name: error.name, message: error.message }
		: { message: String(error) };
}

/** Registers every module of `tools/index.ts` (or the given list) on the registry. */
export function registerToolModules(
	registry: Registry,
	deps: ToolDeps,
	modules: ToolModule[] = toolModules,
): void {
	for (const register of modules) {
		// by what a module takes, not by what its tools are called: a new tool of Memory is one of Memory from its first day
		let ofMemory = false;
		const seen = new Proxy(deps, {
			get(target, key, receiver) {
				if (typeof key === "string" && MEMORY_DEP.test(key)) ofMemory = true;
				return Reflect.get(target, key, receiver);
			},
		});
		const own: ToolDef<unknown>[] = [];
		register(
			{
				...registry,
				registerTool(tool) {
					const def = { ...tool } as ToolDef<unknown>;
					registry.registerTool(def);
					own.push(def);
				},
			} as Registry,
			seen,
		);
		if (ofMemory) for (const def of own) def.memory = true;
	}
}

/** The names of the dependencies that hold what Memory keeps. */
const MEMORY_DEP = /^(memory|agentFiles)/;

/**
 * Whether a tool is one of Memory: it came with a module that takes something of Memory, it acts in the Memory app, or it is
 * named as Memory's tools are. Any one of these is enough.
 */
export function isMemoryTool(
	tool: Pick<ToolDef<unknown>, "name" | "memory" | "policy">,
): boolean {
	if (tool.memory || /^(memory|agent_files)_/.test(tool.name)) return true;
	if (typeof tool.policy !== "object") return false;
	return [tool.policy.app].flat().includes("memory");
}

/** The registry without the tools of Memory: what a run that is not the owner's own sign-in works with. */
export function withoutMemory(registry: Registry): Registry {
	return {
		...registry,
		tools: () => registry.tools().filter((tool) => !isMemoryTool(tool)),
		tool: (name) => {
			const tool = registry.tool(name);
			return tool && isMemoryTool(tool) ? undefined : tool;
		},
	};
}
