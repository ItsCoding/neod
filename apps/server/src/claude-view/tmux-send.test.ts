import type { RunScriptOptions } from "@neo/host";
import { NeoError } from "@neo/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { PASTE_SETTLE_MS } from "./pane.js";
import type { HookLiveState } from "./plugin/spool.js";
import type { RunScript } from "./probe.js";
import {
	BUFFER_NAME,
	CAPTURE_SCRIPT,
	ENTER_SCRIPT,
	KEY_SCRIPT,
	LOOK_SCRIPT,
	PASTE_SCRIPT,
} from "./tmux-scripts.js";
import {
	closeOverlay,
	PEEK,
	peekPane,
	randomBufferName,
	sendViaTmux,
	stopViaTmux,
	type TmuxIo,
	type TmuxSendInput,
	type UnknownHold,
} from "./tmux-send.js";

const ID = "abcdefghij";
const PID = 4321;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RULE = "─".repeat(60);
const NOW = 1_800_000_000;
const PANE = { paneId: "%3", serverPid: 777 };
const SESSION = { pid: PID, ...PANE };
/** The pane id and the tmux server pid after the terminal id and the Claude pid in every program's arguments. */
const REF = ["%3", "777"];

const screens = {
	idle: ["● Done.", "", RULE, "❯ ", RULE, "  ? for shortcuts"].join("\n"),
	shows: (text: string) =>
		["● Done.", "", RULE, `❯ ${text}`, RULE, "  ? for shortcuts"].join("\n"),
	busy: ["✻ Working… (esc to interrupt)", "", RULE, "❯ ", RULE].join("\n"),
	dialog: [
		"● Bash(rm -rf build)",
		"",
		"Do you want to proceed?",
		"❯ 1. Yes",
		"  2. No",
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
	garbage: "$ ls\nfile",
};

interface LookState {
	mode?: number;
	alive?: boolean;
	status?: "idle" | "busy" | "waiting" | "none";
	sessionId?: string;
	screen?: string;
	waitingFor?: string;
	/** Seconds since the registry's status last changed (default 5). */
	ago?: number;
	/** Use `statusUpdatedAt` for the time instead of `updatedAt`, in ms. */
	statusMs?: boolean;
}
const look = (s: LookState = {}) => {
	const status = s.status ?? "idle";
	return [
		`mode ${s.mode ?? 0} 4242`,
		`alive ${s.alive === false ? 0 : 1}`,
		`reg ${
			status === "none"
				? ""
				: JSON.stringify({
						pid: PID,
						sessionId: s.sessionId ?? A,
						cwd: "/work/demo",
						startedAt: 1,
						status,
						...(s.waitingFor ? { waitingFor: s.waitingFor } : {}),
						updatedAt: NOW - 5,
						...(s.ago !== undefined
							? s.statusMs
								? { statusUpdatedAt: (NOW - s.ago) * 1000 }
								: { updatedAt: NOW - s.ago }
							: {}),
					})
		}`,
		"screen",
		s.screen ?? screens.idle,
	].join("\n");
};

type Answer = { code?: number; stdout?: string } | Error;
interface Call extends RunScriptOptions {
	name: string;
}
let queue: { script: string; answer: Answer }[];
let calls: Call[];
let waits: number[];
let buffers: number;

const NAMES = new Map([
	[LOOK_SCRIPT, "LOOK"],
	[PASTE_SCRIPT, "PASTE"],
	[ENTER_SCRIPT, "ENTER"],
	[KEY_SCRIPT, "KEY"],
	[CAPTURE_SCRIPT, "CAPTURE"],
]);
const run: RunScript = async (options) => {
	const name = NAMES.get(options.script) ?? "OTHER";
	calls.push({ ...options, name });
	const next = queue.shift();
	if (!next) throw new Error(`unexpected call ${name}`);
	if (next.script !== options.script)
		throw new Error(`expected ${NAMES.get(next.script)}, got ${name}`);
	if (next.answer instanceof Error) throw next.answer;
	return { code: 0, stdout: "", stderr: "", ...next.answer };
};
const io = (target?: string): TmuxIo => ({
	run,
	target,
	sleep: async (ms) => {
		waits.push(ms);
	},
	bufferName: () => `neo-cv-abcdefghij${String(++buffers).padStart(2, "0")}`,
});
const expectCalls = (...steps: [string, Answer?][]) => {
	queue = steps.map(([script, answer]) => ({ script, answer: answer ?? {} }));
};
const lookAnswer = (s?: LookState): [string, Answer] => [
	LOOK_SCRIPT,
	{ stdout: look(s) },
];
const names = () => calls.map((c) => c.name);

const input = (
	text: string,
	over: Partial<TmuxSendInput> = {},
): TmuxSendInput => ({
	terminalId: ID,
	session: { pid: PID, sessionId: A, ...PANE },
	nowSeconds: NOW,
	text,
	...over,
});

beforeEach(() => {
	queue = [];
	calls = [];
	waits = [];
	buffers = 0;
});

describe("the pane of the followed Claude", () => {
	it("every step names the pane and tmux server of the probe, and a program that refuses the pane (exit 3) ends the send as not-live without the next step", async () => {
		expectCalls(lookAnswer(), [PASTE_SCRIPT, { code: 3 }]);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "not-live",
			pasted: true,
		});
		expect(names()).toEqual(["LOOK", "PASTE"]);
		for (const c of calls) expect(c.args?.slice(2, 4)).toEqual(REF);
		queue = [];
		calls = [];
		expectCalls(lookAnswer({ status: "busy" }), [KEY_SCRIPT, { code: 3 }]);
		expect(await stopViaTmux(io(), keyInput)).toMatchObject({
			ok: false,
			reason: "not-live",
		});
		for (const c of calls) expect(c.args?.slice(2, 4)).toEqual(REF);
	});
});

describe("sendViaTmux", () => {
	it("looks, pastes from stdin, looks again, then presses Enter", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("hello") }),
			[ENTER_SCRIPT],
		);
		expect(await sendViaTmux(io(), input("hello"))).toEqual({
			ok: true,
			willQueue: false,
		});
		expect(names()).toEqual(["LOOK", "PASTE", "LOOK", "ENTER"]);
		expect(calls[0]?.args).toEqual([ID, String(PID), ...REF]);
		expect(calls[1]).toMatchObject({
			args: [ID, String(PID), ...REF, "neo-cv-abcdefghij01", "cr"],
			stdin: "hello",
		});
		expect(calls[3]?.args).toEqual([ID, String(PID), ...REF, "idle"]);
		expect(waits).toEqual([PASTE_SETTLE_MS]);
		expect(JSON.stringify(calls.map((c) => c.args))).not.toContain("hello");
		expect(calls.every((c) => !("target" in c))).toBe(true);
	});

	it("calls beforeEnter after the look that shows the text and before Enter, and not when the send stops earlier", async () => {
		const order: string[] = [];
		const watching = (name: string) => () => order.push(name);
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("hello") }),
			[ENTER_SCRIPT],
		);
		const wrapped: TmuxIo = {
			...io(),
			run: async (o) => {
				order.push(NAMES.get(o.script) ?? "OTHER");
				return run(o);
			},
		};
		await sendViaTmux(
			wrapped,
			input("hello", { beforeEnter: watching("watch") }),
		);
		expect(order).toEqual(["LOOK", "PASTE", "LOOK", "watch", "ENTER"]);
		order.length = 0;
		queue = [];
		calls = [];
		expectCalls(lookAnswer({ status: "waiting" }));
		await sendViaTmux(
			wrapped,
			input("hello", { beforeEnter: watching("watch") }),
		);
		expect(order).toEqual(["LOOK"]);
		queue = [];
		calls = [];
		order.length = 0;
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.dialog }),
		);
		await sendViaTmux(
			wrapped,
			input("hello", { beforeEnter: watching("watch") }),
		);
		expect(order).not.toContain("watch");
	});

	it("passes the machine as the driver target", async () => {
		expectCalls(lookAnswer());
		await sendViaTmux(io("dev-box"), input("hello", { whileBusy: "hold" }));
		expect(calls.every((c) => c.target === "dev-box")).toBe(true);
	});

	it("refuses before pasting: waiting by registry or hook, dialog, draft, menu, vim, copy mode, not live", async () => {
		const hookWaiting: HookLiveState = {
			session: A,
			status: "waiting",
			waitingFor: "permission prompt",
			pausedForBackground: false,
			agents: [],
			lastEvent: "Notification",
			updatedAt: NOW - 1,
		};
		const cases: [
			string,
			LookState | "down",
			Partial<TmuxSendInput>,
			string,
		][] = [
			["registry waiting", { status: "waiting" }, {}, "waiting-for-answer"],
			[
				"hook waiting",
				{ status: "idle" },
				{ hook: hookWaiting },
				"waiting-for-answer",
			],
			["dialog screen", { screen: screens.dialog }, {}, "waiting-for-answer"],
			[
				"draft",
				{ screen: screens.shows("half typed") },
				{},
				"composer-not-empty",
			],
			["menu", { screen: screens.menu }, {}, "menu-open"],
			["vim", { screen: screens.vim }, {}, "vim-normal"],
			["copy mode", { mode: 1 }, {}, "copy-mode"],
			["dead pid", { alive: false }, {}, "not-live"],
			["no registry entry", { status: "none" }, {}, "not-live"],
			[
				"the same process under another session (a /clear in place): tried again",
				{ sessionId: B },
				{},
				"session-changed",
			],
			["another process", { alive: false, sessionId: B }, {}, "not-live"],
		];
		for (const [name, state, over, reason] of cases) {
			queue = [];
			calls = [];
			expectCalls(lookAnswer(state as LookState));
			const r = await sendViaTmux(io(), input("hello", over));
			expect(r, name).toMatchObject({ ok: false, reason, pasted: false });
			expect(names(), name).toEqual(["LOOK"]);
		}
		queue = [];
		calls = [];
		expectCalls([LOOK_SCRIPT, { code: 3 }]);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "not-live",
			pasted: false,
		});
		expect(names()).toEqual(["LOOK"]);
	});

	it("Claude stopped or in the background (exit 8) is its own refusal that says how to bring it back", async () => {
		const hint =
			"Claude Code is stopped or in the background. Open the terminal and type `fg`.";
		expectCalls([LOOK_SCRIPT, { code: 8 }]);
		expect(await sendViaTmux(io(), input("hello"))).toEqual({
			ok: false,
			reason: "stopped",
			hint,
			pasted: false,
		});
		// stopped when the paste starts: the program checks first, so nothing was typed
		queue = [];
		calls = [];
		expectCalls(lookAnswer(), [PASTE_SCRIPT, { code: 8 }]);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "stopped",
			hint,
			pasted: false,
		});
		queue = [];
		calls = [];
		expectCalls(lookAnswer({ status: "busy" }), [KEY_SCRIPT, { code: 8 }]);
		expect(await stopViaTmux(io(), keyInput)).toMatchObject({
			ok: false,
			reason: "not-live",
			hint,
		});
	});

	it("the hook state ends a session the registry still lists", async () => {
		expectCalls(lookAnswer());
		const ended: HookLiveState = {
			session: A,
			status: "ended",
			pausedForBackground: false,
			agents: [],
			lastEvent: "SessionEnd",
			updatedAt: NOW - 1,
		};
		expect(
			await sendViaTmux(io(), input("hello", { hook: ended })),
		).toMatchObject({
			reason: "not-live",
		});
	});

	it("holds while Claude works, and types only when told to", async () => {
		expectCalls(lookAnswer({ status: "busy" }));
		expect(await sendViaTmux(io(), input("next"))).toMatchObject({
			ok: false,
			reason: "busy",
			pasted: false,
		});
		expect(names()).toEqual(["LOOK"]);
		// a spinner above an empty box with an idle registry is busy too
		queue = [];
		calls = [];
		expectCalls(lookAnswer({ screen: screens.busy }));
		expect(await sendViaTmux(io(), input("next"))).toMatchObject({
			reason: "busy",
		});
		queue = [];
		calls = [];
		expectCalls(
			lookAnswer({ status: "busy" }),
			[PASTE_SCRIPT],
			lookAnswer({ status: "busy", screen: screens.shows("next") }),
			[ENTER_SCRIPT],
		);
		expect(
			await sendViaTmux(io(), input("next", { whileBusy: "type" })),
		).toEqual({ ok: true, willQueue: true });
		// a command is held while busy whichever the setting is
		queue = [];
		calls = [];
		expectCalls(lookAnswer({ status: "busy" }));
		expect(
			await sendViaTmux(io(), input("/cost", { whileBusy: "type" })),
		).toMatchObject({ ok: false, reason: "busy-command", pasted: false });
	});

	it("a dialog that opened during the paste stops the Enter", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.dialog }),
		);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "dialog-opened",
			pasted: true,
		});
		expect(names()).toEqual(["LOOK", "PASTE", "LOOK"]);
		// the registry says waiting while the screen still looks like a prompt
		queue = [];
		calls = [];
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ status: "waiting", screen: screens.shows("hello") }),
		);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			reason: "dialog-opened",
			pasted: true,
		});
		expect(names()).not.toContain("ENTER");
	});

	it("a turn that starts during the paste stops the Enter: the text stays, nothing is queued by surprise", async () => {
		const stays = {
			ok: false,
			reason: "not-in-prompt",
			pasted: true,
		};
		// the registry turned busy
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ status: "busy", screen: screens.shows("hello") }),
		);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject(stays);
		expect(names()).not.toContain("ENTER");
		// only the screen says so (the real footer sits under the box)
		queue = [];
		calls = [];
		const footer = [RULE, "❯ hello", RULE, "  esc to interrupt"].join("\n");
		expectCalls(lookAnswer(), [PASTE_SCRIPT], lookAnswer({ screen: footer }));
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject(stays);
		expect(names()).not.toContain("ENTER");
		// the hook state says so
		queue = [];
		calls = [];
		let state: HookLiveState["status"] = "idle";
		const hook = (): HookLiveState => ({
			session: A,
			status: state,
			pausedForBackground: false,
			agents: [],
			lastEvent: "UserPromptSubmit",
			updatedAt: NOW,
		});
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("hello") }),
		);
		const wrapped: TmuxIo = {
			...io(),
			run: async (o) => {
				const r = await run(o);
				if (o.script === PASTE_SCRIPT) state = "busy";
				return r;
			},
		};
		// the hook is read at each look: busy only at the second one
		expect(await sendViaTmux(wrapped, input("hello", { hook }))).toMatchObject(
			stays,
		);
		expect(names()).not.toContain("ENTER");
	});

	it("the shell's idle-only Enter exits busy: the text stays and the outcome is the same", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("hello") }),
			[ENTER_SCRIPT, { code: 7 }],
		);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "not-in-prompt",
			pasted: true,
		});
	});

	it("a message that queues on purpose is still entered while Claude works", async () => {
		expectCalls(
			lookAnswer({ status: "busy" }),
			[PASTE_SCRIPT],
			lookAnswer({ status: "busy", screen: screens.shows("next") }),
			[ENTER_SCRIPT],
		);
		await sendViaTmux(io(), input("next", { whileBusy: "type" }));
		expect(calls[3]?.args?.[4]).toBe("any");
	});

	it("a draft that grew far beyond the message keeps the Enter back", async () => {
		const long = `${"hello"} ${"and a lot more the owner typed meanwhile".repeat(2)}`;
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows(long) }),
		);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "not-in-prompt",
			pasted: true,
		});
		expect(names()).not.toContain("ENTER");
	});

	it("a watch that could not start ends the send before Enter: not-watched", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("hello") }),
		);
		const r = await sendViaTmux(
			io(),
			input("hello", {
				beforeEnter: () => {
					throw new Error("the view was closed");
				},
			}),
		);
		expect(r).toMatchObject({ ok: false, reason: "not-watched", pasted: true });
		expect(names()).not.toContain("ENTER");
	});

	it("a pasted bare /command may show Claude Code's menu: Enter only when the highlighted row is that command", async () => {
		const real = [
			"  ❯ /usage (cost)   Show session cost and plan usage",
			"    /copy           Copy the last response",
			RULE,
			"❯ /cost",
			RULE,
			"  ? for shortcuts",
		].join("\n");
		expectCalls(lookAnswer(), [PASTE_SCRIPT], lookAnswer({ screen: real }), [
			ENTER_SCRIPT,
		]);
		expect(await sendViaTmux(io(), input("/cost"))).toEqual({
			ok: true,
			willQueue: false,
		});
		// the highlighted row is something else: no Enter
		queue = [];
		calls = [];
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: real.replace("❯ /usage (cost)", "❯ /copy") }),
		);
		expect(await sendViaTmux(io(), input("/cost"))).toMatchObject({
			ok: false,
			reason: "not-in-prompt",
		});
		expect(names()).not.toContain("ENTER");
	});

	it("a menu of one row: Enter only when that row is the pasted command, never for another command, a blocked one included", async () => {
		const oneRow = (row: string, draft: string) =>
			[
				"● Done.",
				"",
				`  ❯ ${row}`,
				RULE,
				`❯\u00a0${draft}`,
				RULE,
				"  ? for shortcuts",
			].join("\n");
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({
				screen: oneRow("/compact                   Summarize", "/compact"),
			}),
			[ENTER_SCRIPT],
		);
		expect(await sendViaTmux(io(), input("/compact"))).toEqual({
			ok: true,
			willQueue: false,
		});
		for (const row of [
			"/config                    Open settings",
			"/forecast-weekly           Weekly forecast",
		]) {
			queue = [];
			calls = [];
			expectCalls(
				lookAnswer(),
				[PASTE_SCRIPT],
				lookAnswer({ screen: oneRow(row, "/forecast") }),
			);
			expect(await sendViaTmux(io(), input("/forecast"))).toMatchObject({
				ok: false,
				reason: "not-in-prompt",
				pasted: true,
			});
			expect(names()).not.toContain("ENTER");
		}
	});

	it("every menu-shaped line next to the box leaves the text in the prompt without Enter: an unhighlighted row, a row that does not read, a > row, a row below the box", async () => {
		const around = (above: string[], below: string[] = []) =>
			[
				"● Done.",
				"",
				...above,
				RULE,
				"❯ /forecast",
				RULE,
				...below,
				"  ? for shortcuts",
			].join("\n");
		const shapes = {
			"one unhighlighted row": around([
				"    /forecast                  Forecast",
			]),
			"a highlighted row with no description": around([
				"  ❯ /weather:forecast-weekly-report",
				"    /forecast-daily            Daily forecast",
			]),
			"a cut name": around([
				"  ❯ /weather:forecast-weekly-rep…   Weekly",
				"    /forecast-daily            Daily forecast",
			]),
			"a > pointer on another command": around([
				"  > /config                    Open settings",
			]),
			"one row below the box": around(
				[],
				["  /forecast                    Forecast"],
			),
			"a highlighted row below the box": around(
				[],
				["  ❯ /config                    Open settings"],
			),
		};
		for (const [shape, screen] of Object.entries(shapes)) {
			queue = [];
			calls = [];
			expectCalls(lookAnswer(), [PASTE_SCRIPT], lookAnswer({ screen }));
			expect(await sendViaTmux(io(), input("/forecast")), shape).toMatchObject({
				ok: false,
				reason: "not-in-prompt",
				pasted: true,
			});
			expect(names(), shape).not.toContain("ENTER");
		}
	});

	it("the shell's last veto stops the Enter", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("hello") }),
			[ENTER_SCRIPT, { code: 5 }],
		);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "dialog-opened",
			pasted: true,
		});
	});

	it("no Enter when the prompt does not show the text", async () => {
		for (const screen of [
			screens.idle,
			screens.garbage,
			screens.menu,
			"",
			screens.shows("other words"),
		]) {
			queue = [];
			calls = [];
			expectCalls(lookAnswer(), [PASTE_SCRIPT], lookAnswer({ screen }));
			expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
				ok: false,
				reason: "not-in-prompt",
				pasted: true,
			});
			expect(names()).not.toContain("ENTER");
		}
	});

	describe("an unreadable screen is held on first sight and pasted into only at a look 2 s later with the same registry status and timestamp", () => {
		const garbage = screens.garbage;
		const NOW_MS = NOW * 1000;
		it("first sight: held, nothing pasted, however old the registry's timestamp is", async () => {
			for (const state of [{ ago: 0 }, { ago: 3 }, { ago: 3600 }]) {
				queue = [];
				calls = [];
				const hold: UnknownHold = {};
				expectCalls(lookAnswer({ screen: garbage, ...state }));
				expect(
					await sendViaTmux(
						io(),
						input("hello", { nowMs: NOW_MS, unknownHold: hold }),
					),
				).toMatchObject({
					ok: false,
					reason: "screen-unreadable",
					pasted: false,
				});
				expect(names()).toEqual(["LOOK"]);
				expect(hold.seen).toMatchObject({ at: NOW_MS, status: "idle" });
			}
		});

		it("a later look 2000 ms on that shows the same status and timestamp pastes, and Enter needs the text on screen", async () => {
			const hold: UnknownHold = {};
			expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
			await sendViaTmux(
				io(),
				input("hello", { nowMs: NOW_MS, unknownHold: hold }),
			);
			queue = [];
			calls = [];
			expectCalls(
				lookAnswer({ screen: garbage, ago: 30 }),
				[PASTE_SCRIPT],
				lookAnswer({ screen: screens.shows("hello") }),
				[ENTER_SCRIPT],
			);
			expect(
				await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS + 2000, unknownHold: hold }),
				),
			).toEqual({ ok: true, willQueue: false });
			expect(names()).toEqual(["LOOK", "PASTE", "LOOK", "ENTER"]);
			expect(hold.seen).toBeUndefined();
		});

		it("the same values on a look less than 2000 ms later stay held, and the wait still counts from the first sight", async () => {
			const hold: UnknownHold = {};
			for (const at of [0, 1999]) {
				queue = [];
				calls = [];
				expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
				const r = await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS + at, unknownHold: hold }),
				);
				expect(r).toMatchObject({ ok: false, reason: "screen-unreadable" });
				expect(names()).not.toContain("PASTE");
			}
			expect(hold.seen?.at).toBe(NOW_MS);
		});

		it("a changed timestamp or a changed status makes it a new first sight", async () => {
			const first = { screen: garbage, ago: 30 };
			for (const second of [
				{ screen: garbage, ago: 29 },
				{ screen: garbage, ago: 30, statusMs: true },
				{ screen: garbage, ago: 30, status: "busy" as const },
			]) {
				queue = [];
				calls = [];
				const hold: UnknownHold = {};
				expectCalls(lookAnswer(first));
				await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS, unknownHold: hold }),
				);
				queue = [];
				calls = [];
				expectCalls(lookAnswer(second));
				const r = await sendViaTmux(
					io(),
					input("hello", {
						nowMs: NOW_MS + 5000,
						unknownHold: hold,
						whileBusy: "type",
					}),
				);
				expect(r).toMatchObject({ ok: false, reason: "screen-unreadable" });
				expect(names()).toEqual(["LOOK"]);
				expect(hold.seen?.at).toBe(NOW_MS + 5000);
			}
		});

		it("a screen that changed between the two looks is a new first sight, even with the same registry values", async () => {
			const hold: UnknownHold = {};
			expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
			await sendViaTmux(
				io(),
				input("hello", { nowMs: NOW_MS, unknownHold: hold }),
			);
			queue = [];
			calls = [];
			expectCalls(
				lookAnswer({ screen: "$ a panel, say\n  Settings", ago: 30 }),
			);
			const r = await sendViaTmux(
				io(),
				input("hello", { nowMs: NOW_MS + 3000, unknownHold: hold }),
			);
			expect(r).toMatchObject({ ok: false, reason: "screen-unreadable" });
			expect(names()).toEqual(["LOOK"]);
			expect(hold.seen).toMatchObject({
				at: NOW_MS + 3000,
				screen: "$ a panel, say\n  Settings",
			});
			// 2 s on with the same screen: pasted
			queue = [];
			calls = [];
			expectCalls(
				lookAnswer({ screen: "$ a panel, say\n  Settings", ago: 30 }),
				[PASTE_SCRIPT],
				lookAnswer({ screen: screens.shows("hello") }),
				[ENTER_SCRIPT],
			);
			expect(
				await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS + 5000, unknownHold: hold }),
				),
			).toMatchObject({ ok: true });
		});

		it("a first sight older than 10 s is dropped: the next look is a new first sight", async () => {
			const hold: UnknownHold = {};
			expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
			await sendViaTmux(
				io(),
				input("hello", { nowMs: NOW_MS, unknownHold: hold }),
			);
			queue = [];
			calls = [];
			expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
			const stale = await sendViaTmux(
				io(),
				input("hello", { nowMs: NOW_MS + 10_001, unknownHold: hold }),
			);
			expect(stale).toMatchObject({ ok: false, reason: "screen-unreadable" });
			expect(names()).toEqual(["LOOK"]);
			expect(hold.seen?.at).toBe(NOW_MS + 10_001);
			// the same look 10 s after the first sight is still the same sight
			queue = [];
			calls = [];
			expectCalls(
				lookAnswer({ screen: garbage, ago: 30 }),
				[PASTE_SCRIPT],
				lookAnswer({ screen: screens.shows("hello") }),
				[ENTER_SCRIPT],
			);
			expect(
				await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS + 12_001, unknownHold: hold }),
				),
			).toMatchObject({ ok: true });
		});

		it("if the registry says 'dialog open' by the later look, the panel is respected", async () => {
			const hold: UnknownHold = {};
			expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
			await sendViaTmux(
				io(),
				input("hello", { nowMs: NOW_MS, unknownHold: hold }),
			);
			queue = [];
			calls = [];
			expectCalls(
				lookAnswer({
					screen: garbage,
					status: "waiting",
					waitingFor: "dialog open",
				}),
			);
			expect(
				await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS + 3000, unknownHold: hold }),
				),
			).toMatchObject({ ok: false, reason: "panel-open", pasted: false });
		});

		it("a readable screen in between forgets the first sight", async () => {
			const hold: UnknownHold = {};
			expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
			await sendViaTmux(
				io(),
				input("hello", { nowMs: NOW_MS, unknownHold: hold }),
			);
			expect(hold.seen).toBeDefined();
			queue = [];
			calls = [];
			expectCalls(lookAnswer({ screen: screens.shows("a draft") }));
			await sendViaTmux(
				io(),
				input("hello", { nowMs: NOW_MS + 1000, unknownHold: hold }),
			);
			expect(hold.seen).toBeUndefined();
			queue = [];
			calls = [];
			expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
			expect(
				await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS + 4000, unknownHold: hold }),
				),
			).toMatchObject({ reason: "screen-unreadable" });
			expect(names()).toEqual(["LOOK"]);
		});

		it("without a place to remember the first sight an unreadable screen is never pasted into", async () => {
			for (const nowMs of [NOW_MS, NOW_MS + 60_000]) {
				queue = [];
				calls = [];
				expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
				expect(
					await sendViaTmux(io(), input("hello", { nowMs })),
				).toMatchObject({ ok: false, reason: "screen-unreadable" });
				expect(names()).toEqual(["LOOK"]);
			}
		});

		it("a screen that reads as a prompt is not held, however fresh the status", async () => {
			expectCalls(
				lookAnswer({ ago: 0 }),
				[PASTE_SCRIPT],
				lookAnswer({ screen: screens.shows("hello") }),
				[ENTER_SCRIPT],
			);
			expect(
				await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS, unknownHold: {} }),
				),
			).toMatchObject({ ok: true });
		});

		it("Load (strict) never pastes into an unreadable screen, however long it waited", async () => {
			const hold: UnknownHold = {
				seen: {
					at: NOW_MS - 10_000,
					status: "idle",
					stamp: NOW - 30,
					screen: garbage,
				},
			};
			expectCalls(lookAnswer({ screen: garbage, ago: 30 }));
			expect(
				await sendViaTmux(
					io(),
					input("hello", { nowMs: NOW_MS, unknownHold: hold, strict: true }),
				),
			).toMatchObject({ reason: "screen-unreadable" });
			expect(names()).toEqual(["LOOK"]);
		});
	});

	it("the machine drops between paste and Enter, or before the paste", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("hello") }),
			[ENTER_SCRIPT, new NeoError("UNAVAILABLE", "ssh dropped")],
		);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "unreachable",
			pasted: true,
		});
		queue = [];
		calls = [];
		expectCalls([LOOK_SCRIPT, new NeoError("UNAVAILABLE", "ssh down")]);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "unreachable",
			pasted: false,
		});
		queue = [];
		calls = [];
		expectCalls(lookAnswer(), [PASTE_SCRIPT, new NeoError("UNAVAILABLE", "x")]);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			reason: "unreachable",
			pasted: true,
		});
	});

	it("a failed paste says the text may be there", async () => {
		expectCalls(lookAnswer(), [PASTE_SCRIPT, { code: 4 }]);
		expect(await sendViaTmux(io(), input("hello"))).toMatchObject({
			ok: false,
			reason: "not-live",
			pasted: true,
		});
	});

	it("type-first sends the slash by key and pastes the rest", async () => {
		expectCalls(
			lookAnswer(),
			[KEY_SCRIPT],
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("/model sonnet") }),
			[ENTER_SCRIPT],
		);
		expect(
			await sendViaTmux(io(), input("/model sonnet", { slash: "type-first" })),
		).toEqual({ ok: true, willQueue: false });
		expect(names()).toEqual(["LOOK", "KEY", "PASTE", "LOOK", "ENTER"]);
		expect(calls[1]?.args).toEqual([ID, String(PID), ...REF, "slash"]);
		expect(calls[2]?.stdin).toBe("model sonnet");
	});

	it("pastes a slash command whole by default", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("/model sonnet") }),
			[ENTER_SCRIPT],
		);
		await sendViaTmux(io(), input("/model sonnet"));
		expect(calls[1]?.stdin).toBe("/model sonnet");
		expect(calls[1]?.args?.[5]).toBe("cr");
	});

	it("lines can be kept as LF", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("a") }),
			[ENTER_SCRIPT],
		);
		await sendViaTmux(io(), input("a\nb", { lines: "lf" }));
		expect(calls[1]?.args?.[5]).toBe("lf");
	});

	it("removes ESC before the text reaches stdin", async () => {
		expectCalls(
			lookAnswer(),
			[PASTE_SCRIPT],
			lookAnswer({ screen: screens.shows("a[201~b") }),
			[ENTER_SCRIPT],
		);
		await sendViaTmux(io(), input("a\u001b[201~b"));
		expect(calls[1]?.stdin).toBe("a[201~b");
		expect(calls[1]?.stdin).not.toContain("\u001b");
	});

	it("refuses empty and too long text before any script runs", async () => {
		expect(await sendViaTmux(io(), input("  \n "))).toMatchObject({
			reason: "empty",
			pasted: false,
		});
		expect(await sendViaTmux(io(), input("x".repeat(70_000)))).toMatchObject({
			reason: "too-long",
			pasted: false,
		});
		expect(calls).toEqual([]);
	});

	it("strict refuses a screen it cannot read, and a spinner without a prompt box is busy", async () => {
		for (const screen of [screens.garbage, ""]) {
			queue = [];
			calls = [];
			expectCalls(lookAnswer({ screen }));
			expect(
				await sendViaTmux(io(), input("hello", { strict: true })),
			).toMatchObject({
				ok: false,
				reason: "screen-unreadable",
				pasted: false,
			});
			expect(names()).toEqual(["LOOK"]);
		}
		queue = [];
		calls = [];
		expectCalls(lookAnswer({ screen: "✻ Thinking… (esc to interrupt)\nwork" }));
		expect(
			await sendViaTmux(io(), input("hello", { strict: true })),
		).toMatchObject({ reason: "busy", pasted: false });
		// not strict: an unreadable screen with an idle registry is pasted into, but only after the first sight was held
		queue = [];
		calls = [];
		const hold: UnknownHold = {
			seen: {
				at: NOW * 1000 - 5000,
				status: "idle",
				stamp: NOW - 5,
				screen: screens.garbage,
			},
		};
		expectCalls(lookAnswer({ screen: screens.garbage }), [PASTE_SCRIPT]);
		await sendViaTmux(
			io(),
			input("hello", { strict: false, nowMs: NOW * 1000, unknownHold: hold }),
		).catch(() => {});
		expect(names().slice(0, 2)).toEqual(["LOOK", "PASTE"]);
	});
});

describe("randomBufferName", () => {
	it("is shaped like the scripts accept, whatever the bytes", () => {
		for (const bytes of [
			Buffer.alloc(12, 0),
			Buffer.alloc(12, 255),
			Buffer.from("0123456789ab"),
		]) {
			expect(randomBufferName(() => bytes)).toMatch(BUFFER_NAME);
		}
		expect(randomBufferName()).toMatch(BUFFER_NAME);
		expect(randomBufferName()).not.toBe(randomBufferName());
	});

	it("gives every character the same chance: each byte value maps onto the alphabet evenly", () => {
		// 64 names take 768 bytes: three full runs of 0..255, so an unbiased mapping counts every character equally.
		let next = 0;
		const counted = new Map<string, number>();
		for (let n = 0; n < 64; n++) {
			const name = randomBufferName((size) =>
				Buffer.from(Array.from({ length: size }, () => next++ % 256)),
			);
			expect(name).toMatch(BUFFER_NAME);
			for (const ch of name.slice("neo-cv-".length))
				counted.set(ch, (counted.get(ch) ?? 0) + 1);
		}
		expect(next).toBe(768);
		expect(counted.size).toBe(32);
		expect(new Set(counted.values())).toEqual(new Set([24]));
	});
});

const keyInput = {
	terminalId: ID,
	session: { pid: PID, sessionId: A, ...PANE },
	nowSeconds: NOW,
};
const capture = (sum: string, screen = "Status\nVersion"): [string, Answer] => [
	CAPTURE_SCRIPT,
	{ stdout: `sum ${sum}\nscreen\n${screen}` },
];

describe("stopViaTmux", () => {
	it("sends Escape only while busy, never into a dialog", async () => {
		expectCalls(lookAnswer({ status: "busy" }), [KEY_SCRIPT]);
		expect(await stopViaTmux(io(), keyInput)).toEqual({ ok: true });
		expect(calls[1]?.args).toEqual([ID, String(PID), ...REF, "stop"]);
		const refused: [string, LookState, string][] = [
			["idle", { status: "idle" }, "not-busy"],
			["waiting registry", { status: "waiting" }, "waiting-for-answer"],
			[
				"dialog screen",
				{ status: "busy", screen: screens.dialog },
				"waiting-for-answer",
			],
			["copy mode", { status: "busy", mode: 1 }, "copy-mode"],
			["another session", { status: "busy", sessionId: B }, "not-live"],
			["dead", { status: "busy", alive: false }, "not-live"],
		];
		for (const [name, state, reason] of refused) {
			queue = [];
			calls = [];
			expectCalls(lookAnswer(state));
			expect(await stopViaTmux(io(), keyInput), name).toMatchObject({
				ok: false,
				reason,
			});
			expect(names(), name).toEqual(["LOOK"]);
		}
		// the program's own re-check says the turn is over
		queue = [];
		calls = [];
		expectCalls(lookAnswer({ status: "busy" }), [KEY_SCRIPT, { code: 5 }]);
		expect(await stopViaTmux(io(), keyInput)).toMatchObject({
			ok: false,
			reason: "not-busy",
		});
		queue = [];
		calls = [];
		expectCalls([LOOK_SCRIPT, new NeoError("UNAVAILABLE", "down")]);
		expect(await stopViaTmux(io(), keyInput)).toMatchObject({
			ok: false,
			reason: "unreachable",
		});
	});

	it("takes a busy hook state for busy and a waiting one for waiting", async () => {
		const hook = (status: HookLiveState["status"]): HookLiveState => ({
			session: A,
			status,
			pausedForBackground: false,
			agents: [],
			lastEvent: "UserPromptSubmit",
			updatedAt: NOW,
		});
		expectCalls(lookAnswer({ status: "idle" }), [KEY_SCRIPT]);
		expect(
			await stopViaTmux(io(), { ...keyInput, hook: hook("busy") }),
		).toEqual({ ok: true });
		queue = [];
		calls = [];
		expectCalls(lookAnswer({ status: "busy" }));
		expect(
			await stopViaTmux(io(), { ...keyInput, hook: hook("waiting") }),
		).toMatchObject({
			reason: "waiting-for-answer",
		});
	});
});

describe("peekPane", () => {
	it("says panel when the registry says Claude Code's own panel is open", async () => {
		expectCalls(
			lookAnswer({ status: "waiting", waitingFor: "dialog open" }),
			capture("2 10"),
			capture("2 10"),
		);
		expect(await peekPane(io(), ID, SESSION)).toMatchObject({ panel: true });
		queue = [];
		expectCalls(
			lookAnswer({ status: "waiting", waitingFor: "permission prompt" }),
			capture("2 10"),
			capture("2 10"),
		);
		expect(await peekPane(io(), ID, SESSION)).toMatchObject({ panel: false });
	});

	it("waits for a still screen and cleans it", async () => {
		expectCalls(
			lookAnswer(),
			capture("1 10"),
			capture("2 10"),
			capture("2 10"),
		);
		const peek = await peekPane(io(), ID, SESSION);
		expect(peek).toEqual({
			text: "Status\nVersion",
			sum: "2 10",
			stable: true,
			panel: false,
		});
		expect(names()).toEqual(["LOOK", "CAPTURE", "CAPTURE", "CAPTURE"]);
		expect(calls[1]?.args).toEqual([ID, String(PID), ...REF]);
		expect(waits).toEqual([PEEK.everyMs, PEEK.everyMs]);
	});

	it("removes escape sequences and controls, keeps the newest 200 lines and cuts long lines", async () => {
		const many = Array.from({ length: 300 }, (_, i) => `row ${i}`).join("\n");
		expectCalls(lookAnswer(), capture("1 1", many), capture("1 1", many));
		const peek = await peekPane(io(), ID, SESSION);
		const lines = peek.text.split("\n");
		expect(lines).toHaveLength(200);
		expect(lines[0]).toBe("row 100");
		expect(lines.at(-1)).toBe("row 299");
		queue = [];
		const dirty = `\u001b[31mred\u001b[0m\u0007\u0000 ok\ttab\r\n${"x".repeat(900)}\n\n\n`;
		expectCalls(lookAnswer(), capture("1 1", dirty), capture("1 1", dirty));
		const second = await peekPane(io(), ID, SESSION);
		expect(
			[...second.text].some(
				(c) => c.charCodeAt(0) < 32 && c !== "\n" && c !== "\t",
			),
		).toBe(false);
		const [first, long] = second.text.split("\n");
		expect(first).toBe("red ok\ttab");
		expect(long).toHaveLength(500);
		expect(second.text.endsWith("x")).toBe(true);
	});

	it("says not stable after ten changing captures, with the last one kept", async () => {
		queue = [{ script: LOOK_SCRIPT, answer: { stdout: look() } }];
		for (let i = 1; i <= PEEK.tries; i++)
			queue.push({
				script: CAPTURE_SCRIPT,
				answer: { stdout: `sum ${i} 10\nscreen\nclock ${i}` },
			});
		const peek = await peekPane(io(), ID, SESSION);
		expect(peek).toEqual({
			text: "clock 10",
			sum: "10 10",
			stable: false,
			panel: false,
		});
		expect(calls).toHaveLength(PEEK.tries + 1);
		expect(waits).toHaveLength(PEEK.tries - 1);
	});

	it("is NOT_FOUND for an unknown session and unavailable for an unreadable answer", async () => {
		expectCalls(lookAnswer(), [CAPTURE_SCRIPT, { code: 3 }]);
		await expect(peekPane(io(), ID, SESSION)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expectCalls(lookAnswer(), [CAPTURE_SCRIPT, { stdout: "garbage" }]);
		await expect(peekPane(io(), ID, SESSION)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		// stopped or in the background: it says so
		expectCalls(lookAnswer(), [CAPTURE_SCRIPT, { code: 8 }]);
		await expect(peekPane(io(), ID, SESSION)).rejects.toMatchObject({
			code: "NOT_FOUND",
			message:
				"Claude Code is stopped or in the background. Open the terminal and type `fg`.",
		});
	});
});

describe("closeOverlay", () => {
	const overlay = (s: LookState = {}): [string, Answer] =>
		lookAnswer({
			screen: "Status\n  Esc to close",
			status: "waiting",
			waitingFor: "dialog open",
			...s,
		});

	it("sends Escape only while the screen still has the peeked sum", async () => {
		expectCalls(overlay(), [KEY_SCRIPT]);
		expect(await closeOverlay(io(), { ...keyInput, sum: "2 10" })).toEqual({
			ok: true,
		});
		expect(calls[1]?.args).toEqual([ID, String(PID), ...REF, "close", "2 10"]);
		queue = [];
		calls = [];
		expectCalls(overlay(), [KEY_SCRIPT, { code: 6 }]);
		expect(
			await closeOverlay(io(), { ...keyInput, sum: "2 10" }),
		).toMatchObject({
			ok: false,
			reason: "screen-changed",
		});
	});

	it.each([
		["vm-1", "The machine did not answer."],
		["srv-0123abcd", "The server did not answer."],
	])("names what did not answer on %s", async (target, hint) => {
		expectCalls([LOOK_SCRIPT, new NeoError("UNAVAILABLE", "ssh down")]);
		expect(
			await closeOverlay(io(target), { ...keyInput, sum: "2 10" }),
		).toEqual({ ok: false, reason: "unreachable", hint });
	});

	it("does not close a screen that reads as a dialog even when the registry says dialog open", async () => {
		expectCalls(overlay({ screen: screens.dialog }));
		expect(
			await closeOverlay(io(), { ...keyInput, sum: "2 10" }),
		).toMatchObject({ ok: false, reason: "waiting-for-answer" });
		expect(names()).toEqual(["LOOK"]);
		queue = [];
		calls = [];
		expectCalls(
			overlay({ screen: screens.dialog }),
			capture("2 10"),
			capture("2 10"),
		);
		expect(await peekPane(io(), ID, SESSION)).toMatchObject({ panel: false });
	});

	it("refuses a sum that is not a checksum before any script runs", async () => {
		for (const sum of ["1;2", "", "12", "1 2 3", "a b", "12345678901 1"])
			await expect(
				closeOverlay(io(), { ...keyInput, sum }),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toEqual([]);
	});

	it("never presses Escape into a dialog or a waiting session", async () => {
		for (const [state, reason] of [
			[{ status: "waiting" }, "waiting-for-answer"],
			[
				{ status: "waiting", waitingFor: "permission prompt" },
				"waiting-for-answer",
			],
			[{ screen: screens.dialog }, "waiting-for-answer"],
			[{ status: "idle" }, "no-panel"],
			[{ sessionId: B }, "not-live"],
			[
				{ mode: 1, status: "waiting", waitingFor: "dialog open" },
				"screen-changed",
			],
		] as [LookState, string][]) {
			queue = [];
			calls = [];
			expectCalls(lookAnswer(state));
			expect(
				await closeOverlay(io(), { ...keyInput, sum: "2 10" }),
			).toMatchObject({ ok: false, reason });
			expect(names()).toEqual(["LOOK"]);
		}
		queue = [];
		calls = [];
		expectCalls(overlay(), [KEY_SCRIPT, { code: 5 }]);
		expect(
			await closeOverlay(io(), { ...keyInput, sum: "2 10" }),
		).toMatchObject({ reason: "waiting-for-answer" });
	});
});
