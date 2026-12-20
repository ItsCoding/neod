import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	classifyScreen,
	createSendLimiter,
	decideSend,
	draftShowsSent,
	MAX_MESSAGE_CHARS,
	matchDelivery,
	menuSelectionIs,
	type ScreenState,
	type SendContext,
	sanitizeMessage,
} from "./pane.js";
import type { ViewEvent } from "./types.js";

/** Screens captured from the real Claude Code 2.1.353 in the dev target (path and version words replaced), colour codes kept. */
const real = (name: string) =>
	readFileSync(
		new URL(`./fixtures/screens/${name}.txt`, import.meta.url),
		"utf8",
	);

const RULE = "─".repeat(60);
// Screens are modeled on the TUI's look (synthetic text; not captured from Claude Code 2.1.349).
const screens = {
	idle: ["● Done.", "", RULE, "❯ ", RULE, "  ? for shortcuts"].join("\n"),
	draft: [
		"● Done.",
		"",
		RULE,
		"❯ fix the lint",
		"  and run the tests",
		RULE,
		"  ? for shortcuts",
	].join("\n"),
	busy: [
		"● Reading files",
		"",
		"✻ Thinking… (esc to interrupt)",
		"",
		RULE,
		"❯ ",
		RULE,
	].join("\n"),
	dialog: [
		"● Bash(rm -rf build)",
		"",
		"Do you want to proceed?",
		"❯ 1. Yes",
		"  2. Yes, and don't ask again",
		"  3. No",
		"",
		"Esc to cancel",
	].join("\n"),
	menu: [
		RULE,
		"❯ /co",
		RULE,
		"  /compact        Summarize the conversation",
		"  /context        Show context usage",
	].join("\n"),
	vim: [RULE, "❯ ", RULE, "-- NORMAL --"].join("\n"),
	busyDraft: [
		"✻ Working… (esc to interrupt)",
		"",
		RULE,
		"❯ half typed",
		RULE,
		"  ? for shortcuts",
	].join("\n"),
	busyEmpty: ["✻ Working… (esc to interrupt)", "", RULE, "❯ ", RULE].join("\n"),
	prose: [
		"● Two options:",
		"1. Fix the lint",
		"2. Run the tests",
		"Would you like to proceed?",
		"",
		RULE,
		"❯ ",
		RULE,
		"  ? for shortcuts",
	].join("\n"),
	placeholder: [
		"● Done.",
		RULE,
		'❯ \x1b[2mTry "fix the lint errors"\x1b[22m',
		RULE,
	].join("\n"),
};

describe("sanitizeMessage", () => {
	it("keeps text, newlines and tabs", () => {
		expect(sanitizeMessage("hello\nworld\tok")).toEqual({
			ok: true,
			text: "hello\nworld\tok",
		});
	});

	it("removes ESC so a message cannot end the bracketed paste and type keystrokes", () => {
		const evil = "innocent\x1b[201~y\r";
		const result = sanitizeMessage(evil);
		expect(result).toEqual({ ok: true, text: "innocent[201~y" });
		if (result.ok) expect(result.text).not.toContain("\x1b");
	});

	it("removes other control characters and C1, turns CR and CRLF into LF", () => {
		expect(sanitizeMessage("a\x00b\x03c\x7fd\x85e\r\nf\rg")).toEqual({
			ok: true,
			text: "abcde\nf\ng",
		});
	});

	it("refuses empty and too long text", () => {
		expect(sanitizeMessage("  \n\t ")).toEqual({ ok: false, reason: "empty" });
		expect(sanitizeMessage("\x1b\x03")).toEqual({ ok: false, reason: "empty" });
		expect(sanitizeMessage("x".repeat(MAX_MESSAGE_CHARS + 1))).toEqual({
			ok: false,
			reason: "too-long",
		});
	});
});

describe("classifyScreen", () => {
	it("recognizes an idle, empty prompt", () => {
		expect(classifyScreen(screens.idle)).toEqual({
			kind: "prompt",
			draft: "",
			busy: false,
		});
	});

	it("reads a multi-line draft", () => {
		expect(classifyScreen(screens.draft)).toEqual({
			kind: "prompt",
			draft: "fix the lint\nand run the tests",
			busy: false,
		});
	});

	it("does not take the dim placeholder for a draft", () => {
		expect(classifyScreen(screens.placeholder)).toEqual({
			kind: "prompt",
			draft: "",
			busy: false,
		});
	});

	it("a dialog without a prompt box below it is a dialog", () => {
		expect(classifyScreen(screens.dialog)).toEqual({
			kind: "dialog",
			question: "Do you want to proceed?",
		});
	});

	it("recognizes busy, a slash menu and vim NORMAL mode", () => {
		expect(classifyScreen(screens.busy)).toEqual({
			kind: "prompt",
			draft: "",
			busy: true,
		});
		expect(
			classifyScreen("✻ Thinking… (esc to interrupt)\n\nsomething"),
		).toEqual({
			kind: "busy",
		});
		expect(classifyScreen(screens.menu)).toEqual({
			kind: "menu",
			draft: "/co",
			selected: [],
		});
		expect(classifyScreen(screens.vim)).toEqual({ kind: "vim-normal" });
	});

	describe("screens of the real Claude Code 2.1.353", () => {
		it("idle: the placeholder-less box is empty, nothing works", () => {
			expect(classifyScreen(real("idle"))).toEqual({
				kind: "prompt",
				draft: "",
				busy: false,
			});
		});

		it("busy: the working footer under the box says so, the spinner line has no 'esc to interrupt'", () => {
			expect(classifyScreen(real("busy"))).toEqual({
				kind: "prompt",
				draft: "",
				busy: true,
			});
		});

		it("a draft is a draft", () => {
			expect(classifyScreen(real("draft"))).toEqual({
				kind: "prompt",
				draft: "half typed",
				busy: false,
			});
		});

		it("the slash menu is drawn ABOVE the box, and its highlighted row is known", () => {
			expect(classifyScreen(real("menu"))).toEqual({
				kind: "menu",
				draft: "/co",
				selected: ["copy"],
			});
		});

		it("a menu of ONE highlighted row is a menu: Enter would run that row, so it must be the pasted command", () => {
			const one = (row: string, draft: string) =>
				classifyScreen(
					[
						"  ● Done.",
						"",
						`  ❯ ${row}`,
						RULE,
						`❯\u00a0${draft}`,
						RULE,
						"  ⏸ manual mode on",
					].join("\n"),
				);
			const same = one("/compact                    Summarize", "/compact");
			expect(same).toEqual({
				kind: "menu",
				draft: "/compact",
				selected: ["compact"],
			});
			if (same.kind !== "menu") throw new Error("not a menu");
			expect(menuSelectionIs(same.selected, "/compact")).toBe(true);
			const other = one(
				"/config                     Open settings",
				"/forecast",
			);
			if (other.kind !== "menu") throw new Error("not a menu");
			expect(other.selected).toEqual(["config"]);
			expect(menuSelectionIs(other.selected, "/forecast")).toBe(false);
		});

		describe("fail closed: any menu-shaped line next to the box under a / draft is a menu, and Enter needs a highlighted row that reads and is the command", () => {
			const around = (above: string[], draft: string, below: string[] = []) =>
				classifyScreen(
					[
						"  ● Done.",
						"",
						...above,
						RULE,
						`❯ ${draft}`,
						RULE,
						...below,
						"  ⏸ manual mode on",
					].join("\n"),
				);
			/** What the sender does with the screen after a paste of `sent`: "runs-it" is the only outcome that presses Enter. */
			const outcome = (screen: ScreenState, sent: string) => {
				if (screen.kind !== "menu") return screen.kind;
				return menuSelectionIs(screen.selected, sent) ? "runs-it" : "refused";
			};

			it("one row that is not highlighted", () => {
				const screen = around(
					["    /compact                    Summarize"],
					"/compact",
				);
				expect(screen).toEqual({
					kind: "menu",
					draft: "/compact",
					selected: [],
				});
				expect(outcome(screen, "/compact")).toBe("refused");
			});

			it("a highlighted row with no description, or one space before it", () => {
				for (const row of [
					"  ❯ /weather:forecast-weekly-report",
					"  ❯ /weather:forecast-weekly-report Weekly",
				]) {
					const screen = around(
						[row, "    /forecast-daily             Daily forecast"],
						"/forecast",
					);
					expect(screen).toEqual({
						kind: "menu",
						draft: "/forecast",
						selected: ["weather:forecast-weekly-report"],
					});
					expect(outcome(screen, "/forecast")).toBe("refused");
				}
				// the same kind of row, read cleanly and equal to the command, is the one Enter may run
				expect(
					outcome(around(["  ❯ /forecast"], "/forecast"), "/forecast"),
				).toBe("runs-it");
			});

			it("a highlighted row whose name is cut or has a character outside the name set does not read, so nothing runs", () => {
				for (const row of [
					"  ❯ /weather:forecast-weekly-rep…   Weekly forecast",
					"  ❯ /forecast…                      Forecast",
					"  ❯ /forecast★                      Forecast",
				]) {
					const screen = around(
						[row, "    /forecast-daily             Daily forecast"],
						"/forecast",
					);
					expect(screen).toMatchObject({ kind: "menu", selected: [] });
					expect(outcome(screen, "/forecast")).toBe("refused");
				}
			});

			it("a pointer row that does not read does not hand the choice to a pointer row further up", () => {
				const screen = around(
					[
						"  ❯ /forecast                  An older highlighted row",
						"  ❯ /weather:forecast-weekly-rep…   Cut",
						"    /forecast-daily             Daily forecast",
					],
					"/forecast",
				);
				expect(screen).toMatchObject({ kind: "menu", selected: [] });
			});

			it("a > pointer: one row and two rows", () => {
				const one = around(
					["  > /config                   Open settings"],
					"/forecast",
				);
				expect(one).toEqual({
					kind: "menu",
					draft: "/forecast",
					selected: ["config"],
				});
				expect(outcome(one, "/forecast")).toBe("refused");
				const two = around(
					[
						"  > /forecast-weekly          Weekly forecast",
						"    /forecast-daily           Daily forecast",
					],
					"/forecast",
				);
				expect(two).toMatchObject({
					kind: "menu",
					selected: ["forecast-weekly"],
				});
				expect(outcome(two, "/forecast")).toBe("refused");
				// a > row that is the command is read like a ❯ row
				expect(
					outcome(
						around(["  > /forecast                 Forecast"], "/forecast"),
						"/forecast",
					),
				).toBe("runs-it");
			});

			it("one row below the box (the older prototype), highlighted or not", () => {
				const plain = around([], "/compact", [
					"  /compact                    Summarize",
				]);
				expect(plain).toEqual({
					kind: "menu",
					draft: "/compact",
					selected: [],
				});
				expect(outcome(plain, "/compact")).toBe("refused");
				const pointed = around([], "/forecast", [
					"  ❯ /config                   Open settings",
				]);
				expect(pointed).toMatchObject({ kind: "menu", selected: ["config"] });
				expect(outcome(pointed, "/forecast")).toBe("refused");
				// a menu above AND below: which row Enter runs is not known
				expect(
					around(["  ❯ /forecast                 Forecast"], "/forecast", [
						"  /compact                    Summarize",
					]),
				).toMatchObject({ kind: "menu", selected: [] });
			});

			it("a status line under the box that starts with a path is no menu row: Load's /reload-plugins is still read, and an empty box is a prompt", () => {
				const menu = [
					"  ❯ /reload-plugins            Activate pending plugin changes",
					"    /reload-skills             Pick up skills",
				];
				for (const status of [
					["  /home/user/proj · main"],
					["  ⏸ manual mode on", "  /home/user/proj · main"],
					["  /home/user/proj · main", "  /home/user/other · dev"],
					["/home/user/proj"],
				]) {
					const screen = around(menu, "/reload-plugins", status);
					expect(screen, status.join("|")).toEqual({
						kind: "menu",
						draft: "/reload-plugins",
						selected: ["reload-plugins"],
					});
					expect(outcome(screen, "/reload-plugins")).toBe("runs-it");
					// no menu: an empty prompt, and a one-row and two-row status line do not make it a menu
					expect(around([], "", status), status.join("|")).toEqual({
						kind: "prompt",
						draft: "",
						busy: false,
					});
					expect(around([], "/compact", status).kind).toBe("prompt");
				}
			});

			it("accepted limit: below the box, a row with no pointer and no description, or a cut name, reads as a prompt", () => {
				// only the older prototype drew its menu below the box (2.1.353 draws it above), and only a row that is not highlighted
				// and has neither a description nor a whole name falls here. A pointer row below still counts (see the tests above).
				for (const below of [
					["  /forecast-weekly-report"],
					["  /forecast-weekly-rep…  Cut"],
				])
					expect(around([], "/forecast", below).kind, below.join("|")).toBe(
						"prompt",
					);
				expect(
					around([], "/forecast", ["  ❯ /forecast-weekly-report"]).kind,
				).toBe("menu");
			});

			it("menu-shaped lines are a menu only under a / draft", () => {
				expect(
					around(["  ❯ /compact                  Summarize"], "hello").kind,
				).toBe("prompt");
				expect(
					around([], "hello", ["  /compact                    Summarize"]).kind,
				).toBe("prompt");
			});
		});

		it("only the rows directly above the box are the menu: an old echoed prompt higher up does not decide the highlighted row", () => {
			const screen = classifyScreen(
				[
					"❯ /forecast  next week please",
					"",
					"● It is sunny.",
					"",
					"  ❯ /forecast-weekly          Weekly forecast",
					"    /forecast-daily           Daily forecast",
					RULE,
					"❯\u00a0/forecast",
					RULE,
					"  ? for shortcuts",
				].join("\n"),
			);
			expect(screen).toEqual({
				kind: "menu",
				draft: "/forecast",
				selected: ["forecast-weekly"],
			});
			if (screen.kind !== "menu") throw new Error("not a menu");
			expect(menuSelectionIs(screen.selected, "/forecast")).toBe(false);
		});

		it("a bare /cost shows the menu with the highlighted row '/usage (cost)': Enter would run /usage, which is the pasted command's alias", () => {
			// modelled on the real screen: two rows and a wrapped line above the box, the first row highlighted
			const menu = [
				"  ❯ /usage (cost)               Show session cost, plan usage, and activity stats",
				"    /context                    Show what fills the context",
				"    /doctor                     Health-check your setup and fix issues: installation, unused extensions, duplicated or",
				"                                bloated memory files, slow hooks, updates, permissions",
				RULE,
				"❯\u00a0/cost",
				RULE,
				"  ⏸ manual mode on",
			].join("\n");
			const screen = classifyScreen(menu);
			expect(screen).toEqual({
				kind: "menu",
				draft: "/cost",
				selected: ["usage", "cost"],
			});
			if (screen.kind !== "menu") throw new Error("not a menu");
			expect(menuSelectionIs(screen.selected, "/cost")).toBe(true);
			expect(menuSelectionIs(screen.selected, "/usage")).toBe(true);
			// Enter on another command's row would run that one
			expect(menuSelectionIs(["compact"], "/cost")).toBe(false);
			expect(menuSelectionIs([], "/cost")).toBe(false);
		});

		it("a panel (no prompt box) is not a prompt, and a /word in the output above an empty box is no menu", () => {
			expect(classifyScreen(real("panel-usage")).kind).toBe("unknown");
			const output = [
				"  /compact        Summarize the conversation",
				"  /context        Show context usage",
				RULE,
				"❯\u00a0",
				RULE,
				"  ? for shortcuts",
			].join("\n");
			expect(classifyScreen(output)).toEqual({
				kind: "prompt",
				draft: "",
				busy: false,
			});
		});

		it("vim: insert mode shows '-- INSERT --', normal mode shows nothing, so it is told by the editor mode", () => {
			const insert = [
				RULE,
				"❯\u00a0hello",
				RULE,
				"  -- INSERT -- ⏸ manual mode on",
			].join("\n");
			const normal = [RULE, "❯\u00a0hello", RULE, "  ⏸ manual mode on"].join(
				"\n",
			);
			expect(classifyScreen(insert, { vim: true })).toMatchObject({
				kind: "prompt",
			});
			expect(classifyScreen(normal, { vim: true })).toEqual({
				kind: "vim-normal",
			});
			// without vim the same screen is an ordinary prompt
			expect(classifyScreen(normal)).toMatchObject({ kind: "prompt" });
		});
	});

	it("sees a draft typed while Claude works", () => {
		expect(classifyScreen(screens.busyDraft)).toEqual({
			kind: "prompt",
			draft: "half typed",
			busy: true,
		});
		expect(
			decideSend({
				live: { status: "busy" },
				screen: classifyScreen(screens.busyDraft),
				paneInMode: false,
				text: "hi",
			}),
		).toMatchObject({ ok: false, reason: "composer-not-empty" });
	});

	it("an empty prompt under a working line is busy", () => {
		expect(classifyScreen(screens.busyEmpty)).toEqual({
			kind: "prompt",
			draft: "",
			busy: true,
		});
		const ctx = (text: string) => ({
			live: { status: "idle" as const },
			screen: classifyScreen(screens.busyEmpty),
			paneInMode: false,
			text,
		});
		expect(decideSend(ctx("hi"))).toEqual({ ok: true, willQueue: true });
		expect(decideSend(ctx("/cost"))).toMatchObject({
			ok: false,
			reason: "busy-command",
		});
	});

	it("Claude's prose with a question and a numbered list above an empty prompt box is a prompt", () => {
		expect(classifyScreen(screens.prose)).toEqual({
			kind: "prompt",
			draft: "",
			busy: false,
		});
	});

	it("reads the no-break space after the prompt marker like a space", () => {
		expect(classifyScreen(["● ok", RULE, "❯\u00a0", RULE].join("\n"))).toEqual({
			kind: "prompt",
			draft: "",
			busy: false,
		});
		expect(
			classifyScreen(["● ok", RULE, "❯\u00a0two words", RULE].join("\n")),
		).toEqual({ kind: "prompt", draft: "two words", busy: false });
	});

	it("says unknown for anything else, including an empty capture", () => {
		expect(classifyScreen("$ ls\nfile")).toEqual({ kind: "unknown" });
		expect(classifyScreen("")).toEqual({ kind: "unknown" });
	});
});

const base = (over: Partial<SendContext> = {}): SendContext => ({
	live: { status: "idle" },
	screen: { kind: "prompt", draft: "", busy: false },
	paneInMode: false,
	text: "please continue",
	...over,
});

describe("decideSend", () => {
	it("allows a message into an idle, empty prompt", () => {
		expect(decideSend(base())).toEqual({ ok: true, willQueue: false });
	});

	it("never types into a dialog: the registry says waiting, or the screen shows one", () => {
		expect(
			decideSend(
				base({ live: { status: "waiting", waitingFor: "permission prompt" } }),
			),
		).toMatchObject({ ok: false, reason: "waiting-for-answer" });
		// the registry has not caught up: still idle, but the screen shows the dialog
		expect(
			decideSend(base({ screen: classifyScreen(screens.dialog) })),
		).toMatchObject({ ok: false, reason: "waiting-for-answer" });
	});

	it("refuses in tmux copy mode, with a menu open, in vim NORMAL mode and over a draft", () => {
		expect(decideSend(base({ paneInMode: true }))).toMatchObject({
			reason: "copy-mode",
		});
		expect(
			decideSend(
				base({ screen: { kind: "menu", draft: "/co", selected: [] } }),
			),
		).toMatchObject({
			reason: "menu-open",
		});
		expect(decideSend(base({ screen: { kind: "vim-normal" } }))).toMatchObject({
			reason: "vim-normal",
		});
		expect(
			decideSend(
				base({ screen: { kind: "prompt", draft: "half typed", busy: false } }),
			),
		).toMatchObject({ reason: "composer-not-empty" });
	});

	it("queues a plain message while Claude works but holds a command", () => {
		expect(decideSend(base({ live: { status: "busy" } }))).toEqual({
			ok: true,
			willQueue: true,
		});
		expect(
			decideSend(base({ live: { status: "busy" }, text: "/compact" })),
		).toMatchObject({ reason: "busy-command" });
		expect(
			decideSend(base({ live: { status: "busy" }, text: "!ls" })),
		).toMatchObject({ reason: "busy-command" });
	});

	it("refuses when no Claude process runs in the pane", () => {
		expect(decideSend(base({ live: null }))).toMatchObject({
			reason: "not-live",
		});
	});

	it("still sends when the screen could not be read and the registry says idle", () => {
		expect(decideSend(base({ screen: null }))).toEqual({
			ok: true,
			willQueue: false,
		});
	});
});

describe("draftShowsSent", () => {
	it("accepts [Image #n] markers only for a sent text that is that many image paths (measured on 2.1.353: a paste of nothing but image paths becomes markers)", () => {
		expect(draftShowsSent("[Image #1]", "/home/a/pic.png")).toBe(true);
		expect(draftShowsSent("[Image #2]", "/home/a/pic.PNG ")).toBe(true);
		expect(draftShowsSent("[Image #3]", "'/home/a b/pic.jpg'")).toBe(true);
		expect(draftShowsSent("[Image #4]", "/home/a\\ b/pic.webp")).toBe(true);
		expect(draftShowsSent("[Image #3] [Image #4]", "/a/p.png /a/q.gif")).toBe(
			true,
		);
		// not any text at all
		expect(draftShowsSent("[Image #1]", "hello")).toBe(false);
		expect(draftShowsSent("[Image #1]", "/home/a/note.txt")).toBe(false);
		expect(draftShowsSent("[Image #1]", "Attached: /home/a/pic.png")).toBe(
			false,
		);
		expect(draftShowsSent("[Image #1]", "/home/a/pic.png what is this")).toBe(
			false,
		);
		// the number of markers is the number of paths
		expect(draftShowsSent("[Image #1]", "/a/p.png /a/q.png")).toBe(false);
		expect(draftShowsSent("[Image #1] [Image #2]", "/a/p.png")).toBe(false);
		// a relative path is no attachment of neo's
		expect(draftShowsSent("[Image #1]", "pic.png")).toBe(false);
	});
	it("is true when the prompt box shows what was pasted, however Claude Code wraps or collapses it", () => {
		expect(draftShowsSent("hello", "hello")).toBe(true);
		expect(draftShowsSent("[Pasted text #1 +3 lines]", "a\nb\nc")).toBe(true);
		expect(
			draftShowsSent(
				"fix the lint\n and run",
				"fix the lint\nand run the tests",
			),
		).toBe(true);
		expect(draftShowsSent("", "x")).toBe(false);
		expect(draftShowsSent("other text", "hello")).toBe(false);
	});
});

describe("matchDelivery", () => {
	const at = "2026-01-01T00:00:00Z";
	const user = (text: string): ViewEvent => ({
		id: "u",
		at,
		lane: "main",
		kind: "user-message",
		text,
		origin: "human",
		images: 0,
	});
	const queue = (text: string): ViewEvent => ({
		id: "q",
		at,
		lane: "main",
		kind: "queue",
		operation: "enqueue",
		text,
	});
	const command = (name: string): ViewEvent => ({
		id: "c",
		at,
		lane: "main",
		kind: "local-command",
		command: name,
		args: "",
	});

	it("sees the message arrive, queued or delivered", () => {
		expect(matchDelivery("hi there", [])).toBe("pending");
		expect(matchDelivery("hi there", [queue("hi there")])).toBe("queued");
		expect(
			matchDelivery("hi there", [queue("hi there"), user("hi there")]),
		).toBe("delivered");
		expect(matchDelivery("a\r\nb", [user("a\nb")])).toBe("delivered");
	});

	it("ignores invisible characters, CRLF and trailing spaces", () => {
		expect(matchDelivery("a  \r\nb\u200b", [user("a\nb")])).toBe("delivered");
		expect(matchDelivery("a\nb", [user("a \u2060\nb  ")])).toBe("delivered");
	});

	it("sees a slash command run", () => {
		expect(matchDelivery("/model sonnet", [command("model")])).toBe(
			"delivered",
		);
		expect(matchDelivery("/model sonnet", [command("compact")])).toBe(
			"pending",
		);
	});
});

describe("createSendLimiter", () => {
	it("allows a burst up to the limit, then waits for the window to pass", () => {
		const limiter = createSendLimiter(3, 1000);
		expect([
			limiter.take(0),
			limiter.take(10),
			limiter.take(20),
			limiter.take(30),
		]).toEqual([true, true, true, false]);
		expect(limiter.take(1005)).toBe(true);
	});
});
