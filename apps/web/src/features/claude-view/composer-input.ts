// What the composer's text means: `/name args` is a command, anything else a prompt. The same rule as the server's
// `parseComposerInput` (bridge/commands.ts), copied because the web never imports server code; the server judges it again.

export type ComposerInput =
	| { kind: "prompt"; text: string }
	| { kind: "command"; command: string; args: string };

export function parseComposerInput(raw: string): ComposerInput {
	const trimmed = raw.trim();
	const match = /^\/(\S*)\s*([\s\S]*)$/.exec(trimmed);
	if (!match) return { kind: "prompt", text: raw };
	return { kind: "command", command: match[1] ?? "", args: match[2] ?? "" };
}

/** The command name pattern the mod and the server enforce. */
export const COMMAND_NAME = /^[a-z][a-z0-9:_-]{0,63}$/;

// Built-ins whose answer is a picker, dialog or overlay in the terminal pane (kind `tui` of the server's BUILTIN_TABLE, copied
// like `parseComposerInput`), and the ones that open a panel on Claude Code 2.1.353 although they print text elsewhere.
const SCREEN_ONLY = new Set([
	"plugin",
	"resume",
	"mcp",
	"config",
	"permissions",
	"status",
	"help",
	"hooks",
	"skills",
	"tasks",
	"diff",
	"rewind",
	"agents",
	"memory",
	"theme",
	"tui",
	"keybindings",
	"ide",
	"doctor",
	"export",
]);
const PANELS = new Set(["usage", "cost"]);
// the other built-ins: their output reaches the transcript, or they take their value as an argument
const PLAIN_BUILTINS = new Set([
	"compact",
	"clear",
	"context",
	"stats",
	"recap",
	"reload-plugins",
	"reload-skills",
	"usage-credits",
	"model",
	"effort",
	"fast",
	"color",
	"rename",
	"btw",
	"exit",
	"quit",
	"logout",
	"login",
	"restart",
	"background",
	"bg",
	"remote-control",
]);

/**
 * The command draws on the terminal screen only, so the chat has nothing to show for it: a TUI-only built-in, a panel (`/usage`,
 * `/cost`, `/model` with no name), or any name that is not a built-in (a plugin command may open anything).
 */
export function opensScreen(command: string, args = ""): boolean {
	if (SCREEN_ONLY.has(command) || PANELS.has(command)) return true;
	if (command === "model") return args.trim() === "";
	return !PLAIN_BUILTINS.has(command);
}
