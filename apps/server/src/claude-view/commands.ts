// The slash commands a session offers, for the composer's autocomplete. Pure: the caller hands in a tiny read-only file system view
// (host: node:fs; VM: ssh), so the same code lists the commands of the host and of a VM.
//
// Sources (what Claude Code scans, from the docs and from the owner's ~/.claude layout, structure only):
//   user commands      ~/.claude/commands/**/*.md                      -> /name
//   project commands   <cwd>/.claude/commands/**/*.md                  -> /name
//   user skills        ~/.claude/skills/<dir>/SKILL.md                 -> /<name or dir>
//   project skills     <cwd>/.claude/skills/<dir>/SKILL.md
//   plugin commands    <installPath>/commands/*.md   (installed_plugins.json, enabled in settings.json) -> /<plugin>:<name>
//   plugin skills      <installPath>/skills/<dir>/SKILL.md                                              -> /<plugin>:<name>
//   built-ins          not on disk: a table (version dependent; `/help` in the pane is the truth)
// Frontmatter keys seen: name, description, argument-hint, user-invocable, disable-model-invocation, allowed-tools.
// A new file is picked up by Claude Code on `/reload-skills` / `/reload-plugins`, so the list is re-read when the owner asks.

export interface FsView {
	/** Names in a directory, or null when it is missing or unreadable. */
	readdir(path: string): { name: string; dir: boolean }[] | null;
	/** File text, or null. Callers cap the size they hand back (a SKILL.md is small; the cap is theirs). */
	readFile(path: string): string | null;
}

export type CommandSource = "builtin" | "user" | "project" | "plugin";
/**
 * How a built-in behaves when sent through the composer:
 *  - text:  prints text that lands in the transcript as `<local-command-stdout>` (and works from Remote Control, per the docs);
 *  - arg:   a picker in the TUI, but takes its value as an argument (`/model sonnet`) and then prints text;
 *  - tui:   opens a picker, dialog or overlay in the pane; only the screen shows the result (capture-pane fallback);
 *  - life:  changes or ends the Claude process (the web view loses it): needs an explicit confirmation;
 *  - prompt: not a built-in: a command or skill whose body becomes the prompt (the transcript shows the expanded turn).
 */
export type CommandKind = "text" | "arg" | "tui" | "life" | "prompt";

export interface SlashCommand {
	name: string;
	source: CommandSource;
	kind: CommandKind;
	plugin?: string;
	description?: string;
	argumentHint?: string;
}

// Classification from code.claude.com/docs (commands.md, remote-control.md "Limitations"); NOT verified against a running TUI.
const BUILTIN_TABLE: [string, CommandKind, string][] = [
	["compact", "text", "Summarize the conversation to free context"],
	[
		"clear",
		"text",
		"Start a new conversation (new session id and transcript file)",
	],
	["context", "text", "Show context usage"],
	["usage", "text", "Session cost and plan usage"],
	["cost", "text", "Alias for /usage"],
	["stats", "text", "Alias for /usage"],
	["recap", "text", "One-line summary of the session"],
	["reload-plugins", "text", "Reload plugins"],
	["reload-skills", "text", "Re-scan skills and commands"],
	["usage-credits", "text", "Usage credits"],
	["model", "arg", "Switch model (give the model as the argument)"],
	["effort", "arg", "Set effort (give the level as the argument)"],
	["fast", "arg", "Fast mode on/off"],
	["color", "arg", "Session color"],
	["rename", "arg", "Rename the session"],
	["btw", "text", "Side question"],
	["plugin", "tui", "Manage plugins"],
	["resume", "tui", "Resume a conversation"],
	["mcp", "tui", "MCP servers"],
	["config", "tui", "Settings"],
	["permissions", "tui", "Permission rules"],
	["status", "tui", "Status"],
	["help", "tui", "Help"],
	["hooks", "tui", "Hook configuration"],
	["skills", "tui", "List skills"],
	["tasks", "tui", "Background work"],
	["diff", "tui", "Review changes"],
	["rewind", "tui", "Rewind conversation or code"],
	["agents", "tui", "Subagents"],
	["memory", "tui", "CLAUDE.md and memory"],
	["theme", "tui", "Theme"],
	["tui", "tui", "Renderer"],
	["keybindings", "tui", "Keybindings"],
	["ide", "tui", "IDE integration"],
	["doctor", "tui", "Setup checkup"],
	["export", "tui", "Export the conversation"],
	["exit", "life", "Exit Claude Code"],
	["quit", "life", "Exit Claude Code"],
	["logout", "life", "Sign out"],
	["login", "life", "Sign in"],
	["restart", "life", "Restart Claude Code and resume"],
	["background", "life", "Move this session to a background agent"],
	["bg", "life", "Move this session to a background agent"],
	["remote-control", "life", "Make this session available for Remote Control"],
];

export const BUILTIN_COMMANDS: readonly SlashCommand[] = BUILTIN_TABLE.map(
	([name, kind, description]) => ({
		name,
		source: "builtin" as const,
		kind,
		description,
	}),
);

/** Minimal frontmatter reader: `key: value` lines between two `---` lines. Values stay strings (quotes stripped). */
export function frontmatter(text: string): Record<string, string> {
	const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!m) return {};
	const out: Record<string, string> = {};
	for (const line of (m[1] ?? "").split(/\r?\n/)) {
		const kv = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
		if (kv)
			out[kv[1] as string] = (kv[2] ?? "")
				.trim()
				.replace(/^(['"])(.*)\1$/, "$2");
	}
	return out;
}

const join = (...parts: string[]) => parts.join("/").replace(/\/+/g, "/");
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function commandFiles(
	fs: FsView,
	dir: string,
	prefix = "",
): { name: string; path: string }[] {
	const entries = fs.readdir(dir);
	if (!entries) return [];
	const out: { name: string; path: string }[] = [];
	for (const entry of entries) {
		if (entry.dir) {
			// subfolders namespace: <folder>:<name> (checked against the docs only, not a running Claude Code)
			out.push(
				...commandFiles(fs, join(dir, entry.name), `${prefix}${entry.name}:`),
			);
		} else if (entry.name.endsWith(".md")) {
			out.push({
				name: prefix + entry.name.slice(0, -3),
				path: join(dir, entry.name),
			});
		}
	}
	return out;
}

function skillEntries(
	fs: FsView,
	dir: string,
): { dirName: string; path: string }[] {
	return (fs.readdir(dir) ?? [])
		.filter((e) => e.dir)
		.map((e) => ({ dirName: e.name, path: join(dir, e.name, "SKILL.md") }));
}

function fromFrontmatter(
	base: { name: string; source: CommandSource; plugin?: string },
	text: string | null,
): SlashCommand | null {
	const fm = text ? frontmatter(text) : {};
	if (fm["user-invocable"] === "false") return null;
	const command: SlashCommand = { ...base, kind: "prompt" };
	if (fm.description) command.description = fm.description.slice(0, 300);
	if (fm["argument-hint"])
		command.argumentHint = fm["argument-hint"].slice(0, 120);
	return command;
}

export interface InventoryInput {
	fs: FsView;
	/** `~/.claude` of the user the session runs as. */
	claudeHome: string;
	/** The session's working directory. */
	cwd: string;
}

export function listSlashCommands(input: InventoryInput): SlashCommand[] {
	const { fs, claudeHome, cwd } = input;
	const found: SlashCommand[] = [];
	const add = (command: SlashCommand | null) => {
		if (command && SAFE_NAME.test(command.name)) found.push(command);
	};

	for (const [dir, source] of [
		[join(claudeHome, "commands"), "user"],
		[join(cwd, ".claude", "commands"), "project"],
	] as const) {
		for (const file of commandFiles(fs, dir))
			add(fromFrontmatter({ name: file.name, source }, fs.readFile(file.path)));
	}
	for (const [dir, source] of [
		[join(claudeHome, "skills"), "user"],
		[join(cwd, ".claude", "skills"), "project"],
	] as const) {
		for (const skill of skillEntries(fs, dir)) {
			const text = fs.readFile(skill.path);
			if (text === null) continue;
			add(
				fromFrontmatter(
					{ name: frontmatter(text).name || skill.dirName, source },
					text,
				),
			);
		}
	}

	// plugins
	let installed: Record<string, { installPath?: unknown }[]> = {};
	try {
		const raw = JSON.parse(
			fs.readFile(join(claudeHome, "plugins", "installed_plugins.json")) ??
				"{}",
		) as { plugins?: typeof installed };
		installed = raw.plugins ?? {};
	} catch {
		installed = {};
	}
	let enabled: Record<string, boolean> = {};
	try {
		const raw = JSON.parse(
			fs.readFile(join(claudeHome, "settings.json")) ?? "{}",
		) as { enabledPlugins?: Record<string, boolean> };
		enabled = raw.enabledPlugins ?? {};
	} catch {
		enabled = {};
	}
	for (const [key, installs] of Object.entries(installed)) {
		if (enabled[key] === false) continue;
		const plugin = key.split("@")[0] ?? key;
		const installPath = installs?.[0]?.installPath;
		if (typeof installPath !== "string" || !installPath.startsWith("/"))
			continue;
		for (const file of commandFiles(fs, join(installPath, "commands")))
			add(
				fromFrontmatter(
					{ name: `${plugin}:${file.name}`, source: "plugin", plugin },
					fs.readFile(file.path),
				),
			);
		for (const skill of skillEntries(fs, join(installPath, "skills"))) {
			const text = fs.readFile(skill.path);
			if (text === null) continue;
			add(
				fromFrontmatter(
					{
						name: `${plugin}:${frontmatter(text).name || skill.dirName}`,
						source: "plugin",
						plugin,
					},
					text,
				),
			);
		}
	}

	const seen = new Set<string>();
	const all = [...BUILTIN_COMMANDS, ...found].filter((c) => {
		const key = `${c.source}:${c.name}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return all.sort((a, b) => a.name.localeCompare(b.name));
}

/** Autocomplete for the composer: prefix first, then substring; plugin commands also match without their `<plugin>:` prefix. */
export function filterCommands(
	commands: readonly SlashCommand[],
	query: string,
	limit = 12,
): SlashCommand[] {
	const q = query.replace(/^\//, "").toLowerCase();
	const bare = (c: SlashCommand) =>
		(c.plugin ? c.name.slice(c.plugin.length + 1) : c.name).toLowerCase();
	const score = (c: SlashCommand): number => {
		const name = c.name.toLowerCase();
		if (name === q || bare(c) === q) return 0;
		if (name.startsWith(q) || bare(c).startsWith(q)) return 1;
		if (name.includes(q)) return 2;
		return 9;
	};
	return commands
		.map((c) => ({ c, s: score(c) }))
		.filter((x) => x.s < 9)
		.sort((a, b) => a.s - b.s || a.c.name.localeCompare(b.c.name))
		.slice(0, limit)
		.map((x) => x.c);
}

export type CommandInput = { name: string; args: string };

/** `/forecast now` -> { name: "forecast", args: "now" }; null when the text is not a slash command. */
export function parseSlash(text: string): CommandInput | null {
	const m = /^\/([A-Za-z0-9][A-Za-z0-9._:-]*)(?:\s+([\s\S]*))?$/.exec(
		text.trimStart(),
	);
	return m ? { name: m[1] as string, args: (m[2] ?? "").trim() } : null;
}
