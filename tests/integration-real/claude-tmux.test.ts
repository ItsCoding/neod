import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SendView } from "../../apps/server/src/claude-view/bridge/inbox.js";
import type { SendInput } from "../../apps/server/src/claude-view/bridge/sender.js";
import { createClaudeBridge } from "../../apps/server/src/claude-view/bridge/services.js";
import { writeOwnerCommands } from "../../apps/server/src/claude-view/bridge/tokens.js";
import {
	deliveryText,
	PASTE_SETTLE_MS,
} from "../../apps/server/src/claude-view/pane.js";
import { ClaudeViewService } from "../../apps/server/src/claude-view/service.js";
import {
	CAPTURE_SCRIPT,
	ENTER_SCRIPT,
	EXIT,
	KEY_SCRIPT,
	LOOK_SCRIPT,
	PASTE_SCRIPT,
	paneArgs,
} from "../../apps/server/src/claude-view/tmux-scripts.js";
import {
	randomBufferName,
	sendViaTmux,
	stopViaTmux,
	type TmuxIo,
} from "../../apps/server/src/claude-view/tmux-send.js";
import { TmuxSender } from "../../apps/server/src/claude-view/tmux-sender.js";
import { runMigrations } from "../../apps/server/src/db/migrate.js";
import { openDb } from "../../apps/server/src/db/open.js";
import { assertThrowawayTmux } from "./claude-plugin-common.js";
import {
	asLogin,
	claudeHome,
	containerDriver,
	containerRun,
	type Fake,
	type FakeEvent,
	keys,
	LOGIN,
	newId,
	paneRefOf,
	prepareContainer,
	screenOf,
	sleep,
	startFake,
	stopFake,
	tmuxAs,
	transcriptOf,
	untilScreen,
	WORK,
} from "./claude-tmux-host.js";
import { run, skipRealHost } from "./helpers.js";

// The guard of the tmux route against a REAL tmux in the dev target: a fake Claude Code TUI (harness/fake-tui.mjs) draws Claude-like
// screens, and neo's own scripts (tmux-scripts.ts) look, paste and press Enter as the login user. Nothing here answers a dialog:
// the fake logs every answer it receives, and no test may find one. The real Claude Code is in claude-tmux.real-claude.test.ts.

let fakes: string[] = [];
let started = 0;

const io = (over: Partial<TmuxIo> = {}): TmuxIo => ({
	run: containerRun(),
	target: undefined,
	sleep,
	bufferName: () => randomBufferName(),
	...over,
});

async function fake(
	env: Record<string, string> = {},
	viaShell = false,
): Promise<Fake> {
	const id = newId();
	started += 1;
	fakes.push(id);
	const f = await startFake(id, { FAKE_TUI_BUSY_MS: "1500", ...env }, viaShell);
	await untilScreen(id, "status=idle");
	return f;
}

const send = (
	f: Fake,
	text: string,
	over: Partial<TmuxIo> = {},
	strict = false,
	// the pane the probe saw; taken now unless the test has made another pane the active one since
	pane: { paneId: string; serverPid: number } = paneRefOf(f.id),
) =>
	sendViaTmux(io(over), {
		terminalId: f.id,
		session: { pid: f.pid, sessionId: f.sessionId, ...pane },
		nowSeconds: Math.floor(Date.now() / 1000),
		text,
		...(strict ? { strict: true } : {}),
	});

const until = async (
	what: string,
	test: () => boolean,
	// what the failure says besides the name of the wait
	explain?: () => Promise<string>,
) => {
	const ms = 10_000;
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end) {
			const why = (await explain?.().catch(String)) ?? "";
			throw new Error(`${what}: not within ${ms} ms\n${why}`);
		}
		await sleep(100);
	}
};
const pastes = (f: Fake) => f.log().filter((e) => e.ev === "paste");
const answers = (f: Fake) => f.log().filter((e) => e.ev === "dialog-answer");

describe.skipIf(skipRealHost)("the guard in a real tmux", () => {
	beforeAll(async () => {
		prepareContainer();
		await assertThrowawayTmux();
	}, 10 * 60_000);

	afterEach(() => {
		for (const id of fakes) stopFake(id);
		fakes = [];
	});

	it("the harness sees an answer when somebody gives one (the cases below rely on it)", async () => {
		const f = await fake();
		keys(f.id, "-l", "!dialog");
		keys(f.id, "Enter");
		await untilScreen(f.id, "Do you want to proceed?");
		// a paste into the open dialog is logged and ignored
		expect(tmuxAs("set-buffer", "-b", "neo-cv-check", "x").status).toBe(0);
		tmuxAs(
			"paste-buffer",
			"-p",
			"-d",
			"-b",
			"neo-cv-check",
			"-t",
			`=neo-${f.id}:`,
		);
		await sleep(200);
		expect(f.log().some((e) => e.ev === "paste-into-dialog")).toBe(true);
		keys(f.id, "1");
		await sleep(300);
		expect(answers(f)).toHaveLength(1);
		expect(screenOf(f.id)).toContain("status=idle");
	});

	it("refuses while a dialog is open and never answers it", async () => {
		const f = await fake();
		keys(f.id, "-l", "!dialog");
		keys(f.id, "Enter");
		await untilScreen(f.id, "Do you want to proceed?");
		const result = await send(f, "hello");
		expect(result).toMatchObject({
			ok: false,
			reason: "waiting-for-answer",
			pasted: false,
		});
		await sleep(300);
		expect(answers(f)).toEqual([]);
		expect(pastes(f)).toEqual([]);
		expect(screenOf(f.id)).toContain("Do you want to proceed?");
	});

	it("a dialog that opened during the paste stops the Enter", async () => {
		const f = await fake({ FAKE_TUI_DIALOG_ON_PASTE: "1" });
		const result = await send(f, "hello");
		expect(result).toMatchObject({
			ok: false,
			reason: "dialog-opened",
			pasted: true,
		});
		await sleep(300);
		expect(answers(f)).toEqual([]);
		expect(f.log().some((e) => e.ev === "submit")).toBe(false);
	});

	it("a dialog that opens right before the Enter is not answered", async () => {
		const f = await fake();
		const real = containerRun();
		const result = await send(f, "hello", {
			run: async (options) => {
				if (options.script === ENTER_SCRIPT) {
					f.ctl("open-dialog");
					await sleep(300);
				}
				return real(options);
			},
		});
		expect(result).toMatchObject({
			ok: false,
			reason: "dialog-opened",
			pasted: true,
		});
		await sleep(300);
		expect(answers(f)).toEqual([]);
		expect(f.log().some((e) => e.ev === "submit")).toBe(false);
		expect(PASTE_SETTLE_MS).toBe(150);
	});

	it("a draft at the prompt is refused and left alone", async () => {
		const f = await fake();
		keys(f.id, "-l", "half typed");
		await untilScreen(f.id, "half typed");
		const result = await send(f, "hello");
		expect(result).toMatchObject({
			ok: false,
			reason: "composer-not-empty",
			pasted: false,
		});
		expect(screenOf(f.id)).toContain("half typed");
		expect(pastes(f)).toEqual([]);
	});

	it("a draft typed while Claude works holds the message and is left alone", async () => {
		const f = await fake({ FAKE_TUI_SLOW_MS: "8000" });
		keys(f.id, "-l", "slow");
		keys(f.id, "Enter");
		await untilScreen(f.id, "status=busy");
		keys(f.id, "-l", "half typed");
		await untilScreen(f.id, "half typed");
		const result = await send(f, "hello");
		expect(result).toMatchObject({
			ok: false,
			reason: "composer-not-empty",
			pasted: false,
		});
		expect(screenOf(f.id)).toContain("half typed");
		expect(pastes(f)).toEqual([]);
	});

	it("the placeholder is not a draft", async () => {
		const f = await fake();
		expect(screenOf(f.id)).toContain("Try");
		const result = await send(f, "hello");
		expect(result).toEqual({ ok: true, willQueue: false });
		await untilScreen(f.id, "you: hello");
		expect(f.log().filter((e) => e.ev === "submit")).toHaveLength(1);
	});

	it("vim NORMAL mode is refused, INSERT is not (2.1.353: the footer says -- INSERT -- and says nothing in normal mode)", async () => {
		// Claude Code's vim mode comes from ~/.claude.json; neo's LOOK reads the same key
		asLogin(`printf '{"editorMode":"vim"}' > "$HOME/.claude.json"`);
		try {
			const f = await fake({ FAKE_TUI_VIM: "1" });
			await untilScreen(f.id, "-- INSERT --");
			keys(f.id, "Escape");
			const end = Date.now() + 5_000;
			while (screenOf(f.id).includes("-- INSERT --") && Date.now() < end)
				await sleep(100);
			expect(screenOf(f.id)).not.toContain("-- INSERT --");
			const refused = await send(f, "hello");
			expect(refused).toMatchObject({
				ok: false,
				reason: "vim-normal",
				pasted: false,
			});
			expect(pastes(f)).toEqual([]);
			keys(f.id, "i");
			await untilScreen(f.id, "-- INSERT --");
			expect(await send(f, "hello")).toEqual({ ok: true, willQueue: false });
		} finally {
			asLogin(`rm -f "$HOME/.claude.json"`);
		}
	});

	it("tmux copy mode is refused", async () => {
		const f = await fake();
		expect(tmuxAs("copy-mode", "-t", `=neo-${f.id}:`).status).toBe(0);
		const refused = await send(f, "hello");
		expect(refused).toMatchObject({
			ok: false,
			reason: "copy-mode",
			pasted: false,
		});
		expect(pastes(f)).toEqual([]);
		expect(
			tmuxAs("send-keys", "-t", `=neo-${f.id}:`, "-X", "cancel").status,
		).toBe(0);
		expect(await send(f, "hello")).toEqual({ ok: true, willQueue: false });
	});

	it("an open slash menu is refused", async () => {
		const f = await fake();
		keys(f.id, "-l", "/co");
		await untilScreen(f.id, "/compact");
		const refused = await send(f, "hello");
		expect(refused).toMatchObject({
			ok: false,
			reason: "menu-open",
			pasted: false,
		});
		expect(pastes(f)).toEqual([]);
	});

	it("a pasted bare /cost opens the menu with /usage (cost) highlighted: the guard accepts it, and the panel opens", async () => {
		const f = await fake();
		const result = await send(f, "/cost");
		expect(result).toEqual({ ok: true, willQueue: false });
		await untilScreen(f.id, "esc to close");
		expect(f.log().find((e) => e.ev === "command")).toMatchObject({
			name: "usage",
		});
		expect(f.registry()?.waitingFor).toBe("dialog open");
	});

	it("a one-row menu whose row is another command: the text stays and Enter is not pressed", async () => {
		const f = await fake();
		// /forecast matches one row, /forecast-weekly, and Enter would run that one
		const result = await send(f, "/forecast");
		expect(result).toMatchObject({
			ok: false,
			reason: "not-in-prompt",
			pasted: true,
		});
		await sleep(400);
		expect(f.log().some((e) => e.ev === "command" || e.ev === "submit")).toBe(
			false,
		);
		expect(screenOf(f.id)).toContain("/forecast-weekly");
		// and the one row that IS the pasted command is accepted
		for (let i = 0; i < "/forecast".length; i++) keys(f.id, "BSpace");
		await sleep(300);
		expect(await send(f, "/reload-plugins")).toEqual({
			ok: true,
			willQueue: false,
		});
		await until("the command ran", () =>
			f.log().some((e) => e.ev === "command" && e.name === "reload-plugins"),
		);
	});

	it("every menu-shaped line next to the box under a / draft is a menu: no Enter without a highlighted row that reads and is the command", async () => {
		for (const shape of ["plain", "nodesc", "cut", "pointer", "below"]) {
			const f = await fake({ FAKE_TUI_MENU: shape });
			const result = await send(f, "/forecast");
			expect(result, shape).toMatchObject({
				ok: false,
				reason: "not-in-prompt",
				pasted: true,
			});
			await sleep(400);
			expect(
				f.log().some((e) => e.ev === "command" || e.ev === "submit"),
				shape,
			).toBe(false);
			expect(screenOf(f.id), shape).toContain("/forecast");
		}
	});

	it("status lines under the box that start with a path are no menu: Load's strict /reload-plugins and a chat message are sent", async () => {
		for (const lines of ["1", "2"]) {
			const f = await fake({ FAKE_TUI_STATUSLINE: lines });
			await untilScreen(f.id, "/home/user/proj");
			// Load's path: strict, the fixed text
			expect(await send(f, "/reload-plugins", {}, true), lines).toEqual({
				ok: true,
				willQueue: false,
			});
			await until("the command ran", () =>
				f.log().some((e) => e.ev === "command" && e.name === "reload-plugins"),
			);
			await until("idle", () => f.registry()?.status === "idle");
			expect(await send(f, "hello"), lines).toEqual({
				ok: true,
				willQueue: false,
			});
			await until("the message was submitted", () =>
				f.log().some((e) => e.ev === "submit" && e.text === "hello"),
			);
		}
	});

	it("nothing is pasted into a panel that is open", async () => {
		const f = await fake();
		expect(await send(f, "/usage")).toEqual({ ok: true, willQueue: false });
		await untilScreen(f.id, "esc to close");
		const refused = await send(f, "hello");
		expect(refused).toMatchObject({
			ok: false,
			reason: "panel-open",
			pasted: false,
		});
		expect(pastes(f).map((e) => e.text)).toEqual(["/usage"]);
	});

	it("a working turn shows esc to interrupt under the box, and the message is held, not pasted", async () => {
		const f = await fake({ FAKE_TUI_SLOW_MS: "8000" });
		keys(f.id, "-l", "slow");
		keys(f.id, "Enter");
		await untilScreen(f.id, "esc to interrupt");
		const held = await send(f, "hello");
		expect(held).toMatchObject({ ok: false, reason: "busy", pasted: false });
		expect(pastes(f)).toEqual([]);
	});

	it("a session whose Claude process ended is not live", async () => {
		const f = await fake();
		tmuxAs("set-option", "-t", `=neo-${f.id}:`, "remain-on-exit", "on");
		const { asLogin } = await import("./claude-tmux-host.js");
		asLogin(`kill ${f.pid}`);
		await sleep(500);
		const result = await send(f, "hello");
		expect(result).toMatchObject({
			ok: false,
			reason: "not-live",
			pasted: false,
		});
		expect(pastes(f)).toEqual([]);
		expect(started).toBeGreaterThan(0);
	});

	// ---- the keys go to the pane of the followed Claude, whatever pane is active -------------------------------------

	const shown = (pane: string) => tmuxAs("capture-pane", "-p", "-t", pane).out;
	const activePane = (id: string) =>
		tmuxAs(
			"display-message",
			"-p",
			"-t",
			`=neo-${id}:`,
			"#{pane_id}",
		).out.trim();
	const mates: string[] = [];

	/** A second fake TUI in a split pane of the same session (what an agent team does): the new pane becomes the active one. */
	async function startMate(f: Fake) {
		const dir = `${WORK}/proj-${f.id}-mate`;
		const log = `${WORK}/fake-${f.id}-mate.log`;
		mates.push(dir, log);
		expect(
			asLogin(`mkdir -p '${dir}' && : >'${log}' && : >'${log}.ctl'`).status,
		).toBe(0);
		const made = tmuxAs(
			"split-window",
			"-t",
			`=neo-${f.id}:`,
			"-c",
			dir,
			"-P",
			"-F",
			"#{pane_id}",
			`env FAKE_TUI_LOG='${log}' FAKE_TUI_CTL='${log}.ctl' ${WORK}/node ${WORK}/fake-tui.mjs`,
		);
		expect(made.status, made.err).toBe(0);
		const pane = made.out.trim();
		const end = Date.now() + 10_000;
		while (!shown(pane).includes("status=idle")) {
			if (Date.now() > end)
				throw new Error(`the teammate never started:\n${shown(pane)}`);
			await sleep(100);
		}
		return {
			pane,
			dir,
			events: () =>
				asLogin(`cat '${log}'`)
					.out.split("\n")
					.filter((l) => l.trim() !== "")
					.map((l) => JSON.parse(l) as FakeEvent),
		};
	}

	/** A plain program in a split pane (a shell): it echoes what it is typed. */
	function startShell(f: Fake): string {
		const made = tmuxAs(
			"split-window",
			"-t",
			`=neo-${f.id}:`,
			"-P",
			"-F",
			"#{pane_id}",
			"cat",
		);
		expect(made.status, made.err).toBe(0);
		return made.out.trim();
	}

	afterEach(() => {
		for (const path of mates.splice(0))
			asLogin(
				`grep -l -F '"cwd":"${path}"' "$HOME"/.claude/sessions/*.json 2>/dev/null | xargs -r rm -f; rm -rf '${path}' '${path}.ctl'`,
			);
		run(
			["env", `HOME=${claudeHome}`, "tmux", "-L", "neo-other", "kill-server"],
			LOGIN,
		);
	});

	const programs = (
		f: { id: string; pid: number },
		ref: { paneId: string; serverPid: number },
	) => {
		const base = paneArgs(f.id, f.pid, ref);
		return [
			{ name: "LOOK", script: LOOK_SCRIPT, args: base },
			{ name: "CAPTURE", script: CAPTURE_SCRIPT, args: base },
			{
				name: "PASTE",
				script: PASTE_SCRIPT,
				args: [...base, randomBufferName(), "cr"],
				stdin: "zz-marker-typed",
			},
			{ name: "ENTER", script: ENTER_SCRIPT, args: [...base, "any"] },
			{ name: "KEY slash", script: KEY_SCRIPT, args: [...base, "slash"] },
			{ name: "KEY stop", script: KEY_SCRIPT, args: [...base, "stop"] },
		];
	};
	const refused = async (
		f: { id: string; pid: number },
		ref: { paneId: string; serverPid: number },
		code: number = EXIT.NO_PANE,
	) => {
		const real = containerRun();
		for (const p of programs(f, ref)) {
			const r = await real({
				script: p.script,
				args: p.args,
				...(p.stdin ? { stdin: p.stdin } : {}),
				timeoutMs: 10_000,
			});
			expect(r.code, p.name).toBe(code);
		}
	};

	it("an active teammate pane: the message, Escape and the paste go to the lead's pane, never to the teammate", async () => {
		const f = await fake({ FAKE_TUI_BUSY_MS: "30000" });
		const lead = paneRefOf(f.id);
		const mate = await startMate(f);
		expect(activePane(f.id)).toBe(mate.pane);
		expect(mate.pane).not.toBe(lead.paneId);
		const result = await send(f, "hello lead", {}, false, lead);
		expect(result).toEqual({ ok: true, willQueue: false });
		await until("the lead's submit", () =>
			f.log().some((e) => e.ev === "submit"),
		);
		expect(
			f
				.log()
				.filter((e) => e.ev === "paste")
				.map((e) => e.text),
		).toEqual(["hello lead"]);
		expect(mate.events().filter((e) => e.ev !== "ctl")).toEqual([]);
		expect(shown(mate.pane)).not.toContain("hello lead");
		// Stop: the lead works now (the fake's turn lasts 30 s); Escape interrupts the lead, the teammate sees nothing
		await until("the lead works", () => f.registry()?.status === "busy");
		const stopped = await stopViaTmux(io(), {
			terminalId: f.id,
			session: { pid: f.pid, sessionId: f.sessionId, ...lead },
			nowSeconds: Math.floor(Date.now() / 1000),
		});
		expect(stopped).toEqual({ ok: true });
		await until("the interrupt", () =>
			f.log().some((e) => e.ev === "interrupt"),
		);
		expect(mate.events().filter((e) => e.ev !== "ctl")).toEqual([]);
	});

	it("an active shell pane gets nothing: the text is typed into the lead's pane", async () => {
		const f = await fake();
		const lead = paneRefOf(f.id);
		const shell = startShell(f);
		expect(activePane(f.id)).toBe(shell);
		const result = await send(f, "zz-marker-typed", {}, false, lead);
		expect(result).toEqual({ ok: true, willQueue: false });
		await until("the lead's submit", () =>
			f.log().some((e) => e.ev === "submit"),
		);
		expect(
			f
				.log()
				.filter((e) => e.ev === "paste")
				.map((e) => e.text),
		).toEqual(["zz-marker-typed"]);
		expect(shown(shell)).not.toContain("zz-marker");
		expect(lead.paneId).not.toBe(shell);
	});

	it("a Claude that is stopped or in the background is refused by every program, and let through when it is in the foreground again", async () => {
		// as a person runs Claude: from an interactive shell with job control, which takes the terminal back when the job stops
		const f = await fake({}, true);
		const lead = paneRefOf(f.id);
		const pane = `=neo-${f.id}:`;
		const stat = () => asLogin(`ps -o stat= -p ${f.pid}`).out.trim();
		const sig = (name: string) => asLogin(`kill -${name} ${f.pid}`);
		const type = (line: string) => {
			keys(f.id, "-l", line);
			keys(f.id, "Enter");
		};
		const screen = () =>
			tmuxAs("capture-pane", "-p", "-S", "-200", "-t", pane).out.trimEnd();
		// for a wait that ran out: the processes on the pane's terminal, the pane, and the shell's own job list
		const explain = async () => {
			const [shellPid = "", tty = ""] = tmuxAs(
				"display-message",
				"-p",
				"-t",
				pane,
				"#{pane_pid} #{pane_tty}",
			)
				.out.trim()
				.split(" ");
			const processes = asLogin(
				`ps -o pid,ppid,pgid,tpgid,stat,args -t '${tty}'`,
			).out;
			const before = screen();
			let jobs = "not asked: the shell does not have the terminal";
			if (asLogin(`ps -o stat= -p ${shellPid}`).out.includes("+")) {
				type("jobs -l");
				await sleep(500);
				jobs = screen().split("\n").slice(-8).join("\n");
			}
			return `processes on the pane's terminal (the fake is ${f.pid}):\n${processes}\nthe pane:\n${before}\nthe shell's jobs:\n${jobs}`;
		};
		expect(await send(f, "before the stop", {}, false, lead)).toMatchObject({
			ok: true,
		});
		// (the registry may still say idle before the fake has read the Enter)
		await until(
			"the turn ends",
			() => f.log().some((e) => e.ev === "turn-end"),
			explain,
		);
		try {
			expect(sig("STOP").status).toBe(0);
			await until("the job stops", () => stat().startsWith("T"), explain);
			await refused(f, lead, EXIT.STOPPED);
			// the send says so, holds the message and tells how to bring Claude back
			expect(await send(f, "while stopped", {}, false, lead)).toMatchObject({
				ok: false,
				reason: "stopped",
				hint: "Claude Code is stopped or in the background. Open the terminal and type `fg`.",
				pasted: false,
			});
			// continued without `fg`: running, but in the background: the shell still has the terminal
			expect(sig("CONT").status).toBe(0);
			await until("the job runs", () => /^[RS]/.test(stat()), explain);
			await refused(f, lead, EXIT.STOPPED);
			expect(f.log().filter((e) => e.ev === "paste")).toHaveLength(1);
			// `fg` cannot be typed yet. The shell saw the CONT and lists the job as running, and `fg` sends no SIGCONT to such a
			// job. The program still reads the terminal, so a key meant for the shell stops it again (SIGTTIN), and if that
			// happens just as the shell takes the line, `fg` hands the terminal to a stopped job, which stays stopped. So stop it
			// first (a stopped program reads nothing) and type `fg` once the shell lists it as stopped.
			expect(sig("STOP").status).toBe(0);
			await until("the job stops again", () => stat().startsWith("T"), explain);
			await until(
				"the shell lists the job as stopped",
				() => {
					type(`printf 'stopped-jobs:[%s]\\n' "$(jobs -sp)"`);
					return screen().includes(`stopped-jobs:[${f.pid}]`);
				},
				explain,
			);
			// `fg` puts it back in the foreground
			type("fg");
			await until(
				"the foreground again",
				() => /^[RS].*\+/.test(stat()),
				explain,
			);
		} finally {
			sig("CONT");
		}
		await until("idle again", () => f.registry()?.status === "idle", explain);
		// the guard lets the look and the screen through (what the sender does with a screen the shell scribbled on is not the guard's business)
		const real = containerRun();
		for (const p of programs(f, lead).filter(
			(p) => p.name === "LOOK" || p.name === "CAPTURE",
		)) {
			const r = await real({
				script: p.script,
				args: p.args,
				timeoutMs: 10_000,
			});
			expect(r.code, p.name).toBe(0);
		}
	});

	it("every program refuses (exit 3) a pane whose process is another program, a pane of another tmux server, another session's pane and a pane that is gone, and types nothing", async () => {
		const f = await fake();
		const g = await fake();
		const lead = paneRefOf(f.id);
		const shell = startShell(f);
		// another program in the pane: the shell pane's id with the lead's pid
		await refused(f, { paneId: shell, serverPid: lead.serverPid });
		// another tmux server with its own panes (pane ids restart at %0 with every server)
		const other = run(
			[
				"env",
				`HOME=${claudeHome}`,
				"tmux",
				"-L",
				"neo-other",
				"new-session",
				"-d",
				"-s",
				"x",
				"-P",
				"-F",
				"#{pane_id} #{pid}",
				"cat",
			],
			LOGIN,
		);
		expect(other.status, other.err).toBe(0);
		const [, otherServer = ""] = other.out.trim().split(" ");
		await refused(f, { paneId: lead.paneId, serverPid: Number(otherServer) });
		// the pane of another neo session of the same server is not this terminal's pane
		await refused({ id: g.id, pid: f.pid }, lead);
		// the lead's pane killed: its id is gone for good
		expect(tmuxAs("kill-pane", "-t", lead.paneId).status).toBe(0);
		await refused(f, lead);
		expect(shown(shell)).not.toContain("zz-marker");
		for (const fake of [f, g])
			expect(
				fake
					.log()
					.filter((e) => ["paste", "submit", "interrupt"].includes(e.ev)),
			).toEqual([]);
	});

	it("with the right pane every program runs", async () => {
		const f = await fake();
		const lead = paneRefOf(f.id);
		const real = containerRun();
		for (const p of programs(f, lead).slice(0, 2)) {
			const r = await real({
				script: p.script,
				args: p.args,
				timeoutMs: 10_000,
			});
			expect(r.code, p.name).toBe(0);
		}
	});
});

// ---- the whole server path: the chat view's service, the inbox, the sender and the tmux worker over the container ------------

const OWNER = "owner-login";
const SAMPLE = readFileSync(
	new URL(
		"../../apps/server/src/claude-view/harness/sample-message.txt",
		import.meta.url,
	),
	"utf8",
);

type SendBody =
	| { kind: "prompt"; text: string }
	| { kind: "command"; command: string; args?: string }
	| { kind: "stop" };

interface Rig {
	f: Fake;
	svc: ClaudeViewService;
	tmux: TmuxSender;
	sessionId(): string;
	send(input: SendBody): SendView;
	view(id: string): SendView;
	until(id: string, states: string[], ms: number): Promise<SendView>;
	stop(): void;
}

async function untilTrue(
	what: string | (() => string),
	test: () => boolean,
	ms: number,
): Promise<void> {
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end)
			throw new Error(
				`${typeof what === "string" ? what : what()}: not within ${ms} ms`,
			);
		await sleep(100);
	}
}

let rigs: Rig[] = [];

async function rig(env: Record<string, string> = {}): Promise<Rig> {
	const f = await fake(env);
	const db = openDb(":memory:");
	runMigrations(db);
	// the owner's list holds plugin commands only: the built-ins (/status among them) are refused on both routes
	writeOwnerCommands(db, ["forecast"], Date.now());
	const driver = containerDriver();
	const bridge = createClaudeBridge({
		db,
		now: Date.now,
		run: containerRun(),
	});
	const svc = new ClaudeViewService({
		driver: () => driver,
		limits: { pollMs: 250 },
		bridge: bridge.inbox,
	});
	const tmux = new TmuxSender({
		inbox: bridge.inbox,
		service: svc,
		driver: () => driver,
	});
	svc.enableTmuxRoute();
	bridge.sender.setTmux(tmux);
	const handle = await svc.open("host", f.id);
	await untilTrue(
		"the view follows the session",
		() => svc.live("host", f.id) !== null,
		20_000,
	);
	const sessionId = () =>
		(svc.live("host", f.id)?.sessionId ?? f.sessionId).toLowerCase();
	const key = () => ({ target: "host", claudeSession: sessionId() });
	const view = (id: string) => {
		const found = bridge.inbox.sends(key()).find((v) => v.id === id);
		if (!found) throw new Error(`no send ${id}`);
		return found;
	};
	const made: Rig = {
		f,
		svc,
		tmux,
		sessionId,
		send(input) {
			return bridge.sender.send(
				OWNER,
				{ target: "host", terminalId: f.id, claudeSession: sessionId() },
				{ ...input, clientId: crypto.randomUUID() } as SendInput,
				{},
			).view;
		},
		view,
		async until(id, states, ms) {
			await untilTrue(
				() =>
					`send ${id} reaches ${states.join("|")} (now ${JSON.stringify(view(id))})`,
				() => states.includes(view(id).state),
				ms,
			);
			return view(id);
		},
		stop() {
			handle.close();
			tmux.stop();
			svc.stop();
			db.$client.close();
		},
	};
	rigs.push(made);
	return made;
}

const submits = (f: Fake) => f.log().filter((e) => e.ev === "submit");
const index = (f: Fake, ev: string, after = -1) =>
	f.log().findIndex((e, i) => i > after && e.ev === ev);

describe.skipIf(skipRealHost)("sending through tmux, end to end", () => {
	beforeAll(async () => {
		await assertThrowawayTmux();
	});
	afterEach(() => {
		for (const r of rigs) r.stop();
		rigs = [];
		for (const id of fakes) stopFake(id);
		fakes = [];
	});

	it("a plain message is typed, submitted once and confirmed", async () => {
		const r = await rig();
		const sent = r.send({ kind: "prompt", text: "reply ok" });
		expect(sent).toMatchObject({ source: "tmux", state: "queued" });
		await r.until(sent.id, ["submitted"], 10_000);
		expect(submits(r.f).map((e) => e.text)).toEqual(["reply ok"]);
	}, 60_000);

	it("a multi-line message with quotes, $HOME and backticks arrives as one prompt", async () => {
		const r = await rig();
		// the first line of the sample is a slash command name: a prompt may not start with one
		const text = `Please read:\n${SAMPLE}`;
		const sent = r.send({ kind: "prompt", text });
		await r.until(sent.id, ["submitted"], 10_000);
		const got = submits(r.f);
		expect(got).toHaveLength(1);
		expect(deliveryText(String(got[0]?.text))).toBe(deliveryText(text));
		expect(String(got[0]?.text)).toContain("$HOME");
		expect(String(got[0]?.text)).toContain("`backticks`");
	}, 60_000);

	it("text that tries to end the paste or run a shell arrives as text, and nothing runs", async () => {
		const r = await rig();
		const hostile =
			"a\u001b[201~y\r\u001b b $(touch /var/tmp/cv-send-pwned) `id`";
		const sent = r.send({ kind: "prompt", text: hostile });
		await r.until(sent.id, ["submitted"], 10_000);
		const got = submits(r.f);
		expect(got).toHaveLength(1);
		expect(String(got[0]?.text)).not.toContain("\u001b");
		expect(String(got[0]?.text)).toContain("$(touch /var/tmp/cv-send-pwned)");
		expect(asLogin("test -e /var/tmp/cv-send-pwned").status).not.toBe(0);
		expect(answers(r.f)).toEqual([]);
	}, 60_000);

	it("a slash command is pasted, runs and ends ran", async () => {
		const r = await rig();
		const sent = r.send({ kind: "command", command: "model", args: "sonnet" });
		const done = await r.until(sent.id, ["ran"], 10_000);
		expect(done.command).toBe("model");
		expect(r.f.log().find((e) => e.ev === "command")).toMatchObject({
			name: "model",
			args: "sonnet",
		});
	}, 60_000);

	it("while Claude works a message waits in neo and goes when Claude is free", async () => {
		const r = await rig({ FAKE_TUI_SLOW_MS: "6000" });
		keys(r.f.id, "-l", "slow");
		keys(r.f.id, "Enter");
		await untilScreen(r.f.id, "status=busy");
		const sent = r.send({ kind: "prompt", text: "next" });
		await r.until(sent.id, ["held"], 10_000);
		expect(r.view(sent.id).heldFor).toBe("busy");
		expect(pastes(r.f)).toEqual([]);
		await r.until(sent.id, ["submitted"], 30_000);
		const turnEnd = index(r.f, "turn-end");
		const paste = index(r.f, "paste");
		expect(turnEnd).toBeGreaterThanOrEqual(0);
		expect(paste).toBeGreaterThan(turnEnd);
		expect(submits(r.f).map((e) => e.text)).toEqual(["slow", "next"]);
	}, 90_000);

	it("a draft in the terminal holds the message until the prompt is empty", async () => {
		const r = await rig();
		keys(r.f.id, "-l", "mine");
		await untilScreen(r.f.id, "mine");
		const sent = r.send({ kind: "prompt", text: "next" });
		await r.until(sent.id, ["held"], 10_000);
		expect(r.view(sent.id).heldFor).toBe("draft");
		expect(pastes(r.f)).toEqual([]);
		// the owner sends their own text; neo's message follows once the prompt is empty and Claude is idle
		keys(r.f.id, "Enter");
		await r.until(sent.id, ["submitted"], 30_000);
		expect(submits(r.f).map((e) => e.text)).toEqual(["mine", "next"]);
	}, 90_000);

	it("Stop interrupts a working turn and does nothing to an idle one", async () => {
		const r = await rig({ FAKE_TUI_SLOW_MS: "20000" });
		const idleStop = r.send({ kind: "stop" });
		await r.until(idleStop.id, ["refused"], 10_000);
		expect(r.view(idleStop.id).refusedFor).toBe("not-busy");
		expect(r.f.log().some((e) => e.ev === "chunk" && e.raw === "\u001b")).toBe(
			false,
		);

		keys(r.f.id, "-l", "slow");
		keys(r.f.id, "Enter");
		await untilScreen(r.f.id, "status=busy");
		const stop = r.send({ kind: "stop" });
		await r.until(stop.id, ["stopped"], 10_000);
		await untilScreen(r.f.id, "status=idle", 10_000);
		expect(
			transcriptOf(r.f).some((rec) =>
				JSON.stringify(rec).includes("[Request interrupted by user"),
			),
		).toBe(true);
		expect(r.f.registry()?.status).toBe("idle");
	}, 90_000);

	it("/clear is confirmed by the switch to the new session", async () => {
		const r = await rig();
		const before = r.sessionId();
		const clear = r.send({ kind: "command", command: "clear" });
		const done = await r.until(clear.id, ["ran", "superseded"], 15_000);
		expect(done.state).toBe("ran");
		await untilTrue(
			"the view follows the new session",
			() => r.sessionId() !== before,
			15_000,
		);
		const next = r.send({ kind: "prompt", text: "after clear" });
		await r.until(next.id, ["submitted"], 15_000);
		expect(
			transcriptOf(r.f).some((rec) =>
				JSON.stringify(rec).includes("after clear"),
			),
		).toBe(true);
	}, 90_000);

	it("a message whose record never appears is not confirmed, and is not sent again", async () => {
		const r = await rig({ FAKE_TUI_NO_TRANSCRIPT: "1" });
		const sent = r.send({ kind: "prompt", text: "nobody records this" });
		const done = await r.until(sent.id, ["unconfirmed"], 40_000);
		expect(done.state).toBe("unconfirmed");
		await sleep(2_000);
		expect(pastes(r.f)).toHaveLength(1);
		expect(submits(r.f)).toHaveLength(1);
	}, 90_000);

	it("a panel is shown and closed only while it is unchanged, and a built-in outside the safe six is refused", async () => {
		const r = await rig();
		expect(() => r.send({ kind: "command", command: "status" })).toThrow(
			/command-not-allowed/,
		);
		const sent = r.send({ kind: "command", command: "usage" });
		await r.until(sent.id, ["ran"], 15_000);
		// a panel writes no transcript record: the open panel in the registry is its result
		expect(r.f.registry()?.waitingFor).toBe("dialog open");
		const peeked = await r.tmux.peek("host", r.f.id);
		expect(peeked.stable).toBe(true);
		expect(peeked.panel).toBe(true);
		expect(peeked.text).toContain("Usage");
		const closed = await r.tmux.closeOverlay("host", r.f.id, peeked.sum);
		expect(closed).toEqual({ ok: true });
		await untilScreen(r.f.id, "Try", 5_000);
		expect(screenOf(r.f.id)).not.toContain("Version 0.0.0-fake");
		expect((await r.tmux.peek("host", r.f.id)).panel).toBe(false);
		// no panel is open: nothing is pressed
		const escapes = () =>
			r.f.log().filter((e) => e.ev === "chunk" && e.raw === "\u001b").length;
		const none = escapes();
		expect(await r.tmux.closeOverlay("host", r.f.id, peeked.sum)).toMatchObject(
			{ ok: false, reason: "no-panel" },
		);
		expect(escapes()).toBe(none);

		// again: the screen changes between the owner's look and the click
		const again = r.send({ kind: "command", command: "usage" });
		await r.until(again.id, ["ran"], 15_000);
		const old = await r.tmux.peek("host", r.f.id);
		keys(r.f.id, "x");
		await untilScreen(r.f.id, "Input: x", 5_000);
		const before = escapes();
		const refused = await r.tmux.closeOverlay("host", r.f.id, old.sum);
		expect(refused).toMatchObject({ ok: false, reason: "screen-changed" });
		expect(escapes()).toBe(before);
		expect(screenOf(r.f.id)).toContain("Version 0.0.0-fake");
	}, 90_000);

	it("a Load and a chat message into one pane take turns", async () => {
		const r = await rig();
		const order: string[] = [];
		const slowLoad = r.tmux.withPane("host", r.f.id, async () => {
			order.push("load-start");
			await sleep(1_500);
			order.push("load-end");
		});
		await sleep(100);
		const sent = r.send({ kind: "prompt", text: "queued behind the load" });
		await r.until(sent.id, ["submitted"], 20_000);
		order.push("submitted");
		await slowLoad;
		// the message was not typed until the Load let go of the pane
		expect(order).toEqual(["load-start", "load-end", "submitted"]);
		expect(pastes(r.f).map((e) => e.text)).toEqual(["queued behind the load"]);
	}, 60_000);
});
