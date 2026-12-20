// neo's side of the command and prompt rules. The mod enforces the same rules on its own side; neo repeats them so
// that a message the mod would refuse never leaves neo, and the parity tests hold both lists together. The server never imports
// the mod file at run time: the mod is plugin code that runs inside Claude Code.

import { BUILTIN_COMMANDS } from "../commands.js";

/** A command name as the mod accepts it. */
export const COMMAND_NAME = /^[a-z][a-z0-9:_-]{0,63}$/;
/** The built-ins that are on by default (equal to the mod's `DEFAULT_COMMANDS`). */
export const SAFE_COMMANDS: readonly string[] = [
	"usage",
	"cost",
	"context",
	"model",
	"compact",
	"clear",
];
/** Never reachable from neo, whatever any list says (equal to the mod's `NEVER_COMMANDS`). */
export const BLOCKED_COMMANDS: readonly string[] = [
	"exit",
	"quit",
	"logout",
	"login",
	"config",
	"plugin",
	"reload-plugins",
	// Claude Code 2.1.353's aliases of /config and /plugin
	"settings",
	"plugins",
	"marketplace",
];
/**
 * Commands that open a panel in the terminal on Claude Code 2.1.353: `command.run` does not return until the owner closes it, and
 * the panel stays open in an unattended terminal. They are not sent from the chat (equal to the mod's `PANEL_COMMANDS`).
 */
export const PANEL_COMMANDS: readonly string[] = ["usage", "cost"];
/** `/model` opens its picker without a name; with one it switches the model. */
export function opensPanel(name: string, args: string): boolean {
	return (
		PANEL_COMMANDS.includes(name) || (name === "model" && args.trim() === "")
	);
}

const squash = (name: string) => name.replace(/[:_-]/g, "");
const BLOCKED_SQUASHED = BLOCKED_COMMANDS.map(squash);
/**
 * Never reachable from neo, whatever any list says: the blocked names however they are spelled with separators, and every
 * command of the neo mod itself (`neo-status`, `neo-pause`, `neo-resume`: the terminal user's own controls).
 */
export function isBlockedName(name: string): boolean {
	return (
		BLOCKED_SQUASHED.includes(squash(name)) || /^neo(?:[:_-]|$)/.test(name)
	);
}

/**
 * Claude Code 2.1.353's built-in commands and the aliases of them, as far as neo knows them (the help panel's list, `/usage (cost)`
 * and the aliases of the blocked ones). On the mod route the mod says `source: "builtin"` for such a name and the sender refuses it
 * unless it is one of the six safe ones; the tmux route has no mod to ask, so it asks this list: the SAME rule on both routes.
 */
const KNOWN_BUILTINS: readonly string[] = [
	...BUILTIN_COMMANDS.map((c) => c.name),
	"add-dir",
	"auto-mode-setup",
	"autocompact",
	"branch",
	"bug",
	"cd",
	"copy",
	"feedback",
	"focus",
	"fork",
	"goal",
	"init",
	"insights",
	"list-agents",
	"output-style",
	"plan",
	"powerup",
	"radio",
	"release-notes",
	"sandbox",
	"scroll-speed",
	"statusline",
	"stickers",
	"subtask",
	"team-onboarding",
	"terminal-setup",
	"vim",
	// aliases
	"settings",
	"plugins",
	"marketplace",
	"remote",
	"reset",
	"new",
	"continue",
	"todos",
	"bashes",
	"app",
	"desktop",
	"ctx",
];
const KNOWN_SQUASHED = KNOWN_BUILTINS.map(squash);
/** Is this name one of Claude Code's own commands or an alias of one? Only the six safe ones may be sent from them. */
export function isBuiltinName(name: string): boolean {
	return KNOWN_SQUASHED.includes(squash(name));
}

/**
 * The Claude Code versions whose built-in command names (and aliases) neo has checked. On the
 * tmux route neo has no mod to say which names are built-ins, so a name beyond the six safe ones is typed only when the session's
 * registry `version` is in this list: a newer Claude Code may add a built-in or an alias that `KNOWN_BUILTINS` does not know, and
 * typing it could run it. Add a version here only after `KNOWN_BUILTINS` was compared with that version's own command list.
 */
export const CHECKED_CLAUDE_VERSIONS: readonly string[] = ["2.1.353"];
/** Does neo know this Claude Code version's built-in command names? (No version, or one not in the list, is not checked.) */
export function isCheckedVersion(version: string | undefined): boolean {
	return version !== undefined && CHECKED_CLAUDE_VERSIONS.includes(version);
}

export const MAX_ARGS = 500;
export const MAX_PROMPT = 65_536;

/** The safe built-ins plus the owner's valid plugin commands, minus the blocked ones. */
export function allowedCommands(ownerList: readonly string[]): string[] {
	return [...new Set([...SAFE_COMMANDS, ...ownerList])]
		.filter((name) => COMMAND_NAME.test(name) && !isBlockedName(name))
		.sort();
}

export type CommandVerdict = "allowed" | "blocked" | "not-allowed" | "bad-name";

export function commandVerdict(
	name: string,
	ownerList: readonly string[],
): CommandVerdict {
	if (!COMMAND_NAME.test(name)) return "bad-name";
	if (isBlockedName(name)) return "blocked";
	return SAFE_COMMANDS.includes(name) || ownerList.includes(name)
		? "allowed"
		: "not-allowed";
}

/** The mod's `sanitizeText` before its length check: C0 and C1 controls go except TAB and LF, CR becomes LF, then trim. */
function stripControls(text: string): string {
	let out = "";
	for (const ch of text) {
		const c = ch.codePointAt(0) ?? 0;
		if (c === 13) out += "\n";
		else if (
			c === 9 ||
			c === 10 ||
			(c >= 32 && c !== 127 && !(c >= 128 && c <= 159))
		)
			out += ch;
	}
	return out.trim();
}

/**
 * What the mod would type for this prompt, or why it must not be sent. A prompt starting with `/` or `!` is refused: the mod's
 * `$.prompt.submit` does not run commands or shell mode as typed text would.
 */
export function sanitizePrompt(
	text: string,
): { text: string } | { refused: "empty" | "too-long" | "slash" | "bang" } {
	const clean = stripControls(text);
	if (clean.length === 0) return { refused: "empty" };
	if (clean.length > MAX_PROMPT) return { refused: "too-long" };
	if (clean.startsWith("/")) return { refused: "slash" };
	if (clean.startsWith("!")) return { refused: "bang" };
	return { text: clean };
}

export function sanitizeArgs(
	args: string,
): { args: string } | { refused: "too-long" | "multi-line" } {
	const clean = stripControls(args);
	if (clean.includes("\n")) return { refused: "multi-line" };
	if (clean.length > MAX_ARGS) return { refused: "too-long" };
	return { args: clean };
}

/** The composer's text: `/name args` is a command, anything else a prompt. */
export function parseComposerInput(
	raw: string,
):
	| { kind: "prompt"; text: string }
	| { kind: "command"; command: string; args: string } {
	const trimmed = raw.trim();
	const match = /^\/(\S*)\s*([\s\S]*)$/.exec(trimmed);
	if (!match) return { kind: "prompt", text: raw };
	return { kind: "command", command: match[1] ?? "", args: match[2] ?? "" };
}
