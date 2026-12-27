import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AssistantDataPart,
	AssistantModel,
	AutonomyLevel,
	RunState,
} from "@neo/shared";
import type { UIMessageChunk } from "ai";
import {
	type FakeAnthropic,
	startFakeAnthropic,
} from "../../../tests/support/fake-anthropic/server.js";
import { createRegistry, type ToolDef } from "../src/assistant/registry.js";
import { createRunner } from "../src/assistant/runner.js";
import { createShots } from "../src/assistant/shots.js";
import { createStore, type StoredMessage } from "../src/assistant/store.js";
import { webTools } from "../src/assistant/tools/web.js";
import {
	type ApprovalRequest,
	type StartOptions,
	startTurn,
	type TurnDeps,
	type TurnHandle,
	type TurnResult,
} from "../src/assistant/turn.js";
import { createUsage } from "../src/assistant/usage.js";
import { runMigrations } from "../src/db/migrate.js";
import { openDb } from "../src/db/open.js";

export const TEST_KEY = "sk-test-key";

export interface HarnessOptions {
	level?: AutonomyLevel;
	model?: AssistantModel;
	maxSteps?: number;
	// biome-ignore lint/suspicious/noExplicitAny: a test passes tools of different input types
	tools?: ToolDef<any>[];
	houseRules?: () => string;
	/** The key the runner reads. Undefined: no key is set. */
	apiKey?: string | undefined;
	askOwner?: TurnDeps["askOwner"];
	ownerControls?: () => boolean;
	stopGraceMs?: number;
	/** For tests: the bounds of one request (pictures, bytes). Default: the production bounds. */
	requestLimits?: { maxImages: number; maxBytes: number };
	/** The gate before a `control` or `shell` call. Default: lets the call through (and `preflights` records it). */
	preflight?: TurnDeps["preflight"];
	/** The data parts the service stores with each step (the step part of a screenshot and a console action). */
	stepParts?: TurnDeps["stepParts"];
	/** The budget of web uses of a run (web access spec 4.2). Default: the production one. */
	webLimits?: TurnDeps["webLimits"];
	/** Registers the `web_access` tool (the gate of web access). Default: false. */
	web?: boolean;
	/** The fake refuses an assistant turn that comes back other than it was answered. Default: true. */
	strictHistory?: boolean;
}

/**
 * The Assistant core against the fake Anthropic: a real database in memory, the real AI SDK runner, the real stores, and a
 * registry with the tools a test gives. Nothing here is mocked except the model's server.
 */
export async function createHarness(options: HarnessOptions = {}) {
	const fake: FakeAnthropic = await startFakeAnthropic(0, {
		expectKey: TEST_KEY,
		...(options.strictHistory === false && { strictHistory: false }),
	});
	const db = openDb(":memory:");
	runMigrations(db);
	const dir = mkdtempSync(join(tmpdir(), "neo-assistant-"));
	const clock = { now: Date.UTC(2026, 10, 21, 10, 0, 0) };
	const tick = () => (clock.now += 1);
	const store = createStore(db, tick);
	const usage = createUsage(db, tick);
	const shots = createShots(db, join(dir, "shots"), tick);
	const registry = createRegistry({
		houseRules: options.houseRules,
		clock: () => clock.now,
	});
	for (const tool of options.tools ?? []) registry.registerTool(tool);
	if (options.web) webTools(registry, {});
	const runner = createRunner({
		apiKey: () => ("apiKey" in options ? options.apiKey : TEST_KEY),
		baseURL: `${fake.url}/v1`,
		...(options.requestLimits && { limits: options.requestLimits }),
	});
	const logs: {
		message: string;
		detail: Record<string, unknown>;
		level?: "info";
	}[] = [];
	const states: RunState[] = [];
	const steps: { stepNo: number; message: StoredMessage }[] = [];
	const emitted: AssistantDataPart[] = [];
	const audits: { action: string; target?: string }[] = [];
	const preflights: { chatId: string; risk: string }[] = [];
	const asked: ApprovalRequest[] = [];
	const machines: string[] = [];
	const hooks: string[] = [];
	registry.registerHook("beforeTurn", () => {
		hooks.push("before");
	});
	registry.registerHook("afterTurn", () => {
		hooks.push("after");
	});
	let levelListener: ((level: AutonomyLevel) => void) | undefined;
	const settings = { maxSteps: options.maxSteps ?? 150 };
	const deps: TurnDeps = {
		store,
		access: () => undefined,
		usage,
		shots,
		runner,
		registry,
		settings: () => settings,
		log: (message, detail, level) =>
			logs.push({ message, detail, ...(level && { level }) }),
		caller: () => ({}) as ReturnType<TurnDeps["caller"]>,
		preflight: async (call) => {
			preflights.push({ chatId: call.chatId, risk: call.risk });
			await options.preflight?.(call);
		},
		audit: (_chatId, action, target) => audits.push({ action, target }),
		ownerControls: () => options.ownerControls?.() ?? false,
		emit: (_chatId, part) => emitted.push(part),
		askOwner: options.askOwner
			? (request, signal) => {
					asked.push(request);
					return (options.askOwner as NonNullable<TurnDeps["askOwner"]>)(
						request,
						signal,
					);
				}
			: undefined,
		onState: (event) => states.push(event.state),
		onStep: (event) => steps.push(event),
		onMachine: (_chatId, machine) => machines.push(machine),
		onLevelChange: (_chatId, listener) => {
			levelListener = listener;
		},
		...(options.stepParts && { stepParts: options.stepParts }),
		...(options.webLimits && { webLimits: options.webLimits }),
	};
	const chat = store.createChat({
		model: options.model ?? "claude-sonnet-5-6",
		level: options.level ?? "normal",
	});

	/** Stores the owner's message under the chat's leaf and starts the turn on it. */
	async function start(
		text: string,
		startOptions: StartOptions = {},
		onChunk?: (chunk: UIMessageChunk, stop: () => void) => void,
	) {
		const leaf = store.getChat(chat.id)?.leafId ?? null;
		const user = store.append(chat.id, leaf, {
			role: "user",
			content: [{ type: "text", text }],
		});
		return begin(user.id, startOptions, onChunk);
	}

	/** Starts a turn on a leaf (a continuation uses the last stored step). `onChunk` sees each chunk the page would, with a stop. */
	async function begin(
		leafId: string,
		startOptions: StartOptions = {},
		onChunk?: (chunk: UIMessageChunk, stop: () => void) => void,
	) {
		const handle: TurnHandle = await startTurn(deps, chat.id, leafId, {
			stopGraceMs: options.stopGraceMs,
			...startOptions,
		});
		const chunks: UIMessageChunk[] = [];
		const drained = (async () => {
			const reader = handle.uiStream.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				chunks.push(value);
				onChunk?.(value, () => handle.stop());
			}
		})().catch(() => undefined);
		return { handle, chunks, drained };
	}

	/** `start`, then waits until everything is stored. */
	async function send(text: string, startOptions: StartOptions = {}) {
		const started = await start(text, startOptions);
		const result: TurnResult = await started.handle.done;
		await started.drained;
		return { ...started, result };
	}

	/** The owner's switch of the chat's level, as the service does it: stored, then the active run is told. */
	const setLevel = (level: AutonomyLevel) => {
		store.setLevel(chat.id, level);
		levelListener?.(level);
	};

	/** The stored line of the chat, oldest first. */
	const stored = () => {
		const leaf = store.getChat(chat.id)?.leafId;
		return leaf ? store.path(chat.id, leaf) : [];
	};

	return {
		fake,
		db,
		store,
		usage,
		shots,
		registry,
		chat,
		deps,
		logs,
		states,
		steps,
		emitted,
		audits,
		preflights,
		asked,
		machines,
		hooks,
		settings,
		clock,
		start,
		begin,
		send,
		setLevel,
		stored,
		async close() {
			await fake.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;
