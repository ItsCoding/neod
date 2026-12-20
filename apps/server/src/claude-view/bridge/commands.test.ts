import { describe, expect, it } from "vitest";
import {
	DEFAULT_COMMANDS,
	PANEL_COMMANDS as MOD_PANEL_COMMANDS,
	isBlockedName as modIsBlockedName,
	opensPanel as modOpensPanel,
	NEVER_COMMANDS,
	sanitizeText,
} from "../mod/hooks/register.js";
import {
	allowedCommands,
	BLOCKED_COMMANDS,
	COMMAND_NAME,
	commandVerdict,
	isBlockedName,
	isBuiltinName,
	MAX_ARGS,
	opensPanel,
	PANEL_COMMANDS,
	parseComposerInput,
	SAFE_COMMANDS,
	sanitizeArgs,
	sanitizePrompt,
} from "./commands.js";

describe("the lists", () => {
	it("neo's lists equal the mod's", () => {
		expect([...SAFE_COMMANDS]).toEqual(DEFAULT_COMMANDS);
		expect([...BLOCKED_COMMANDS]).toEqual(NEVER_COMMANDS);
		expect([...PANEL_COMMANDS]).toEqual(MOD_PANEL_COMMANDS);
	});
	it("neo and the mod judge every name of one table the same way", () => {
		// each row: the name as typed, its args, and what both sides must say
		const table: [
			name: string,
			args: string,
			blocked: boolean,
			panel: boolean,
		][] = [
			["usage", "", false, true],
			["cost", "", false, true],
			["cost", "today", false, true],
			["model", "", false, true],
			["model", "   ", false, true],
			["model", "sonnet", false, false],
			["context", "", false, false],
			["compact", "", false, false],
			["clear", "", false, false],
			["status", "", false, false],
			["forecast", "", false, false],
			["fc:run", "x", false, false],
			["exit", "", true, false],
			["quit", "", true, false],
			["logout", "", true, false],
			["login", "", true, false],
			["config", "", true, false],
			["plugin", "", true, false],
			["reload-plugins", "", true, false],
			["reload_plugins", "", true, false],
			["reload:plugins", "", true, false],
			["reloadplugins", "", true, false],
			["settings", "", true, false],
			["plugins", "", true, false],
			["marketplace", "", true, false],
			["market-place", "", true, false],
			["log-out", "", true, false],
			["neo", "", true, false],
			["neo-status", "", true, false],
			["neo_pause", "", true, false],
			["neo:resume", "", true, false],
			["neon", "", false, false],
			["neonate", "", false, false],
			["", "", false, false],
		];
		for (const [name, args, blocked, panel] of table) {
			expect(isBlockedName(name), `neo blocked ${name}`).toBe(blocked);
			expect(modIsBlockedName(name), `mod blocked ${name}`).toBe(blocked);
			expect(opensPanel(name, args), `neo panel ${name} ${args}`).toBe(panel);
			expect(modOpensPanel(name, args), `mod panel ${name} ${args}`).toBe(
				panel,
			);
		}
	});
	it("the name pattern is the mod's", () => {
		expect(COMMAND_NAME.source).toBe("^[a-z][a-z0-9:_-]{0,63}$");
	});
	it("the owner's list adds plugin commands, never a blocked one", () => {
		expect(
			allowedCommands(["forecast", "reload-plugins", "Bad Name", "fc:run"]),
		).toEqual([
			"clear",
			"compact",
			"context",
			"cost",
			"fc:run",
			"forecast",
			"model",
			"usage",
		]);
		expect(commandVerdict("plugin", ["plugin"])).toBe("blocked");
		expect(commandVerdict("forecast", [])).toBe("not-allowed");
		expect(commandVerdict("forecast", ["forecast"])).toBe("allowed");
		expect(commandVerdict("usage", [])).toBe("allowed");
		expect(commandVerdict("../x", [])).toBe("bad-name");
		expect(commandVerdict("", [])).toBe("bad-name");
	});
});

describe("sanitizePrompt", () => {
	it("sanitizes a prompt exactly like the mod and refuses what the mod would not type", () => {
		for (const raw of [
			"a\u001b[201~b",
			"x\r\ny",
			"\u0085tab\there",
			"  padded  ",
		])
			expect(sanitizePrompt(raw)).toEqual({ text: sanitizeText(raw) });
		expect(sanitizePrompt("   ")).toEqual({ refused: "empty" });
		expect(sanitizePrompt("\u001b\u0007")).toEqual({ refused: "empty" });
		expect(sanitizePrompt("x".repeat(65_537))).toEqual({ refused: "too-long" });
		expect(sanitizePrompt("x".repeat(65_536))).toEqual({
			text: "x".repeat(65_536),
		});
		expect(sanitizePrompt(" /compact")).toEqual({ refused: "slash" });
		expect(sanitizePrompt("!ls")).toEqual({ refused: "bang" });
		expect(sanitizePrompt("\u001b/x")).toEqual({ refused: "slash" });
	});
});

describe("sanitizeArgs", () => {
	it("arguments are one line of at most 500 characters", () => {
		expect(sanitizeArgs("sonnet")).toEqual({ args: "sonnet" });
		expect(sanitizeArgs("")).toEqual({ args: "" });
		expect(sanitizeArgs("a\nb")).toEqual({ refused: "multi-line" });
		expect(sanitizeArgs("a\r\nb")).toEqual({ refused: "multi-line" });
		expect(sanitizeArgs("x".repeat(MAX_ARGS + 1))).toEqual({
			refused: "too-long",
		});
		expect(sanitizeArgs("x".repeat(MAX_ARGS))).toEqual({
			args: "x".repeat(MAX_ARGS),
		});
		expect(sanitizeArgs("a\u001b[31mb\u0007")).toEqual({ args: "a[31mb" });
		expect(sanitizeArgs("  trailing\n")).toEqual({ args: "trailing" });
	});
});

describe("parseComposerInput", () => {
	it("reads composer input as a command when it starts with a slash", () => {
		expect(parseComposerInput("/model sonnet")).toEqual({
			kind: "command",
			command: "model",
			args: "sonnet",
		});
		expect(parseComposerInput("/usage")).toEqual({
			kind: "command",
			command: "usage",
			args: "",
		});
		expect(parseComposerInput("  /fc:run  a b  ")).toEqual({
			kind: "command",
			command: "fc:run",
			args: "a b",
		});
		expect(parseComposerInput("hello /x")).toEqual({
			kind: "prompt",
			text: "hello /x",
		});
		expect(parseComposerInput("/")).toEqual({
			kind: "command",
			command: "",
			args: "",
		});
	});
});

describe("the hard block", () => {
	it("holds against case, separators and the mod's own commands, whatever any list says", () => {
		for (const name of [
			"logout",
			"log-out",
			"log_out",
			"log:out",
			"reload_plugins",
			"reloadplugins",
			"Plugin",
			"neo-status",
			"neo-pause",
			"neo-resume",
			"neo:status",
			"neo",
		]) {
			const verdict = commandVerdict(name, [name]);
			expect(["blocked", "bad-name"], name).toContain(verdict);
		}
		expect(isBlockedName("log-out")).toBe(true);
		expect(isBlockedName("neo-anything")).toBe(true);
		expect(isBlockedName("forecast")).toBe(false);
		expect(isBlockedName("neon")).toBe(false);
	});
	it("whitespace, lookalikes and a slash are not names", () => {
		for (const name of [
			" logout",
			"logout ",
			"/logout",
			"logout\u200b",
			"\uff4cogout",
			"lоgout", // a Cyrillic o
			"LOGOUT",
		])
			expect(commandVerdict(name, [name]), JSON.stringify(name)).toBe(
				"bad-name",
			);
	});
	it("the owner's list never carries a blocked name", () => {
		expect(allowedCommands(["neo-status", "log-out", "forecast"])).toEqual([
			"clear",
			"compact",
			"context",
			"cost",
			"forecast",
			"model",
			"usage",
		]);
	});
});

describe("commands that open a panel", () => {
	it("/usage and /cost always, /model without a name", () => {
		expect(opensPanel("usage", "")).toBe(true);
		expect(opensPanel("cost", "x")).toBe(true);
		expect(opensPanel("model", "")).toBe(true);
		expect(opensPanel("model", "  ")).toBe(true);
		expect(opensPanel("context", "")).toBe(false);
		expect(opensPanel("compact", "")).toBe(false);
		expect(opensPanel("forecast", "")).toBe(false);
	});
});

describe("Claude Code's own command names", () => {
	it("knows the built-ins, their aliases and the safe six, whatever the separators, and no plugin's name", () => {
		for (const name of [
			...SAFE_COMMANDS,
			...BLOCKED_COMMANDS,
			"status",
			"config",
			"permissions",
			"add-dir",
			"settings",
			"plugins",
			"reset",
			"new",
			"todos",
			"add_dir",
			"adddir",
		])
			expect(isBuiltinName(name), name).toBe(true);
		for (const name of ["forecast", "review", "neo-status", "fc:report"])
			expect(isBuiltinName(name), name).toBe(false);
	});
});
