import { join } from "node:path";
import type { HostShell } from "@neo/host";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { FollowSocket } from "../access/follow.js";
import type { AppService } from "../apps/service.js";
import { writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import type { Db } from "../db/open.js";
import type { FilesGateDeps } from "../files/gate.js";
import type { MemoryChanges } from "../memory/changes.js";
import type { PageAssist } from "../memory/pages/assist.js";
import type { MemoryTools } from "../memory/tools.js";
import type { NotesService } from "../notes/events.js";
import { appRouter } from "../routers/index.js";
import type { SecretStore } from "../secrets/store.js";
import { checkKeyOverHttp, createApiKeys } from "./apikey.js";
import { ATTACHMENT_PROMPT } from "./attachments/model.js";
import { registerAttachmentRoutes } from "./attachments/routes.js";
import { ATTACHMENTS_DIR, createAttachments } from "./attachments/store.js";
import type { ShellGate } from "./gates.js";
import {
	createMemory,
	memoryProvider,
	type Memory as Notes,
} from "./memory.js";
import { ownerOfContext } from "./owner.js";
import {
	createRegistry,
	errorDetail,
	type Logger,
	type Registry,
	registerToolModules,
	type ToolModule,
} from "./registry.js";
import { createRunner, keyFromSecrets } from "./runner.js";
import { type AssistantService, createService } from "./service.js";
import { readAssistantSettings } from "./settings.js";
import { createShots, SHOTS_DIR } from "./shots.js";
import { registerShotsRoute } from "./shots-route.js";
import { sweepInterrupted } from "./slot.js";
import { createStore } from "./store.js";
import { registerChatStream } from "./stream.js";
import type { AgentFilesDeps } from "./tools/agent-files.js";
import { shellModule } from "./tools/shell.js";
import type { VmToolDeps } from "./tools/vm.js";
import { createUsage } from "./usage.js";

// The Assistant, assembled for `app.ts` (spec 4): the stores, the registry and the runner over the service, and the plain HTTP routes
// that are not tRPC. `createAssistant` is what `app.ts` calls; everything else in this folder takes what it needs by argument.

/** What `AppDeps.assistant` may replace (tests, and `main` for the folder of the files). */
export interface AssistantOptions {
	/** One folder for the screenshots and the files (`NEO_ASSISTANT_DIR`); the real install keeps them under /var/lib/neo/assistant. */
	dir?: string;
	/** The Anthropic address and `fetch` (tests: the fake Anthropic). */
	baseURL?: string;
	fetch?: typeof fetch;
	/** Replaces the key lookup (tests). */
	apiKey?: () => string | undefined;
	/** How long a stop waits for a tool that ignores its signal. */
	stopGraceMs?: number;
	/** How often a run looks whether its session has ended (tests make it short). */
	sessionPollMs?: number;
	/** The chat stream's keep-alive comment interval. */
	keepAliveMs?: number;
	/** Tool modules added after the built-in ones (tests register their own tools here). */
	toolModules?: ToolModule[];
	/** Replaces the host's shell for the `host_shell` tool (tests: a fake that runs nothing). */
	hostShell?: HostShell;
	/** For tests: receives the assembled Assistant (its service and gate) when the app is made. */
	expose?(assistant: Assistant): void;
}

export interface AssistantWiringDeps extends FilesGateDeps {
	db: Db;
	clock: () => number;
	secrets: SecretStore;
	log: Logger;
	/** The context of a request, as tRPC would build it. */
	makeContext(request: FastifyRequest): Context;
	/** The feature `assistant` is on. */
	enabled(): boolean;
	/** The host's shell (`host.shell`): only the real host with a login user has one, and only then is `host_shell` offered. */
	hostShell?: HostShell;
	/**
	 * What some tool modules need beyond the database and the gate, each given only while its feature is on (`app.ts` leaves it out
	 * otherwise). The Notes tools read the store and the live editor of open pages; the Docker tools clean their output with the
	 * secret values of a stack; the VM tools drive the guest through the VM driver. None of these is the secret store.
	 */
	notes?: Pick<NotesService, "store" | "events" | "live">;
	dockerSecretValues?: (stack: string) => string[];
	/** The app builder's service: `container_exec` and the class of its calls need it. Given only while Docker is on. */
	apps?: AppService;
	vmDriver?: VmToolDeps["driver"];
	/** Memory's shared folder; given only while Memory is on. */
	agentFiles?: AgentFilesDeps;
	/** What the memory tools answer; given only while Memory is on. */
	memoryTools?: MemoryTools;
	/** The notes with their facts; given with `memoryTools`. */
	memoryNotes?: Notes;
	/** Memory's pages in Notes: read, written and taken away on the owner's click. Absent while Notes is off. */
	memoryPages?: PageAssist;
	/** Corrections and deletions of facts; given with `memoryTools`. */
	memoryChanges?: MemoryChanges;
	/** See `AssistantDeps.stepStored`. */
	stepStored?: () => void;
	/** See `AssistantDeps.chatRemoved`. */
	chatRemoved?: (chatId: string) => void;
	/** The feature `app-login` is on: the tools around sign-in with neod are offered. */
	appLogin?: boolean;
	options?: AssistantOptions;
}

export interface Assistant {
	service: AssistantService;
	/** The tools every part of the app shares: the chat's turn, and `/mcp` for API tokens. */
	registry: Registry;
	shellGate: ShellGate;
	/** Ends runs that the last process left active. Call once at start. */
	start(): void;
	/** Stops the run, if any, and waits (bounded) until it is stored. */
	stop(): Promise<void>;
	/** The routes that are not tRPC: the chat stream, the files and the shots. `follow` holds what is sent for long. */
	registerRoutes(app: FastifyInstance, follow?: FollowSocket): void;
}

export function createAssistant(deps: AssistantWiringDeps): Assistant {
	const { db, clock } = deps;
	const options = deps.options ?? {};
	const shotsDir = options.dir ? join(options.dir, "shots") : SHOTS_DIR;
	const filesDir = options.dir
		? join(options.dir, "attachments")
		: ATTACHMENTS_DIR;

	const store = createStore(db, clock);
	const usage = createUsage(db, clock);
	const shots = createShots(db, shotsDir, clock);
	const attachments = createAttachments({ db, dir: filesDir, clock });
	const settings = () => readAssistantSettings(db);
	const apiKey = options.apiKey ?? keyFromSecrets(deps.secrets);

	const registry = createRegistry({
		houseRules: () => settings().houseRules,
		clock,
	});
	// What the Assistant remembers (A7): a context note under the owner's message, never in the prompt.
	registry.registerContextProvider(
		"memory",
		memoryProvider(createMemory(db, clock)),
	);
	registry.registerPromptSection({
		id: "attachments",
		order: 50,
		text: ATTACHMENT_PROMPT,
	});
	const runner = createRunner({
		apiKey,
		...(options.baseURL && { baseURL: options.baseURL }),
		...(options.fetch && { fetch: options.fetch }),
	});

	const service = createService({
		db,
		store,
		...(deps.chatRemoved && { chatRemoved: deps.chatRemoved }),
		...(deps.stepStored && { stepStored: deps.stepStored }),
		usage,
		shots,
		attachments,
		runner,
		registry,
		settings,
		log: deps.log,
		clock,
		audit: (entry) => writeAudit(db, clock(), entry),
		// The routers in-process as the owner's session, marked as the Assistant's call (their audit rows say so).
		caller: (owner, chatId) =>
			appRouter.createCaller({ ...owner.context(), assistant: { chatId } }),
		hasKey: () => Boolean(apiKey()),
		keys: createApiKeys({
			secrets: deps.secrets,
			check: checkKeyOverHttp({
				baseURL: options.baseURL,
				fetch: options.fetch,
			}),
		}),
		stopGraceMs: options.stopGraceMs,
		sessionPollMs: options.sessionPollMs,
	});

	// The terminal's rules for the tools that act like a shell. The service applies it before every `control` or `shell` call.
	const shellGate = service.shellGate;
	// The tool lanes take what they need from here. No tool gets the secret store, and none gets the host's shell (below).
	const toolDeps: Record<string, unknown> = {
		db,
		shellGate,
		...(deps.notes && { notes: deps.notes }),
		...(deps.dockerSecretValues && {
			dockerSecretValues: deps.dockerSecretValues,
		}),
		...(deps.apps && { apps: deps.apps }),
		...(deps.agentFiles && { agentFiles: deps.agentFiles }),
		...(deps.memoryTools && { memoryTools: deps.memoryTools }),
		...(deps.memoryNotes && { memoryNotes: deps.memoryNotes }),
		...(deps.memoryPages && { memoryPages: deps.memoryPages }),
		...(deps.memoryChanges && { memoryChanges: deps.memoryChanges }),
		...(deps.appLogin && { appLogin: true }),
		// The VM tools' own gate is the run's shell gate: every call that types, clicks, runs a command or writes a file goes through it.
		...(deps.vmDriver && { vm: { driver: deps.vmDriver, shellGate } }),
	};
	registerToolModules(registry, toolDeps);
	// The host's shell goes to the shell tool alone (least privilege): it is not in the deps the other modules receive.
	registerToolModules(registry, toolDeps, [
		shellModule(options.hostShell ?? deps.hostShell),
	]);
	if (options.toolModules)
		registerToolModules(registry, toolDeps, options.toolModules);

	const assistant: Assistant = {
		service,
		registry,
		shellGate,
		start() {
			try {
				const ended = sweepInterrupted(db, clock());
				if (ended > 0)
					deps.log("assistant runs were interrupted by a restart", { ended });
			} catch (error) {
				deps.log("the assistant sweep failed", errorDetail(error));
			}
		},
		stop: () => service.stopAll(),
		registerRoutes(app, follow) {
			registerChatStream(app, {
				follow,
				auth: deps.auth,
				networkOf: deps.networkOf,
				csrf: deps.csrf,
				policy: deps.policy,
				refusal: deps.refusal,
				peerAddress: deps.peerAddress,
				service,
				ownerOf: (request) => ownerOfContext(deps.makeContext(request)),
				enabled: deps.enabled,
				keepAliveMs: options.keepAliveMs,
			});
			registerAttachmentRoutes(app, {
				auth: deps.auth,
				networkOf: deps.networkOf,
				csrf: deps.csrf,
				policy: deps.policy,
				refusal: deps.refusal,
				peerAddress: deps.peerAddress,
				attachments,
				chatExists: (id) => store.getChat(id) !== undefined,
				enabled: deps.enabled,
			});
			registerShotsRoute(app, {
				auth: deps.auth,
				networkOf: deps.networkOf,
				csrf: deps.csrf,
				policy: deps.policy,
				refusal: deps.refusal,
				peerAddress: deps.peerAddress,
				shots,
				enabled: deps.enabled,
			});
		},
	};
	options.expose?.(assistant);
	return assistant;
}
