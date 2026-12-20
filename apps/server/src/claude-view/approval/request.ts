import { NeoError } from "@neo/shared";

// The line the decision hook (plugin/hooks/neo-approve.sh) sends over the approve socket, and the line neo answers with. A
// request is untrusted text from the machine's login user: it is parsed with caps and every field is copied by name, so nothing
// else the line carries reaches neo's state.

export const REQUEST_ID = /^\d{1,12}-\d{1,10}-[0-9a-f]{12}$/;
export const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const REPLY_BYTES = 8_000;

export type ApprovalEvent = "PermissionRequest" | "PreToolUse" | "Elicitation";
const EVENTS: readonly string[] = [
	"PermissionRequest",
	"PreToolUse",
	"Elicitation",
];

export interface HookRequest {
	id: string;
	event: ApprovalEvent;
	/** The Claude session id. */
	session: string;
	cwd?: string;
	/** The hook's resolved (symlinks followed) `cwd` and file path of a write tool; absent when it could not resolve them. */
	realRoot?: string;
	realFile?: string;
	tool?: string;
	toolUse?: string;
	input: Record<string, unknown>;
	suggestions: unknown[];
	mcp?: string;
	message?: string;
	/** Claude Code's permission mode while the dialog opened. */
	mode?: string;
	elicitation?: "form" | "url";
	schema?: Record<string, unknown>;
	agent?: string;
	agentType?: string;
	waitSeconds?: number;
}

export type FormValue = string | number | boolean;

export interface HookReply {
	v: 1;
	id: string;
	verdict: "allow" | "deny";
	message?: string;
	always?: true;
	alwaysIndex?: number;
	confirmBypass?: true;
	answers?: Record<string, string>;
	content?: Record<string, FormValue>;
}

const NAME_MAX = 128;
const MESSAGE_MAX = 2_000;
const CWD_MAX = 4_096;
const SUGGESTIONS_MAX = 16;

// control, format and line/paragraph separator characters: never part of a real tool name or id, so a field with one is refused
const ODD = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A string field of at most `max` characters without odd characters; `undefined` when absent, `null` when wrong. */
function name(value: unknown, max: number): string | undefined | null {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length > max || ODD.test(value))
		return null;
	return value;
}

export function parseHookRequest(line: string): HookRequest | null {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(raw) || raw.v !== 1) return null;
	const { id, session, event } = raw;
	if (typeof id !== "string" || !REQUEST_ID.test(id)) return null;
	if (typeof session !== "string" || !UUID.test(session)) return null;
	if (typeof event !== "string" || !EVENTS.includes(event)) return null;
	const tool = name(raw.tool, NAME_MAX);
	const toolUse = name(raw.toolUse, NAME_MAX);
	const mcp = name(raw.mcp, NAME_MAX);
	const agent = name(raw.agent, NAME_MAX);
	const agentType = name(raw.agentType, NAME_MAX);
	const mode = name(raw.mode, 64);
	if (
		tool === null ||
		toolUse === null ||
		mcp === null ||
		agent === null ||
		agentType === null ||
		mode === null
	)
		return null;
	let message: string | undefined;
	if (raw.message !== undefined) {
		// a message is shown (through `shown`), so control characters are allowed; only the size is checked
		if (typeof raw.message !== "string" || raw.message.length > MESSAGE_MAX)
			return null;
		message = raw.message;
	}
	let cwd: string | undefined;
	if (raw.cwd !== undefined) {
		if (typeof raw.cwd !== "string" || raw.cwd.length > CWD_MAX) return null;
		cwd = raw.cwd;
	}
	let realRoot: string | undefined;
	let realFile: string | undefined;
	for (const [key, value] of [
		["realRoot", raw.realRoot],
		["realFile", raw.realFile],
	] as const) {
		if (value === undefined) continue;
		if (typeof value !== "string" || value.length > CWD_MAX) return null;
		if (key === "realRoot") realRoot = value;
		else realFile = value;
	}
	if (raw.input !== undefined && !isRecord(raw.input)) return null;
	let waitSeconds: number | undefined;
	if (raw.wait !== undefined) {
		if (
			typeof raw.wait !== "number" ||
			!Number.isInteger(raw.wait) ||
			raw.wait < 1 ||
			raw.wait > 3_600
		)
			return null;
		waitSeconds = raw.wait;
	}
	const request: HookRequest = {
		id,
		event: event as ApprovalEvent,
		session,
		input: isRecord(raw.input) ? raw.input : {},
		suggestions: Array.isArray(raw.suggestions)
			? raw.suggestions.slice(0, SUGGESTIONS_MAX)
			: [],
	};
	if (cwd !== undefined) request.cwd = cwd;
	if (realRoot !== undefined) request.realRoot = realRoot;
	if (realFile !== undefined) request.realFile = realFile;
	if (tool !== undefined) request.tool = tool;
	if (toolUse !== undefined) request.toolUse = toolUse;
	if (mcp !== undefined) request.mcp = mcp;
	if (message !== undefined) request.message = message;
	if (mode !== undefined) request.mode = mode;
	if (raw.elicitation === "form" || raw.elicitation === "url")
		request.elicitation = raw.elicitation;
	if (isRecord(raw.schema)) request.schema = raw.schema;
	if (agent !== undefined) request.agent = agent;
	if (agentType !== undefined) request.agentType = agentType;
	if (waitSeconds !== undefined) request.waitSeconds = waitSeconds;
	return request;
}

/** The reply as the one line the hook reads; over `REPLY_BYTES` it is refused (the hook would refuse it too). */
export function replyLine(reply: HookReply): string {
	const line = `${JSON.stringify(reply)}\n`;
	if (Buffer.byteLength(line) > REPLY_BYTES)
		throw new NeoError("INVALID", "The answer is too long to send.");
	return line;
}
