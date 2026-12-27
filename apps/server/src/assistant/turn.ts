import {
	type AssistantDataPart,
	AssistantModel,
	type AssistantSettings,
	AutonomyLevel,
	decideApproval,
	NeoError,
	type RunState,
	type ToolRisk,
} from "@neo/shared";
import { type Tool, tool, type UIMessageChunk } from "ai";
import {
	modelOutputOf,
	type RunnerResult,
	TOO_MANY_SCREENSHOTS,
	type ToModelDeps,
	toModelMessages,
	withHidden,
} from "./messages.js";
import { standsTyped } from "./pasted.js";
import {
	type ApprovalCardData,
	errorDetail,
	type Logger,
	type MachineRun,
	type ProviderToolHooks,
	type Registry,
	type ToolCtx,
	type ToolDef,
	ToolFailure,
} from "./registry.js";
import type { Runner, RunReason } from "./runner.js";
import type { Shots } from "./shots.js";
import { modelRows, type Store, type StoredMessage } from "./store.js";
import type { Usage } from "./usage.js";
import { withView } from "./views/index.js";
import {
	WEB_DENIED,
	WEB_LIMITS,
	type WebLimits,
	type WebUse,
	webAuditAction,
	webCallOf,
	webOffer,
	webScope,
} from "./web.js";

// One turn of the Assistant: the stored messages that lead to a leaf go to the model, and
// what the model does is stored step by step under that leaf. The turn owns the run row, the tool context of every call, the
// approval of calls by `decideApproval`, and the cost of each model call. It does not own the run slot, the stream route or the
// router: those are the callers' (lane A2).

/** One output call is bounded. The step limit is checked only before a call, so this is how far one call can go past it. */
const MAX_OUTPUT_TOKENS = 16_000;
/** What the model reads of a call of a tool that needs full rights while the chat has fewer. */
export const NEEDS_FULL_RIGHTS = "This needs the chat to be on Auto.";

/** A call that needs the owner (spec 2.3). The caller shows the card and answers. */
export interface ApprovalRequest {
	chatId: string;
	runId: string;
	toolCallId: string;
	tool: string;
	description: string;
	risk: ToolRisk;
	/** The machine the call acts on, when it acts on one. */
	machine?: string;
	/** The input the model gave, parsed. Shown on the card exactly. */
	input: unknown;
	/** What the server says about the call, for a tool that composes its card (`ToolDef.card`). */
	card?: ApprovalCardData;
}

/**
 * The owner's answer to a question, with the scope of it: `grantWeb` is true when the owner allowed web access for the whole
 * conversation ("Allow for this conversation", already stored on the chat); an allowed web call without it was allowed once.
 */
export interface OwnerAnswer {
	allowed: boolean;
	grantWeb: boolean;
}

export interface TurnDeps {
	store: Store;
	usage: Usage;
	shots: Shots;
	runner: Runner;
	registry: Registry;
	/** Read at the start of each turn: the step limit (`maxSteps`). */
	settings(): Pick<AssistantSettings, "maxSteps">;
	/** For tests: the run's budget of web uses (default `WEB_LIMITS`: 20 searches, 20 fetches, 5 uses a request). */
	webLimits?: WebLimits;
	log: Logger;
	/**
	 * The owner's session context for the tools: every guard of the existing routers applies through it. Made for each call, with the
	 * call's signal.
	 */
	caller(call: { chatId: string; signal: AbortSignal }): ToolCtx["caller"];
	/**
	 * The network access policy for a tool that does not call the routers (`ToolDef.policy`): judged on the context of the run's owner
	 * (the network and the session of the request that started the run). Throws the policy's `NeoError`.
	 */
	access(
		chatId: string,
		apps: Parameters<ToolCtx["access"]>[0],
		kind: Parameters<ToolCtx["access"]>[1],
	): void;
	/**
	 * Runs before every call whose class is `control` or `shell` (and one whose class cannot be told), after the owner allowed it and
	 * before the tool does anything: the transport rule and a signed-in session, audited like the terminal's refusals (spec
	 * 7.2). It waits for a sign-in when the login is too old, and throws when the call must not run (a `NeoError` becomes the
	 * tool's failure sentence). No tool has to call a gate itself for these classes.
	 */
	preflight(call: {
		chatId: string;
		risk: ToolRisk;
		signal: AbortSignal;
	}): Promise<void>;
	/**
	 * Writes an audit row with the actor `assistant` (spec 7); A2 supplies it over `writeAudit` (`auth/audit.ts`). The turn calls it
	 * once for every tool call that does not audit itself (`assistant.tool.ran|denied|stopped|refused <tool>`, target the machine or the chat
	 * id, never the input), and a tool calls it through `ctx.audit`. It may throw: the turn logs that and goes on.
	 */
	audit(chatId: string, action: string, target?: string): void;
	/** True while the owner has the console (take over). Default: false. */
	ownerControls?(chatId: string): boolean;
	/** True for a run of the owner's own sign-in (`ToolCtx.ownersRun`). */
	ownersRun?: boolean;
	/** Sends a data part to the chat stream and the page. */
	emit?(chatId: string, part: AssistantDataPart): void;
	/**
	 * Asks the owner whether a call may run, and resolves with the answer. It must resolve (false) when `signal` fires. Without it a
	 * call that needs the owner is denied. A plain `true` is an allowed call with no grant behind it ("Allow once").
	 */
	askOwner?(
		request: ApprovalRequest,
		signal: AbortSignal,
	): Promise<boolean | OwnerAnswer>;
	/** The run changed state: running, waiting for an approval, then done or failed. */
	onState?(event: { chatId: string; runId: string; state: RunState }): void;
	/**
	 * The page's own parts of a step (for example `data-step`: the screenshot and the place of the last console action), asked for
	 * when the step is complete and stored in the same message, after the model's parts. A reload then has what the live stream had.
	 * The model never reads them. `stepNo` counts from 1 in this run.
	 */
	stepParts?(event: {
		chatId: string;
		runId: string;
		stepNo: number;
		parts: StoredMessage["content"];
	}): StoredMessage["content"];
	/**
	 * The turn gives its listener for the chat's level, called when the owner changes it while the run goes on (the service calls
	 * it from `setLevel`). The service drops it with the run. Without it the turn still reads the level at every request.
	 */
	onLevelChange?(
		chatId: string,
		listener: (level: AutonomyLevel) => void,
	): void;
	/** The run chose the machine its tools act on (`machine_use`). */
	onMachine?(chatId: string, machine: string): void;
	/** A step was stored. `stepNo` counts from 1 in this run. */
	onStep?(event: {
		chatId: string;
		runId: string;
		stepNo: number;
		message: StoredMessage;
	}): void;
	/** What the model reads of an owner's message that carries more than text. */
	userContent?: ToModelDeps["userContent"];
	/**
	 * Awaited after a step that asked for tools has been stored, before the next model call: the step boundary where the owner's
	 * take-over holds the run. It must resolve when the run is stopped. A throw is logged and the run goes on. Not called after the
	 * last step of a run.
	 */
	stepBoundary?(chatId: string): Promise<void> | void;
}

export interface StartOptions {
	/**
	 * A continuation after a run ended at the step limit: this many more model calls (A2 passes 30) instead of the setting. The
	 * leaf is the last stored step, not an owner's message, so no context note is made.
	 */
	extraSteps?: number;
	/** For tests: how long a stop waits for a tool that ignores its signal. */
	stopGraceMs?: number;
}

export interface TurnResult {
	runId: string;
	status: "complete" | "stopped" | "failed";
	reason?: RunReason | "store-error";
	error?: string;
	/** Model calls that finished a step in this run. */
	steps: number;
}

export interface TurnHandle {
	runId: string;
	uiStream: ReadableStream<UIMessageChunk>;
	/** Resolves when everything the turn produced is stored. Never rejects. */
	done: Promise<TurnResult>;
	stop(): void;
}

const text = (value: string) => [{ type: "text", text: value }];

/** The one sentence the owner reads for each reason a run failed (the stored `error` part's `message`). */
export function failureMessage(reason: RunReason, maxSteps: number): string {
	switch (reason) {
		case "step-limit":
			return `The Assistant stopped after ${maxSteps} steps without finishing.`;
		case "output-limit":
			return "The answer was cut off at the output limit.";
		case "no-key":
			return "No Anthropic API key is set. Add one in the Assistant settings.";
		case "request-too-large":
			return TOO_MANY_SCREENSHOTS;
		case "model-refused":
			return "The model declined to continue. Rephrase your request or start a new chat.";
		case "model-error":
			return "The model call failed. Try again; if it keeps failing, check the API key in the settings.";
		// No default: a new reason fails the type check here until it has its sentence.
	}
}

/** Runs the model on the line of messages that ends at `leafId`, and stores what it produces under that leaf. */
export async function startTurn(
	deps: TurnDeps,
	chatId: string,
	leafId: string,
	options: StartOptions = {},
): Promise<TurnHandle> {
	const { store, registry, log } = deps;
	const chat = store.getChat(chatId);
	if (!chat) throw new NeoError("NOT_FOUND", "no such chat");
	// An unknown model is refused before anything is stored or sent.
	const chosen = AssistantModel.safeParse(chat.model);
	if (!chosen.success)
		throw new NeoError("INVALID", `unknown model ${chat.model}`);
	const model = chosen.data;
	let history = store.path(chatId, leafId);
	if (history.length === 0)
		throw new NeoError("NOT_FOUND", "no such message in this chat");

	const run = store.createRun(chatId);
	const state = (next: RunState) => {
		store.updateRun(run.id, { state: next });
		store.setChatState(chatId, next);
		deps.onState?.({ chatId, runId: run.id, state: next });
	};
	state("running");
	let steps = 0;
	let leaf = leafId;
	let storeError: unknown;
	const abort = new AbortController();

	try {
		await registry.runHooks("beforeTurn", { chatId, runId: run.id }, log);
		// What the context providers have for this turn is stored as a system note directly under the owner's message, and the
		// turn runs on that row: the request then reads user, system, and the answer follows. Never in the system prompt.
		if (
			options.extraSteps === undefined &&
			history[history.length - 1]?.role === "user"
		) {
			const note = await registry.turnContext({
				chatId,
				history: modelRows(history, (message) => log(message, {})),
				log,
			});
			if (note) {
				const stored = store.append(chatId, leaf, {
					role: "system",
					content: text(note),
					runId: run.id,
				});
				history = [...history, stored];
				leaf = stored.id;
			}
		}
		const messages = await toModelMessages(
			modelRows(history, (message) => log(message, {})),
			{
				readShot: (id) => deps.shots.read(id),
				userContent: deps.userContent,
			},
		);

		// Web access (web access spec 4): "Allow once" grants it until this run ends; the conversation's grant is on the chat. The
		// budget counts what the stored steps of this run show was used.
		// The level at which "Allow once" was given, or null while the run has no such grant.
		let webRunGrantLevel: AutonomyLevel | null = null;
		const webUsed: WebUse = { searches: 0, fetches: 0 };
		const webLimits = deps.webLimits ?? WEB_LIMITS;
		const levelNow = (): AutonomyLevel => {
			const level = AutonomyLevel.safeParse(store.getChat(chatId)?.level);
			return level.success ? level.data : "ask";
		};
		// Whether the run holds "Allow once". The owner's switch to Ask ends a grant that was given at another level at once: the
		// stricter mode takes effect immediately. A grant given in Ask stays until the run ends.
		const webRunGranted = () => {
			if (
				webRunGrantLevel !== null &&
				webRunGrantLevel !== "ask" &&
				levelNow() === "ask"
			)
				webRunGrantLevel = null;
			return webRunGrantLevel !== null;
		};
		// The service tells the run when the chat's level changes, so the switch to Ask takes the run grant away at once, also while a
		// long client tool call is running and no request or `web_access` call reads the level (an Ask -> Normal round trip in that
		// time would otherwise leave the grant standing). `webRunGranted` stays as the check at the next request.
		deps.onLevelChange?.(chatId, (level) => {
			if (level === "ask" && webRunGrantLevel !== "ask")
				webRunGrantLevel = null;
		});
		// Read at every request, not once: the level and the grant can change while the run goes on.
		const webNow = () => {
			const current = store.getChat(chatId);
			const scope = webScope({
				level: levelNow(),
				conversationGranted: current?.webGranted ?? false,
				runGranted: webRunGranted(),
			});
			return { scope, offer: webOffer(scope, webUsed, webLimits) };
		};

		let activeMachine: string | undefined;
		const machines: ToolCtx["machines"] = {
			granted: (name) =>
				store.getChat(chatId)?.grantedMachines.includes(name) ?? false,
			created: (name) => store.grantMachine(chatId, name),
			active: () => activeMachine,
			setActive: (name) => {
				activeMachine = name;
				try {
					deps.onMachine?.(chatId, name);
				} catch (error) {
					log("the machine of a run could not be reported", errorDetail(error));
				}
			},
		};
		// The audit of every call (spec 7.1), written when the call is over (`onToolCall`): the tool's name and what became of it,
		// never its input. The calls that wrote a row of their own through `ctx.audit` are left out here: the tool's row stands for
		// the call, so a call has exactly one row. The machine of a call is what `classify` found, else the row is about the chat.
		const audited = new Set<string>();
		const machineOf = new Map<string, string>();
		// The calls the gate before the tool refused (or could not decide): the tool never ran, so the row says "refused".
		const refused = new Set<string>();
		// The class of each call, read once (when the owner is asked) and used again by the gate, so that both see the same value. A
		// provider tool is read on its schema-checked input: its raw input may read differently.
		const classes = new Map<string, ReturnType<typeof classify>>();
		const classOf = (
			def: ToolDef<unknown>,
			toolCallId: string,
			input: unknown,
		) => {
			const known = classes.get(toolCallId);
			if (known) return known;
			let subject = input;
			if (def.providerTool) {
				const checked = def.input.safeParse(input);
				if (checked.success) subject = checked.data;
			}
			const found = classify(def, subject, log, { active: activeMachine });
			classes.set(toolCallId, found);
			return found;
		};
		const auditCall = (action: string, target: string | undefined) => {
			try {
				deps.audit(chatId, action, target);
			} catch (error) {
				// An audit that cannot be written must not break the run: the call has been made, and it is logged.
				log(
					"the audit of a tool call could not be written",
					errorDetail(error),
				);
			}
		};

		// A tool that needs full rights is declared at every level and refused below Auto: the tool list of a conversation may
		// not change, or its history is no longer a request the API accepts.
		const lacksRights = (def: ToolDef<unknown>) =>
			def.fullRights === true && levelNow() !== "auto";

		const tools: Record<string, Tool> = {};
		for (const def of registry.tools()) {
			const hooks: ProviderToolHooks = {
				execute: async (input: unknown, callOptions) => {
					// The level can have changed since the call was asked for.
					if (lacksRights(def)) {
						refused.add(callOptions.toolCallId);
						throw new ToolFailure(NEEDS_FULL_RIGHTS);
					}
					// A provider-defined tool is first checked by the provider's own schema; this is ours.
					let parsed = input;
					if (def.providerTool) {
						const checked = def.input.safeParse(input);
						if (!checked.success)
							throw new ToolFailure("The input of this call is not valid.");
						parsed = checked.data;
					}
					const signal = callOptions.abortSignal ?? abort.signal;
					// The gate of the classes that act like a shell, before the tool does anything (spec 7.2). A class that cannot
					// be told is gated too.
					const { risk, failed } = classOf(def, callOptions.toolCallId, parsed);
					if (failed || !UNGATED.has(risk)) {
						try {
							await deps.preflight({ chatId, risk, signal });
						} catch (error) {
							// The tool did not run (a Stop is told apart by the runner: its outcome stays `stopped`).
							refused.add(callOptions.toolCallId);
							if (error instanceof NeoError && error.code !== "INTERNAL")
								throw new ToolFailure(error.message);
							throw error;
						}
					}
					// how long the tool itself ran: the wait for the owner and the gate are not in it
					const began = performance.now();
					const result = await def.execute(parsed, {
						chatId,
						runId: run.id,
						callId: callOptions.toolCallId,
						ownersRun: deps.ownersRun === true,
						keepsView: true,
						signal,
						caller: deps.caller({ chatId, signal }),
						access: (apps, kind) => deps.access(chatId, apps, kind),
						audit: (action, target) => {
							audited.add(callOptions.toolCallId);
							deps.audit(chatId, action, target);
						},
						machines,
						shots: {
							save: (png, meta) =>
								deps.shots.save(png, { chatId, runId: run.id, ...meta }),
						},
						ownerControls: () => deps.ownerControls?.(chatId) ?? false,
						...(def.fullRights
							? { stillAllowed: () => !lacksRights(def) }
							: {}),
						emit: (part) => deps.emit?.(chatId, part),
						web: {
							// What is left is what the next request offers: a tool with fewer uses left than a request carries is not offered.
							status: () => {
								const now = webNow();
								return {
									scope: now.scope,
									searchesLeft:
										now.offer.search > 0
											? Math.max(0, webLimits.searchesPerRun - webUsed.searches)
											: 0,
									fetchesLeft:
										now.offer.fetch > 0
											? Math.max(0, webLimits.fetchesPerRun - webUsed.fetches)
											: 0,
								};
							},
						},
					});
					// The view is part of this call's result: it is stored and dropped with it, and the model is given the text alone.
					return withView(
						def.shows ?? "none",
						def.name,
						withHidden(result),
						performance.now() - began,
						(error) =>
							log("the view of a result could not be made", {
								tool: def.name,
								...errorDetail(error),
							}),
					);
				},
				// What the model reads of the result: the text fenced as data, and the screenshots as pictures.
				toModelOutput: ({ output }) =>
					modelOutputOf(def.name, output as RunnerResult, (id) =>
						deps.shots.read(id),
					),
			};
			tools[def.name] = def.providerTool
				? def.providerTool(hooks)
				: (tool({
						description: def.description,
						inputSchema: def.input,
						...hooks,
					}) as Tool);
		}

		/** Whether the owner typed the word in a message of this line of the chat: their own messages only, never what was pasted. */
		const typedByOwner = (word: string) =>
			store
				.path(chatId, leaf)
				.some(
					(message) =>
						message.role === "user" &&
						message.content.some(
							(part) => part.type === "text" && standsTyped(part, word),
						),
				);

		const decide = async (
			call: { toolName: string; toolCallId: string; input: unknown },
			signal: AbortSignal,
		): Promise<"run" | "deny" | { deny: string }> => {
			const def = registry.tool(call.toolName);
			if (!def) return "deny";
			// nothing to ask the owner about: the call cannot run at this level
			if (lacksRights(def)) return { deny: NEEDS_FULL_RIGHTS };
			// The machine is asked for at the call, not before the turn: `machine_use` of an earlier call of this run has taken effect.
			const { risk, machine } = classOf(def, call.toolCallId, call.input);
			if (machine !== undefined) machineOf.set(call.toolCallId, machine);
			const current = store.getChat(chatId);
			const level = AutonomyLevel.safeParse(current?.level);
			// "Allow once" holds until the run ends, whatever the level: a second call for the web in this run is not asked again.
			if (risk === "web" && webRunGranted()) return "run";
			const decision = decideApproval({
				level: level.success ? level.data : "ask",
				risk,
				machineGranted:
					machine !== undefined &&
					(current?.grantedMachines.includes(machine) ?? false),
				webGranted: current?.webGranted ?? false,
			});
			// a tool that wants a typed name runs unasked only when the owner typed it, whatever else would let it run
			let asks = risk;
			if (decision === "run") {
				if (!def.asksUnlessTyped) return "run";
				const input = def.input.safeParse(call.input);
				if (!input.success) return "deny";
				const word = def.asksUnlessTyped(input.data);
				if (typedByOwner(word)) return "run";
				// asked every time: an answer to this card grants nothing for later calls
				asks = "always";
			}
			if (!deps.askOwner) {
				log("a call needs the owner and no one can be asked", {
					tool: call.toolName,
				});
				return "deny";
			}
			let card: ApprovalCardData | undefined;
			if (def.card) {
				const checked = def.input.safeParse(call.input);
				if (!checked.success) return "deny";
				try {
					card = await def.card(checked.data, call.toolCallId, {
						caller: deps.caller({ chatId, signal }),
					});
				} catch (error) {
					if (error instanceof NeoError || error instanceof ToolFailure)
						return { deny: error.message };
					log("a tool could not compose its card", {
						tool: call.toolName,
						...errorDetail(error),
					});
					return "deny";
				}
			}
			state("waiting");
			try {
				const answer = await deps.askOwner(
					{
						chatId,
						runId: run.id,
						toolCallId: call.toolCallId,
						tool: call.toolName,
						description: def.description,
						risk: asks,
						...(machine !== undefined && { machine }),
						input: call.input,
						...(card && { card }),
					},
					signal,
				);
				const { allowed, grantWeb } =
					typeof answer === "boolean"
						? { allowed: answer, grantWeb: false }
						: answer;
				if (allowed && !signal.aborted) {
					// The answer carries its scope: an allowed web call that is not a grant for the conversation was allowed once, so the
					// run holds the grant, whatever the chat stored from an earlier answer. It is noted at the level of the answer.
					if (risk === "web" && !grantWeb) webRunGrantLevel = levelNow();
					return "run";
				}
				return risk === "web" ? { deny: WEB_DENIED } : "deny";
			} finally {
				if (!signal.aborted) state("running");
			}
		};

		const maxSteps = options.extraSteps ?? deps.settings().maxSteps;
		const handle = deps.runner.run({
			model,
			system: registry.systemPrompt(),
			messages,
			tools,
			screenshotTools: registry
				.tools()
				.filter((def) => def.returnsScreenshots === true)
				.map((def) => def.name),
			abortSignal: abort.signal,
			maxSteps,
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			stopGraceMs: options.stopGraceMs,
			toolApproval: decide,
			web: {
				offer: () => webNow().offer,
				// What the API did on its own (a search or a fetch), read from the response blocks as they arrive: one audit row for
				// each, and the budget of the run. A call that failed counts too: its query or address went out all the same.
				onUse: ({ toolName, input }) => {
					const call = webCallOf(toolName, input);
					if (!call) return;
					if (call.kind === "search") webUsed.searches += 1;
					else webUsed.fetches += 1;
					auditCall(webAuditAction(call), chatId);
				},
			},
			onToolCall(call) {
				if (audited.has(call.toolCallId)) return;
				// A call the gate refused did not run: the runner calls that outcome `ran` (the refusal is the tool's failure sentence).
				const outcome =
					call.outcome === "ran" && refused.has(call.toolCallId)
						? "refused"
						: call.outcome;
				auditCall(
					`assistant.tool.${outcome} ${call.toolName}`,
					machineOf.get(call.toolCallId) ?? chatId,
				);
			},
			async onStep(step) {
				if (storeError !== undefined) return;
				try {
					let extra: StoredMessage["content"] = [];
					try {
						extra =
							deps.stepParts?.({
								chatId,
								runId: run.id,
								stepNo: steps + 1,
								parts: step.parts,
							}) ?? [];
					} catch (error) {
						// The page's parts are a convenience: a step is stored without them rather than not at all.
						log("the page's parts of a step failed", errorDetail(error));
					}
					const [message] = store.appendMany(chatId, leaf, [
						{
							role: "assistant",
							content: [...step.parts, ...extra],
							status: "complete",
							runId: run.id,
						},
					]);
					if (!message) return;
					leaf = message.id;
					steps += 1;
					store.updateRun(run.id, { steps });

					deps.onStep?.({ chatId, runId: run.id, stepNo: steps, message });
				} catch (error) {
					// A step that cannot be stored stops the turn: the steps after it could not be stored under it.
					storeError = error;
					abort.abort();
					return;
				}
				if (step.finishReason !== "tool-calls" || !deps.stepBoundary) return;
				try {
					await deps.stepBoundary(chatId);
				} catch (error) {
					log("the step boundary failed", errorDetail(error));
				}
			},
			onUsage(usage) {
				const cost = deps.usage.record(chatId, model, usage, run.id);
				deps.emit?.(chatId, {
					type: "data-cost",
					data: {
						chatId,
						costMicros: cost.chatMicros,
						monthMicros: cost.monthMicros,
						contextTokens: cost.contextTokens,
					},
				});
			},
			log,
		});

		// The one end of a turn, on every path: the run row, the chat's state, the hooks.
		const finish = async (
			result: Omit<TurnResult, "runId" | "steps">,
			runState: "done" | "failed",
		): Promise<TurnResult> => {
			store.updateRun(run.id, { state: runState, steps, ended: true });
			store.setChatState(chatId, "idle");
			deps.onState?.({ chatId, runId: run.id, state: runState });
			await registry.runHooks("afterTurn", { chatId, runId: run.id }, log);
			return { runId: run.id, steps, ...result };
		};

		const done = handle.outcome
			.then(async (outcome): Promise<TurnResult> => {
				if (storeError !== undefined) {
					log("the answer could not be stored", errorDetail(storeError));
					return finish(
						{
							status: "failed",
							reason: "store-error",
							error: "The answer could not be saved.",
						},
						"failed",
					);
				}
				if (outcome.status !== "complete") {
					// A cut-short turn is kept as its text only: an unfinished thinking block has no signature and could not be sent
					// back. With no text it is an empty placeholder that marks how the turn ended; the page reads the banner from it.
					const banner: StoredMessage["content"] =
						outcome.status === "failed"
							? [
									{
										type: "error",
										reason: outcome.reason ?? "model-error",
										// The sentence the page draws: fixed per reason. `text` is the cause as the run saw it (for a model
										// error the API's own words) and is not drawn. `say`: a sentence of the runner's own, for a cause that asks
										// for something else than the reason's fixed one.
										message:
											outcome.say ??
											failureMessage(outcome.reason ?? "model-error", maxSteps),
										text: outcome.error ?? "",
									},
									// The page reads the step-limit banner ("continue with 30 more steps") from this stored part.
									...(outcome.reason === "step-limit"
										? [
												{
													type: "data-step-limit",
													data: { steps, limit: maxSteps },
												},
											]
										: []),
								]
							: [];
					try {
						const placeholder = store.append(chatId, leaf, {
							role: "assistant",
							content: [...text(outcome.partialText), ...banner],
							status: outcome.status,
							runId: run.id,
						});
						leaf = placeholder.id;
					} catch (error) {
						log("the answer could not be stored", errorDetail(error));
					}
				}
				return finish(
					{
						status: outcome.status,
						...(outcome.reason && { reason: outcome.reason }),
						...(outcome.error && { error: outcome.error }),
					},
					outcome.status === "failed" ? "failed" : "done",
				);
			})
			.catch(async (error: unknown): Promise<TurnResult> => {
				// A runner that threw reported no outcome, or the end of the turn could not be stored: the turn still ends, `done`
				// never rejects, and the cause goes to the log.
				log("the turn ended with an error", errorDetail(error));
				const failed = {
					status: "failed" as const,
					reason: "model-error" as const,
					error: "The model call failed.",
				};
				try {
					return await finish(failed, "failed");
				} catch (again) {
					log("the end of the turn could not be stored", errorDetail(again));
					return { runId: run.id, steps, ...failed };
				}
			});

		return {
			runId: run.id,
			uiStream: handle.uiStream,
			done,
			stop: () => handle.stop(),
		};
	} catch (error) {
		// A turn that did not get going is over too: its run ends here, and the error goes on.
		store.updateRun(run.id, { state: "failed", ended: true });
		store.setChatState(chatId, "idle");
		deps.onState?.({ chatId, runId: run.id, state: "failed" });
		throw error;
	}
}

/**
 * The class of one call and the machine it acts on. `run.active` is the machine `machine_use` set, for a tool that acts on it
 * without naming it (the computer toolset). A tool that cannot say is treated as always-ask (it fails safe), and `failed` says so,
 * so that the gate of the shell classes applies to it as well.
 */
function classify(
	def: ToolDef<unknown>,
	input: unknown,
	log: Logger,
	run: MachineRun,
): { risk: ToolRisk; machine?: string; failed?: true } {
	try {
		const risk = typeof def.risk === "function" ? def.risk(input) : def.risk;
		const machine = def.machine?.(input, run);
		return machine === undefined ? { risk } : { risk, machine };
	} catch (error) {
		log("a tool could not classify its call", {
			tool: def.name,
			...errorDetail(error),
		});
		return { risk: "always", failed: true };
	}
}

/**
 * The classes that need no gate before they run. Every other value (`control`, `shell`, and anything that is not a class) is gated:
 * a class the gate does not know is not waved through.
 */
const UNGATED: ReadonlySet<ToolRisk> = new Set([
	"read",
	"safe",
	"always",
	"web",
]);
