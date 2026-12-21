import { posix } from "node:path";
import { shown } from "./display.js";
import { dangerFlags, unknownFields } from "./fields.js";
import type { HookRequest } from "./request.js";

// neo's own rules for a request: which class it is, which "Always" entries may be offered, which proof the
// owner's answer needs, and the one line the push carries. Pure functions, no I/O. The class comes from the tool's name and its
// real input only, never from the model's description or any text Claude wrote, and anything not listed here is
// critical: a tool nobody foresaw must not pass as ordinary.

export type CriticalReason =
	| "bash"
	| "outside-project"
	| "sensitive-path"
	| "mcp"
	| "new-domain"
	| "other-tool"
	| "always"
	| "bypass"
	| "dangerous-flag"
	| "unknown-input"
	| "plan-restores-mode";
export type ArmScope = "all" | "read-only";

export interface Classification {
	class: "ordinary" | "critical";
	reasons: CriticalReason[];
	readOnly: boolean;
	/** A read of a path outside the project (a note on the card, no second factor; only writes ask for one). */
	readsOutside?: boolean;
}

export const READ_TOOLS: readonly string[] = [
	"Read",
	"Grep",
	"Glob",
	"LS",
	"NotebookRead",
	"WebSearch",
	"TodoWrite",
];
export const WRITE_TOOLS: readonly string[] = [
	"Edit",
	"Write",
	"MultiEdit",
	"NotebookEdit",
];
/** Folders and files in a project that grant permissions or run code: an edit of one is an escalation, not an edit. */
export const SENSITIVE_SEGMENTS: readonly string[] = [
	".claude",
	".git",
	".mcp.json",
	".envrc",
	".vscode",
	".husky",
	".idea",
	".githooks",
	".github",
	".gitlab",
	".devcontainer",
	".cargo",
	".yarn",
	".mvn",
	".mise",
];

// The folders and files that Claude Code 2.1.352 itself protects (read from its binary), matched on the path below the project root,
// case-insensitively: hooks, CI workflows, devcontainers, tool configs that run code on the next command.
const SENSITIVE_PATH = new RegExp(
	[
		String.raw`(?:^|/)\.(?:git|claude|husky|githooks|lefthook(?:-local)?|clinerules|circleci|buildkite|vscode|idea|devcontainer|github|gitlab|gitlab-ci(?:\.d)?|azure-pipelines|azuredevops|vsts-ci|builds|codecatalyst|mergify|woodpecker|semaphore|teamcity|mise|cargo|yarn|mvn)(?:/|$)`,
		String.raw`(?:^|/)\.(?:gitea|forgejo)/workflows(?:/|$)`,
		String.raw`(?:^|/)\.config/lefthook(?:-local)?(?:/|$)`,
		"(?:^|/)(?:mise|gradle/wrapper)/",
		String.raw`(?:^|/)tools/bazel(?:\.(?:bat|cmd|exe|ps1|rc))?$`,
		String.raw`(?:^|/)(?:\.mcp\.json|\.envrc|codeowners|jenkinsfile|lefthook(?:-local)?\.(?:ya?ml|json|toml)|action\.ya?ml|cloudbuild\.ya?ml|buildspec[\w.-]*\.ya?ml|appspec\.(?:ya?ml|json)|\.build\.ya?ml|\.?appveyor\.yml|\.cirrus\.yml|codemagic\.yaml|netlify\.toml|vercel\.json)$`,
		String.raw`\.code-workspace$`,
	].join("|"),
	"i",
);

/** Folders in which a session's "project" has no inside: whatever is below them is a login's own configuration or a credential store. */
const ROOT_FORBIDDEN = new Set([
	...SENSITIVE_SEGMENTS,
	".ssh",
	".config",
	".gnupg",
	".aws",
	".kube",
	// more dot folders of a home that run or configure things
	".local",
	".docker",
	".oh-my-zsh",
	".vim",
]);

/** Paths a read may not pass as ordinary: credentials and private keys. */
const CREDENTIAL_PATH = new RegExp(
	[
		String.raw`(?:^|/)\.(?:ssh|aws|gnupg|kube)(?:/|$)`,
		String.raw`(?:^|/)\.config/neo(?:/|$)`,
		String.raw`(?:^|/)\.claude/\.credentials\.json$`,
		String.raw`\.(?:pem|key|p12|pfx)$`,
		String.raw`(?:^|/)\.env(?:\.[^/]*)?$`,
		String.raw`(?:^|/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$`,
	].join("|"),
	"i",
);

const SENSITIVE_LOWER = new Set(SENSITIVE_SEGMENTS);
const HOMES = /^\/(?:home|Users)\/[^/]+$/;

/**
 * The project folder of a session: an absolute, normalised path of at least two segments that is not a login's home or `/root`
 * (a project at a home folder would make every dot file "inside"). Anything else has no inside and gives null.
 */
export function projectRootOf(cwd: string | undefined): string | null {
	if (typeof cwd !== "string" || cwd.length === 0 || cwd.includes("\0"))
		return null;
	if (!cwd.startsWith("/")) return null;
	const root = posix.normalize(cwd).replace(/\/+$/, "");
	if (root.split("/").filter(Boolean).length < 2) return null;
	if (root === "/root" || root === "/var/root" || HOMES.test(root)) return null;
	// a project in a login's own configuration (`~/.claude`, `~/.ssh`, `/etc`, ...) has no inside: everything there is critical
	if (root === "/etc" || root.startsWith("/etc/")) return null;
	if (
		root.split("/").some((segment) => ROOT_FORBIDDEN.has(segment.toLowerCase()))
	)
		return null;
	return root;
}

export function pathPlace(
	path: string,
	root: string | null,
): "inside" | "outside" | "sensitive" {
	if (root === null || !path.startsWith("/") || path.includes("\0"))
		return "outside";
	const normal = posix.normalize(path);
	if (normal !== root && !normal.startsWith(`${root}/`)) return "outside";
	const below = normal.slice(root.length);
	if (SENSITIVE_PATH.test(below)) return "sensitive";
	for (const segment of below.split("/").filter(Boolean))
		if (SENSITIVE_LOWER.has(segment.toLowerCase())) return "sensitive";
	return "inside";
}

type Place = ReturnType<typeof pathPlace>;
const WORSE: Record<Place, number> = { inside: 0, sensitive: 1, outside: 2 };

/**
 * Where a file lies, by its own path and by the path the machine resolved (symlinks followed): the worse of the two. A
 * request without a resolved path (a hook that does not send one, or one that could not resolve it) counts as outside.
 */
export function placeOf(
	path: string,
	root: string | null,
	resolved: { file?: string; root?: string },
): Place {
	const lexical = pathPlace(path, root);
	const real =
		resolved.file === undefined || resolved.root === undefined
			? "outside"
			: pathPlace(resolved.file, projectRootOf(resolved.root));
	return WORSE[lexical] >= WORSE[real] ? lexical : real;
}

function fetchHost(input: Record<string, unknown>): string | null {
	if (typeof input.url !== "string") return null;
	try {
		const url = new URL(input.url);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		return url.hostname.toLowerCase() || null;
	} catch {
		return null;
	}
}

export interface ClassifyContext {
	root: string | null;
	knownHosts: ReadonlySet<string>;
	/**
	 * What neo knows of how the session got into plan mode. Claude Code 2.1.353 brings back the mode the session
	 * had before plan mode when a plan is approved (real run), and a Shift-Tab mode change fires no hook event, so the last mode seen
	 * can be stale. A plan is an ordinary tap only when neo saw the `EnterPlanMode` tool itself leave `default`, after the last event
	 * of any other mode: `priorMode` is that last mode, `enteredPlan` is true only for that event. Anything else is critical.
	 */
	priorMode?: string;
	enteredPlan?: boolean;
}

export function classify(
	req: HookRequest,
	ctx: ClassifyContext,
): Classification {
	const base = classifyTool(req, ctx);
	// a setting that widens what runs, or a field neo does not know, is never an ordinary request
	const extra: CriticalReason[] = [];
	if (dangerFlags(req.input).length > 0) extra.push("dangerous-flag");
	if (Object.keys(unknownFields(req.tool, req.input)).length > 0)
		extra.push("unknown-input");
	if (extra.length === 0) return base;
	return {
		...base,
		class: "critical",
		reasons: [
			...base.reasons,
			...extra.filter((r) => !base.reasons.includes(r)),
		],
	};
}

const pathsOf = (input: Record<string, unknown>) =>
	[input.file_path, input.path, input.notebook_path].filter(
		(value): value is string => typeof value === "string",
	);

function classifyTool(req: HookRequest, ctx: ClassifyContext): Classification {
	const critical = (
		reason: CriticalReason,
		readOnly = false,
	): Classification => ({
		class: "critical",
		reasons: [reason],
		readOnly,
	});
	const ordinary = (readOnly = false): Classification => ({
		class: "ordinary",
		reasons: [],
		readOnly,
	});
	if (req.event === "Elicitation") return critical("mcp");
	const tool = req.tool;
	if (tool === undefined) return critical("other-tool");
	if (tool === "AskUserQuestion") return ordinary(true);
	if (tool === "ExitPlanMode")
		return ctx.priorMode === "default" && ctx.enteredPlan === true
			? ordinary()
			: critical("plan-restores-mode");
	if (tool.startsWith("Bash") || tool === "KillShell") return critical("bash");
	if (tool.startsWith("mcp__")) return critical("mcp");
	if (tool === "WebFetch") {
		const host = fetchHost(req.input);
		return host !== null && ctx.knownHosts.has(host)
			? ordinary()
			: critical("new-domain");
	}
	if (WRITE_TOOLS.includes(tool)) {
		const path = [req.input.file_path, req.input.notebook_path].find(
			(value) => typeof value === "string",
		);
		const place =
			typeof path === "string"
				? placeOf(path, ctx.root, {
						...(req.realFile !== undefined ? { file: req.realFile } : {}),
						...(req.realRoot !== undefined ? { root: req.realRoot } : {}),
					})
				: "outside";
		if (place === "inside") return ordinary();
		return critical(
			place === "sensitive" ? "sensitive-path" : "outside-project",
		);
	}
	if (READ_TOOLS.includes(tool)) {
		// a read of a credential is critical; a read outside the project is ordinary and says so
		const texts = [
			...pathsOf(req.input),
			...[req.input.pattern, req.input.glob].filter(
				(value): value is string => typeof value === "string",
			),
		];
		if (texts.some((text) => CREDENTIAL_PATH.test(text)))
			return critical("sensitive-path", true);
		const outside = pathsOf(req.input).some(
			(path) =>
				(path.startsWith("/") && pathPlace(path, ctx.root) === "outside") ||
				path.startsWith("~") ||
				path.startsWith("../"),
		);
		return outside ? { ...ordinary(true), readsOutside: true } : ordinary(true);
	}
	return critical("other-tool");
}

export interface SuggestionView {
	/** The index in Claude Code's own list: what the reply's `alwaysIndex` names. */
	index: number;
	type: "addRules" | "addDirectories" | "setMode";
	label: string;
	mode?: string;
	bypass: boolean;
	warning?: string;
}

const MODES: Record<string, { label: string; warning?: string }> = {
	acceptEdits: { label: "File edits stop asking for the rest of this session" },
	default: { label: "Ask again as usual for the rest of this session" },
	plan: { label: "Switch to plan mode for the rest of this session" },
	auto: {
		label:
			"Claude Code decides which tools to allow for the rest of this session",
		warning: "Tools stop asking you",
	},
	dontAsk: {
		label:
			"Tools that are not allowed are refused without asking for the rest of this session",
	},
	bypassPermissions: {
		label: "Turns off every permission prompt for the rest of this session",
		warning:
			"Only works if this session was started with bypass mode available. Every later command runs without asking.",
	},
};

/** One text of a rule or a folder is shown whole or the entry is not offered; so is an entry whose whole label is too long. */
const PART_MAX = 500;
const LABEL_MAX = 2_000;

function part(value: unknown): string | null {
	if (typeof value !== "string") return null;
	return shown(value, PART_MAX)?.text ?? null;
}

// every rule and folder the hook will apply is listed: the owner confirms what is applied, never "and N more"
const joined = (texts: string[]): string => texts.join(", ");

function suggestionOf(
	entry: unknown,
	index: number,
): SuggestionView | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const item = entry as Record<string, unknown>;
	let view: SuggestionView | undefined;
	if (item.type === "addRules") {
		if (item.behavior !== undefined && item.behavior !== "allow")
			return undefined;
		if (!Array.isArray(item.rules) || item.rules.length === 0) return undefined;
		const texts: string[] = [];
		for (const rule of item.rules) {
			if (typeof rule !== "object" || rule === null) return undefined;
			const tool = part((rule as Record<string, unknown>).toolName);
			if (tool === null || tool === "") return undefined;
			const content = (rule as Record<string, unknown>).ruleContent;
			if (content === undefined) texts.push(tool);
			else {
				const text = part(content);
				if (text === null) return undefined;
				texts.push(`${tool}(${text})`);
			}
		}
		view = {
			index,
			type: "addRules",
			label: `Allow ${joined(texts)} for the rest of this session`,
			bypass: false,
		};
	} else if (item.type === "addDirectories") {
		if (!Array.isArray(item.directories) || item.directories.length === 0)
			return undefined;
		const texts: string[] = [];
		for (const dir of item.directories) {
			const text = part(dir);
			if (text === null || text === "") return undefined;
			texts.push(text);
		}
		view = {
			index,
			type: "addDirectories",
			label: `Allow access to ${joined(texts)} for the rest of this session`,
			bypass: false,
		};
	} else if (item.type === "setMode") {
		const mode = item.mode;
		if (typeof mode !== "string" || !Object.hasOwn(MODES, mode))
			return undefined;
		const known = MODES[mode] as { label: string; warning?: string };
		view = {
			index,
			type: "setMode",
			label: known.label,
			mode,
			bypass: mode === "bypassPermissions",
			...(known.warning ? { warning: known.warning } : {}),
		};
	}
	if (view && view.label.length > LABEL_MAX) return undefined;
	return view;
}

/** The "Always" entries of the dialog that neo offers: Claude Code's own suggestions of a known shape, never made up. */
export function offeredSuggestions(
	req: HookRequest,
	scope: ArmScope,
): SuggestionView[] {
	if (scope === "read-only" || req.event === "Elicitation") return [];
	if (req.tool === "AskUserQuestion" || req.tool === "ExitPlanMode") return [];
	const offered: SuggestionView[] = [];
	req.suggestions.forEach((entry, index) => {
		const view = suggestionOf(entry, index);
		if (view) offered.push(view);
	});
	return offered;
}

export type Factor = "none" | "fresh";

/**
 * `none`: the terminal's own access is enough (the call is judged like typing into that session). `fresh`: this very answer
 * spends a confirmation (password and code, or passkey), because of what it allows: a critical request, or an "Always".
 */
export function factorFor(
	c: Classification,
	answer: { verdict: "allow" | "deny"; suggestion?: SuggestionView },
): Factor {
	if (answer.verdict === "deny") return "none";
	return c.class === "critical" || answer.suggestion ? "fresh" : "none";
}

// a name that holds a secret word (`DB_PASSWORD`, `GITHUB_TOKEN`, `MYSQL_PWD`), the sign and what follows. The part before the word is
// at most 64 characters and the blanks around the sign are one run (`\s*(?:[:=]\s*)?`): without these limits a line of `a-a-a-...` or
// of a keyword and many spaces takes time quadratic in its length.
const SECRET_WORD =
	/((?<![A-Za-z0-9])[A-Za-z0-9_-]{0,64}?(?:authorization|bearer|password|passwd|pwd|token|secret|api[_-]?key)[A-Za-z0-9_]*)\s*(?:[:=]\s*)?(?:(?:bearer|basic)\s+)?\S+/gi;
const LONG_RUN = /[A-Za-z0-9+/=_-]{20,}/g;
const PUSH_MAX = 80;

/** A run that looks like a key: a digit in it, or both letters cases (a long run of one case is a word or a name). */
const keyLike = (run: string) =>
	/\d/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run));

/** The first line of a command for the push: marked, secret-looking tokens masked, then cut to 80 characters. */
export function pushLine(command: string): string {
	const first = command.split("\n", 1)[0] ?? "";
	const marked = shown(first.slice(0, 4_000))?.text ?? "";
	const masked = marked
		.replace(SECRET_WORD, "$1 …")
		.replace(LONG_RUN, (run) => (keyLike(run) ? "…" : run));
	// cut by code points, so a pair of surrogates is never split
	const chars = Array.from(masked);
	return chars.length > PUSH_MAX
		? `${chars.slice(0, PUSH_MAX - 1).join("")}\u2026`
		: masked;
}
