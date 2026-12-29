import { randomUUID } from "node:crypto";
import {
	NeoError,
	TOKEN_NEEDS_SESSION,
	type TokenCallOutcome,
	type ToolRisk,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { checkAccess } from "../access/enforce.js";
import type { ApiTokenRow } from "../api-tokens/service.js";
import { tokenContext, tokenOwner } from "../api-tokens/session.js";
import { toolCaller } from "../assistant/caller.js";
import { TOKEN_SHELL_MESSAGE } from "../assistant/gates.js";
import {
	errorDetail,
	isMemoryTool,
	type Logger,
	type Registry,
	type ToolCtx,
	type ToolDef,
	ToolFailure,
} from "../assistant/registry.js";
import type { AssistantService } from "../assistant/service.js";
import { writeAudit } from "../auth/audit.js";
import type { AppServices, Context } from "../context.js";
import { appRouter } from "../routers/index.js";

// The MCP adapter (spec 4.3 and 4.4): the Assistant's tools (one catalog, one risk table, one audit path) as MCP tools for an API
// token. A token has a risk ceiling; every call is judged on its parsed input against it, fails closed on anything it does not know,
// and runs the tool with a token `ToolCtx` whose router caller is the owner's, so every guard of the routers still applies.

/**
 * The tools that only make sense in a chat, never offered over MCP (spec 4.3): the web gate, the computer toolset, and the use
 * of an app the owner allowed for one conversation. The tools of Memory are not named here: they are refused by what they are
 * (`isMemoryTool`), so that a new one is too.
 */
export const MCP_EXCLUDED: readonly string[] = [
	"web_access",
	"computer",
	"machine_use",
	"app_list",
	"app_request",
];

/**
 * Tools that act like a shell inside a VM: they run a command, write a file or read a file as root in the guest (a file in a guest
 * can be a private key). The Assistant's own table says `control` for them (the owner approves each call in the chat); for a token
 * they count as `shell`, so they need the "Allow shell" switch. A test fails when a tool that calls the shell gate or the guest
 * exec, file read or file write driver operations is not here.
 */
export const SHELL_CLASSED: readonly string[] = [
	"machine_exec",
	"machine_file_read",
	"machine_file_write",
];

/** The ceilings in rising order. `shell` and `web` are not in it: the shell is its own switch, and `web` is never allowed. */
export const RISK_ORDER = ["read", "safe", "control", "always"] as const;
type Ceiling = (typeof RISK_ORDER)[number];

/**
 * Tools that make something run, start, stop, rebuild or remove (a custom app and its route): in the Assistant's table most of them
 * are `safe` (the owner is not asked in a chat), but a token that is not in a chat counts them as `control` (owner decisions
 * 2026-11-25, review I-2 and m-10), so a Safe token can create and edit but not deploy, start, stop or remove anything, and every
 * call of them goes through the terminal's rules (transport, a signed-in session). An override only RAISES a class
 * (`raisedTo`): a tool that is `always` for a token stays `always`. Every name here is a tool of the real registry (a test holds
 * the list to it). `TOKEN_RAISE_WHEN` below does the same for tools that are harmless for some inputs only.
 */
export const TOKEN_CONTROL: readonly string[] = [
	"stack_deploy",
	"stack_rollback",
	"stack_power",
	"container_power",
	"machine_power",
	"lan_device_wake",
	"machine_create",
	"machine_hardware_set",
	"machine_disk_expand",
	"image_build",
	"image_pull",
	"image_use_build",
	// runs a command in a container: in an app's dev container it is `safe` in the Assistant's table (the owner is not asked in a
	// chat), but a token that is not in a chat counts it as `control` (an arbitrary program next to the app's files and network)
	"container_exec",
	// removes the app and its route through neo
	"custom_app_remove",
];

/** The lowest class a call may be raised to for a token. */
export type TokenFloor = "control" | "always";

/**
 * Tools that a chat on Auto runs without asking but that only a token with the Always ceiling gets. Moving a machine stops it and
 * copies its disks (owner decision 2026-12-26: full rights move at once; a token needs Always). Moving one disk of it does the same,
 * and so does moving the data of an app.
 */
export const TOKEN_ALWAYS: readonly string[] = [
	"machine_move",
	"machine_disk_move",
	"stack_data_move",
];

/**
 * What a call's class may depend on besides its input: facts about the stored state, looked up before the class is decided (the
 * class function stays synchronous). A fact that is not there is not known, and the rule that needs it fails closed.
 */
export interface StoredState {
	/** The target stack deploys by itself (git polling or a webhook, or an enabled auto-update item). */
	stackAutoDeploys?: boolean;
}

/** The higher of two floors. */
const higher = (
	a: TokenFloor | undefined,
	b: TokenFloor | undefined,
): TokenFloor | undefined =>
	a === "always" || b === "always" ? "always" : (a ?? b);

type Settings = Record<string, unknown>;
const asRecord = (value: unknown): Settings | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Settings)
		: undefined;

/** Whether the call sets at least one variable (a value that is not a list counts as setting one: it is not trusted). */
const changesEnv = (env: unknown): boolean =>
	env !== undefined && !(Array.isArray(env) && env.length === 0);

/**
 * Settings of a stack that make a deploy happen later without anyone present: polling (or any mode that is not manual) deploys the
 * repository's new head by itself, and a branch or compose path decides what a poll deploys. `webhook` also puts neo's receiver on
 * the internet (the public `hooks` name over Cloudflare), so it is `always`. A mode that is not one of the three is not trusted.
 */
function autoDeployFloor(settings: unknown): TokenFloor | undefined {
	const patch = asRecord(settings);
	if (!patch) return undefined;
	const auto = patch.autoDeploy;
	if (auto !== undefined) {
		const mode = asRecord(auto)?.mode;
		if (mode === "webhook") return "always";
		if (mode !== "manual") return "control";
	}
	if (patch.branch !== undefined || patch.composePath !== undefined)
		return "control";
	return undefined;
}

/**
 * Tools whose class for a token depends on what this call asks for (owner decisions 2026-11-25: Safe = create and edit only;
 * deploying, starting, stopping, removing or exposing needs control; reachable from the internet needs always). The function
 * returns the floor for this input, or undefined when the tool's own class stands. Like `TOKEN_CONTROL` it only RAISES, and a
 * function that throws counts as `always`.
 */
export const TOKEN_RAISE_WHEN: Readonly<
	Record<
		string,
		(input: unknown, stored: StoredState) => TokenFloor | undefined
	>
> = {
	// A new internal name through these tools starts as `auth: none` and access `any`: not private, so `always` for a token, like
	// `publishing_set` with access `any` (review m-15). The Assistant's own class stays as it was.
	stack_create: (input) => {
		const call = asRecord(input);
		return call?.internal !== undefined
			? "always"
			: call?.deploy === true
				? "control"
				: undefined;
	},
	stack_update: (input, stored) => {
		const call = asRecord(input);
		return higher(
			higher(
				autoDeployFloor(call?.settings),
				asRecord(call?.publishing)?.internal !== undefined
					? "always"
					: undefined,
			),
			// A variable (plain or secret) goes live at the next automatic deploy of a stack that deploys by itself, with nobody
			// looking (review m-13). Only a stack known not to is left alone. (`stack_create` has nothing to look up: a new stack
			// is manual and has no auto-update item until the owner sets one up.)
			changesEnv(call?.env) && stored.stackAutoDeploys !== false
				? "control"
				: undefined,
		);
	},
	// A custom app with a route is served through neo's gateway, and a changed address moves where an existing route points.
	custom_app_add: (input) =>
		asRecord(input)?.route !== undefined ? "control" : undefined,
	custom_app_edit: (input) => {
		const call = asRecord(input);
		return call?.route !== undefined || call?.url !== undefined
			? "control"
			: undefined;
	},
	// Removing a name or address, a direct LAN port (either way) and a name that may be reached without neo's sign-in. A new name or
	// address with no `auth` starts as none, so only an explicit `neo` stays safe. The Cloudflare actions, an access that is not lan
	// or tailnet, a field the action does not know and switching LAN access ON are `always` in the tool's own class, which stays.
	publishing_set: (input) => {
		const call = asRecord(input);
		switch (call?.action) {
			case "stack_internal_remove":
			case "machine_web_address_remove":
			case "stack_direct":
			case "stack_internal_update":
				return "control";
			case "stack_internal_add":
			case "machine_web_address_set":
				return call.auth === "neo" ? undefined : "control";
			default:
				return undefined;
		}
	},
};

/** `risk` or, when it is below `floor`, the floor. A class that is not one of the four is returned as it is (and is refused later). */
function raisedTo(risk: string, floor: Ceiling): string {
	const have = rank(risk);
	return have >= 0 && have < rank(floor) ? floor : risk;
}

/** The floor a token's call of this tool with this input has, or undefined when the tool's own class stands. */
function floorOf(
	name: string,
	input: unknown,
	stored: StoredState,
): TokenFloor | undefined {
	if (TOKEN_ALWAYS.includes(name)) return "always";
	let floor: TokenFloor | undefined = TOKEN_CONTROL.includes(name)
		? "control"
		: undefined;
	try {
		const when = TOKEN_RAISE_WHEN[name]?.(input, stored);
		if (when === "always" || (when === "control" && floor === undefined))
			floor = when;
	} catch {
		floor = "always";
	}
	return floor;
}

/** What the adapter reads of a token row. */
export type TokenGrant = Pick<
	ApiTokenRow,
	"id" | "name" | "ceiling" | "allowShell"
>;

/** How long one call may run. */
export const CALL_CAP_MS = 10 * 60 * 1000;
const MAX_REASON = 200;

const rank = (value: unknown): number => RISK_ORDER.indexOf(value as Ceiling);

/**
 * The tools a token may be offered at all: the registry's, without the chat-only ones (`MCP_EXCLUDED`), without any tool of
 * Memory (owner decision: API tokens of Settings get none) and without any tool that is registered with the model provider
 * (`providerTool`) or whose result carries screenshots (`returnsScreenshots`).
 */
export function offeredTools(
	registry: Pick<Registry, "tools">,
): ToolDef<unknown>[] {
	return registry
		.tools()
		.filter(
			(tool) =>
				!MCP_EXCLUDED.includes(tool.name) &&
				!isMemoryTool(tool) &&
				!tool.providerTool &&
				!tool.returnsScreenshots,
		);
}

/**
 * Whether a token may run a call of this class. `shell` only with the switch; `web` never; a class that is not one of the four
 * (or a token whose ceiling is not one of them) is refused.
 */
export function allows(
	token: Pick<TokenGrant, "ceiling" | "allowShell">,
	risk: ToolRisk | string,
): boolean {
	// The shell needs the switch and a ceiling of control or always (the owner cannot give the shell to a read or safe token).
	if (risk === "shell")
		return token.allowShell === true && rank(token.ceiling) >= rank("control");
	const need = rank(risk);
	const have = rank(token.ceiling);
	return need >= 0 && have >= 0 && need <= have;
}

export interface ListedTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

function inputSchemaOf(tool: ToolDef<unknown>): Record<string, unknown> {
	const schema = z.toJSONSchema(tool.input, {
		io: "input",
		unrepresentable: "any",
	}) as Record<string, unknown>;
	// MCP clients want a plain object schema; the dialect marker is noise.
	delete schema.$schema;
	return schema;
}

/**
 * What `tools/list` shows a token: the tools of a fixed class that its ceiling allows, and every tool whose class depends on the
 * input once the ceiling is at least `safe` (their classes cannot be listed; each call is judged again on its real input).
 */
export function listFor(
	registry: Pick<Registry, "tools">,
	token: Pick<TokenGrant, "ceiling" | "allowShell">,
): ListedTool[] {
	const out: ListedTool[] = [];
	for (const tool of offeredTools(registry)) {
		let note: string;
		if (
			typeof tool.risk === "function" ||
			Object.hasOwn(TOKEN_RAISE_WHEN, tool.name)
		) {
			// Judged again on each call's input; listed from the lowest class it can have for a token.
			const lowest = TOKEN_CONTROL.includes(tool.name)
				? "control"
				: typeof tool.risk === "string"
					? tool.risk
					: "safe";
			if (rank(token.ceiling) < rank(lowest)) continue;
			note = " (risk: depends on input)";
		} else {
			const floor = TOKEN_ALWAYS.includes(tool.name)
				? "always"
				: TOKEN_CONTROL.includes(tool.name)
					? "control"
					: undefined;
			const risk = SHELL_CLASSED.includes(tool.name)
				? "shell"
				: floor
					? raisedTo(tool.risk, floor)
					: tool.risk;
			if (!allows(token, risk)) continue;
			note = ` (risk: ${risk})`;
		}
		out.push({
			name: tool.name,
			description: `${tool.description}${note}`,
			inputSchema: inputSchemaOf(tool),
		});
	}
	return out;
}

/**
 * Whether a stack deploys by itself, read from what is stored (review m-13): a git stack that polls or takes a webhook (any mode
 * that is not `manual` counts, so a mode this code does not know is not trusted; the poller reads git sources only), or a stack
 * that has an enabled (`auto`) auto-update item. Fails closed: an unknown stack, a missing stack service and any error answer
 * `true`. A host without the auto-update service has no items.
 */
export function stackAutoDeploysOf(
	services: Pick<AppServices, "stacks" | "autoUpdate">,
): (name: string) => Promise<boolean> {
	return async (name) => {
		try {
			const row = services.stacks?.store.byName(name);
			if (!row) return true;
			if (row.source.kind === "git" && row.autoDeploy.mode !== "manual")
				return true;
			if (!services.autoUpdate) return false;
			const { items } = await services.autoUpdate.items();
			return items.some(
				(item) =>
					item.kind === "stack" &&
					item.name === name &&
					item.effective.mode === "auto",
			);
		} catch {
			return true;
		}
	};
}

/** What `callTool` needs of the server. */
export interface CallDeps {
	registry: Pick<Registry, "tools" | "tool">;
	assistant: Pick<AssistantService, "withExternalOwner" | "preflightGate">;
	/** The context of the `/mcp` request: the connection (peer, forwarded proto, listener) the transport rule judges. */
	base: Context;
	log: Logger;
	/** Replaces the 10 minute cap (tests). */
	capMs?: number;
	/** Whether a stack deploys by itself; by default read from the stored stack of `base` (`stackAutoDeploysOf`). */
	stackAutoDeploys?: (name: string) => Promise<boolean>;
}

export interface CallResult {
	text: string;
	isError: boolean;
	outcome: TokenCallOutcome;
	reason?: string;
}

const refused = (reason: string): CallResult => ({
	text: reason,
	isError: true,
	outcome: "refused",
	reason: reason.slice(0, MAX_REASON),
});

const failed = (message: string): CallResult => ({
	text: message,
	isError: true,
	outcome: "failed",
	reason: message.slice(0, MAX_REASON),
});

/**
 * The `ToolCtx` of one call of a token (spec 4.4). The chat is the call's own id (`token:<id>:<call>`), the router caller is the
 * owner's through a fresh token session for each attempt, and everything a token cannot have in a chat (screenshots, the console,
 * web grants, the page) is absent: it throws or does nothing.
 */
export function tokenToolCtx(
	base: Context,
	token: Pick<TokenGrant, "id" | "name">,
	callId: string,
	signal: AbortSignal,
	hooks: { onAudit?: () => void } = {},
): ToolCtx {
	const chatId = `token:${token.id}:${callId}`;
	const created = new Set<string>();
	let active: string | undefined;
	return {
		chatId,
		runId: randomUUID(),
		signal,
		caller: toolCaller({
			make: () =>
				appRouter.createCaller(tokenContext(base, token)) as unknown as object,
		}),
		// A token never enters a 2FA code: `checkAccess` reads a token session as `view` for a `code` app.
		access: (apps, kind) => checkAccess(tokenContext(base, token), apps, kind),
		audit(action, target) {
			hooks.onAudit?.();
			writeAudit(base.deps.db, base.deps.clock(), {
				actor: `token:${token.name}`,
				action,
				target: target ?? token.name,
				ip: base.ip,
				detail: { tokenId: token.id },
			});
		},
		// The ceiling decides, not a grant of the owner for a chat.
		machines: {
			granted: () => true,
			created: (name) => void created.add(name),
			active: () => active,
			setActive: (name) => {
				active = name;
			},
		},
		shots: {
			save: async () => {
				throw new ToolFailure("Screenshots are not available over MCP.");
			},
		},
		ownerControls: () => false,
		web: { status: () => ({ scope: null, searchesLeft: 0, fetchesLeft: 0 }) },
		emit: () => undefined,
	};
}

/** The sentence a thrown error becomes, and whether it is a refusal of a rule (not a failure of the tool). Never a stack. */
function describe(
	error: unknown,
	log: Logger,
	tool: string,
): { message: string; refusal: boolean } {
	const message = messageOf(error);
	if (message !== undefined) {
		return {
			message,
			refusal:
				message === TOKEN_NEEDS_SESSION ||
				message === TOKEN_SHELL_MESSAGE ||
				message === TRANSPORT_REFUSED_MESSAGE,
		};
	}
	log("an API token call failed", { tool, ...errorDetail(error) });
	return { message: "Internal error", refusal: false };
}

/** The message a caller may read, or undefined for an error that is internal (its detail is for the log). */
function messageOf(error: unknown): string | undefined {
	if (error instanceof ToolFailure) return error.message;
	if (error instanceof NeoError)
		return error.code === "INTERNAL" ? undefined : error.message;
	if (error instanceof TRPCError) {
		if (error.cause instanceof NeoError) return messageOf(error.cause);
		if (error.code === "INTERNAL_SERVER_ERROR") return undefined;
		return error.message;
	}
	return undefined;
}

/** The class a call is judged as: from the parsed input, never the raw arguments. `undefined` when the tool cannot say. */
export function riskOf(
	tool: ToolDef<unknown>,
	input: unknown,
	stored: StoredState = {},
): string | undefined {
	if (SHELL_CLASSED.includes(tool.name)) return "shell";
	try {
		const risk = typeof tool.risk === "function" ? tool.risk(input) : tool.risk;
		if (typeof risk !== "string") return undefined;
		const floor = floorOf(tool.name, input, stored);
		return floor ? raisedTo(risk, floor) : risk;
	} catch {
		return undefined;
	}
}

/** The stored facts the class of this call depends on, looked up only when the call changes a variable of a stack. */
async function storedStateOf(
	deps: CallDeps,
	tool: ToolDef<unknown>,
	input: unknown,
): Promise<StoredState> {
	const call = asRecord(input);
	if (
		tool.name !== "stack_update" ||
		typeof call?.name !== "string" ||
		!changesEnv(call.env)
	)
		return {};
	const lookup =
		deps.stackAutoDeploys ?? stackAutoDeploysOf(deps.base.services);
	try {
		return { stackAutoDeploys: await lookup(call.name) };
	} catch {
		return { stackAutoDeploys: true };
	}
}

/**
 * One `tools/call` of a token: zod-parse the input, decide the class, check the ceiling (fail closed), apply the terminal's
 * rules for `control` and `shell` (the Assistant's shell gate: transport and a live session, never waiting), then run the tool
 * with the token's context. Every outcome is a result, not an exception: `isError` for a refusal or a failure.
 */
export async function callTool(
	deps: CallDeps,
	token: TokenGrant,
	name: string,
	args: unknown,
	opts: { source: string | null; signal: AbortSignal },
): Promise<CallResult> {
	const { base } = deps;
	const audit = (outcome: TokenCallOutcome, target?: string) =>
		writeAudit(base.deps.db, base.deps.clock(), {
			actor: `token:${token.name}`,
			action: `mcp.tool.${outcome} ${name}`.slice(0, 120),
			target: target ?? token.name,
			ip: base.ip,
			detail: { tokenId: token.id },
		});

	// An unknown name is no row of the audit: only a call of a tool that exists is.
	const tool = offeredTools(deps.registry).find((t) => t.name === name);
	if (!tool) return refused("No such tool.");
	const parsed = tool.input.safeParse(args ?? {});
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		audit("refused");
		return refused(
			issue
				? `The input was refused: ${issue.path.join(".") || "input"}: ${issue.message}`
				: "The input was refused.",
		);
	}
	const risk = riskOf(
		tool,
		parsed.data,
		await storedStateOf(deps, tool, parsed.data),
	);
	if (risk === undefined) {
		audit("refused");
		return refused(
			`${name} could not be classified for this call, so it is refused.`,
		);
	}
	if (!allows(token, risk)) {
		audit("refused");
		return refused(
			risk === "shell"
				? TOKEN_SHELL_MESSAGE
				: `This token's ceiling is ${token.ceiling}; ${name} needs ${risk}.`,
		);
	}

	const callId = randomUUID();
	const chatId = `token:${token.id}:${callId}`;
	const controller = new AbortController();
	const stop = () => controller.abort(opts.signal.reason);
	if (opts.signal.aborted) stop();
	else opts.signal.addEventListener("abort", stop, { once: true });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error("The call took too long."));
	}, deps.capMs ?? CALL_CAP_MS);
	timer.unref?.();
	let audited = false;

	const run = async (): Promise<CallResult> => {
		try {
			// The terminal's rules (transport, a live session) for the classes that act like a shell, exactly as the turn applies them.
			// The tool's own class counts too: a token needing a higher ceiling for a control call does not take the rules off it.
			const own =
				typeof tool.risk === "function" ? tool.risk(parsed.data) : tool.risk;
			if (risk === "control" || risk === "shell" || own === "control") {
				try {
					await deps.assistant.preflightGate({
						chatId,
						signal: controller.signal,
					});
				} catch (error) {
					const { message } = describe(error, deps.log, name);
					return refused(message);
				}
			}
			const ctx = tokenToolCtx(base, token, callId, controller.signal, {
				onAudit: () => {
					audited = true;
				},
			});
			const finished = await Promise.race([
				tool.execute(parsed.data, ctx),
				stopped(controller.signal),
			]);
			if (finished === STOPPED) {
				return failed(
					timedOut
						? "The call took longer than 10 minutes and was ended."
						: "The call was cancelled.",
				);
			}
			return { text: finished.text, isError: false, outcome: "ran" };
		} catch (error) {
			const { message, refusal } = describe(error, deps.log, name);
			return refusal ? refused(message) : failed(message);
		}
	};

	try {
		const result = await deps.assistant.withExternalOwner(
			chatId,
			tokenOwner(base, token, risk === "shell" && allows(token, "shell")),
			run,
		);
		if (!audited) audit(result.outcome);
		return result;
	} finally {
		clearTimeout(timer);
		opts.signal.removeEventListener("abort", stop);
	}
}

const STOPPED = Symbol("stopped");

/** Resolves when the signal fires, so a tool that ignores its signal cannot keep the call open past the cap. */
function stopped(signal: AbortSignal): Promise<typeof STOPPED> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve(STOPPED);
		signal.addEventListener("abort", () => resolve(STOPPED), { once: true });
	});
}
