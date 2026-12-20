import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	BUFFER_NAME,
	CAPTURE_SCRIPT,
	CHECKSUM,
	ENTER_SCRIPT,
	EXIT,
	KEY_SCRIPT,
	LOOK_SCRIPT,
	PASTE_SCRIPT,
	parseCapture,
	parseLook,
	RECORD_SCRIPT,
} from "./tmux-scripts.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ID = "abcdefghij";
const BUFFER = "neo-cv-abcdefghijkl";
/** The pane id and tmux server pid every program takes after the terminal id and the Claude pid (the stub knows pane %3, server 777). */
const REF = ["%3", "777"];
const SESSION = "11111111-1111-4111-8111-111111111111";
const RULE = "─".repeat(60);
const PROMPT_SCREEN = `● Done.\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts\n`;

let work: string;
let home: string;
let stubBin: string;
let stubDir: string;
let deadPid: number;

beforeAll(() => {
	work = mkdtempSync(join(tmpdir(), "cv-"));
	stubBin = join(work, "bin");
	mkdirSync(stubBin);
	// the stub is used as `tmux`: a symlink-free copy with the same mode
	writeFileSync(
		join(stubBin, "tmux"),
		readFileSync(join(HERE, "fixtures", "stub-tmux.sh")),
		{ mode: 0o755 },
	);
	writeFileSync(
		join(stubBin, "ps"),
		readFileSync(join(HERE, "fixtures", "stub-ps.sh")),
		{ mode: 0o755 },
	);
	deadPid = spawnSync("true").pid as number;
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

beforeEach(() => {
	home = mkdtempSync(join(work, "home-"));
	stubDir = mkdtempSync(join(work, "stub-"));
	writeFileSync(join(stubDir, "log"), "");
	writeFileSync(join(stubDir, "mode"), "0");
	writeFileSync(join(stubDir, "screen"), PROMPT_SCREEN);
});

const registry = (status: string, pid = process.pid) => {
	mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
	writeFileSync(
		join(home, ".claude", "sessions", `${pid}.json`),
		JSON.stringify({
			pid,
			sessionId: SESSION,
			cwd: "/work/demo",
			startedAt: 1,
			status,
		}),
	);
};
const panelRegistry = (pid = process.pid) => {
	mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
	writeFileSync(
		join(home, ".claude", "sessions", `${pid}.json`),
		JSON.stringify({
			pid,
			sessionId: SESSION,
			cwd: "/work/demo",
			startedAt: 1,
			status: "waiting",
			waitingFor: "dialog open",
		}),
	);
};
const run = (script: string, args: string[], input = "") =>
	spawnSync("/bin/sh", ["-c", script, "neo-script", ...args], {
		input,
		encoding: "utf8",
		cwd: work,
		env: {
			PATH: `${stubBin}:/usr/bin:/bin`,
			HOME: home,
			STUB_DIR: stubDir,
			STUB_ID: ID,
			STUB_PANE_PID: String(process.pid),
		},
	});
const log = () => readFileSync(join(stubDir, "log"), "utf8");
const logLines = () => log().split("\n").filter(Boolean);
const sumOf = (screen: string) => {
	writeFileSync(join(stubDir, "screen"), screen);
	const captured = parseCapture(
		run(CAPTURE_SCRIPT, [ID, String(process.pid), ...REF]).stdout,
	);
	writeFileSync(join(stubDir, "log"), "");
	return captured?.sum ?? "";
};

describe("LOOK", () => {
	it("prints mode, alive, the pid's registry entry and the screen, in that order", () => {
		registry("idle");
		const r = run(LOOK_SCRIPT, [ID, String(process.pid), ...REF]);
		expect(r.status).toBe(0);
		const lines = r.stdout.split("\n");
		expect(lines[0]).toBe(`mode 0 ${process.pid}`);
		expect(lines[1]).toBe("alive 1");
		expect(lines[2]?.startsWith("reg {")).toBe(true);
		expect(lines[3]).toBe("vim 0");
		expect(lines[4]).toBe("screen");
		const look = parseLook(r.stdout);
		expect(look).toMatchObject({
			paneInMode: false,
			panePid: process.pid,
			alive: true,
			screen: PROMPT_SCREEN,
		});
		expect(look.registry).toMatchObject({
			pid: process.pid,
			sessionId: SESSION,
			status: "idle",
		});
		expect(log()).toContain(
			`-u -L neo display-message -p -t %3 #{pane_in_mode} #{pane_pid}`,
		);
		expect(log()).toContain(`capture-pane -p -e -t %3`);
	});

	it("says vim 1 when the user's Claude config sets editorMode vim, wherever the key sits, and when the file cannot be read (fail closed)", () => {
		registry("idle");
		const vim = () =>
			parseLook(run(LOOK_SCRIPT, [ID, String(process.pid), ...REF]).stdout).vim;
		expect(vim()).toBe(false); // no file
		writeFileSync(join(home, ".claude.json"), '{"editorMode": "normal"}');
		expect(vim()).toBe(false);
		writeFileSync(join(home, ".claude.json"), '{"a":1,"editorMode":"vim"}');
		expect(vim()).toBe(true);
		// the key after more than 1 MiB of other settings (a heavily used machine)
		const big = JSON.stringify({
			projects: { "/p": { history: "x".repeat(1_500_000) } },
			editorMode: "vim",
		});
		writeFileSync(join(home, ".claude.json"), big);
		expect(vim()).toBe(true);
		writeFileSync(
			join(home, ".claude.json"),
			JSON.stringify({
				projects: { "/p": "x".repeat(1_500_000) },
				editorMode: "normal",
			}),
		);
		expect(vim()).toBe(false);
		// unreadable: unknown, so vim
		chmodSync(join(home, ".claude.json"), 0o000);
		if (process.getuid?.() !== 0) expect(vim()).toBe(true);
		chmodSync(join(home, ".claude.json"), 0o600);
	});

	it("says not alive and no registry for a dead pid, and exit 3 for an unknown session", () => {
		// the pane still names that pid as its process (the check passes), but the process is gone
		writeFileSync(join(stubDir, "pane-pid"), String(deadPid));
		const dead = run(LOOK_SCRIPT, [ID, String(deadPid), ...REF]);
		expect(dead.status).toBe(0);
		expect(parseLook(dead.stdout)).toMatchObject({
			alive: false,
			registry: null,
		});
		const unknown = run(LOOK_SCRIPT, [
			"zzzzzzzzzz",
			String(process.pid),
			...REF,
		]);
		expect(unknown.status).toBe(EXIT.NO_PANE);
	});

	it("reports copy mode", () => {
		writeFileSync(join(stubDir, "mode"), "1");
		expect(
			parseLook(run(LOOK_SCRIPT, [ID, String(process.pid), ...REF]).stdout)
				.paneInMode,
		).toBe(true);
	});

	it("parseLook reads anything cut off or garbled as the safe value: copy mode, no registry", () => {
		expect(parseLook("")).toMatchObject({
			paneInMode: true,
			registry: null,
			alive: false,
			screen: "",
		});
		expect(
			parseLook("mode 0 12\nalive 1\nreg {not json\nscreen\nx"),
		).toMatchObject({
			paneInMode: false,
			registry: null,
			screen: "x",
		});
		expect(parseLook("mode x 12\nscreen\n").paneInMode).toBe(true);
	});
});

describe("argument checks", () => {
	it("every script refuses a bad id, pid, buffer, mode, key or checksum before tmux runs", () => {
		const pid = String(process.pid);
		const bad: [string, string[]][] = [
			[LOOK_SCRIPT, ["../x", pid, ...REF]],
			[LOOK_SCRIPT, ["ABCDEFGHIJ", pid, ...REF]],
			[LOOK_SCRIPT, ["abc", pid, ...REF]],
			[LOOK_SCRIPT, ["abcdefghijk", pid, ...REF]],
			[LOOK_SCRIPT, ["", pid, ...REF]],
			[LOOK_SCRIPT, [ID, "1;x", ...REF]],
			[LOOK_SCRIPT, [ID, "12345678901", ...REF]],
			[LOOK_SCRIPT, [ID, "", ...REF]],
			[ENTER_SCRIPT, ["../x", pid, ...REF, "any"]],
			[ENTER_SCRIPT, [ID, "1;x", ...REF, "any"]],
			[PASTE_SCRIPT, ["abcdefghijk", pid, ...REF, BUFFER, "cr"]],
			[PASTE_SCRIPT, [ID, pid, ...REF, "neo-cv-ABCDEFGHIJKL", "cr"]],
			[PASTE_SCRIPT, [ID, pid, ...REF, "neo-cv-abc", "cr"]],
			[PASTE_SCRIPT, [ID, pid, ...REF, "x", "cr"]],
			[PASTE_SCRIPT, [ID, pid, ...REF, "neo-cv-abcdefghijk-", "cr"]],
			[PASTE_SCRIPT, [ID, pid, ...REF, "neo-cv-abcdefghijk;", "cr"]],
			[PASTE_SCRIPT, [ID, pid, ...REF, BUFFER, "crlf"]],
			[PASTE_SCRIPT, [ID, pid, ...REF, BUFFER, ""]],
			[KEY_SCRIPT, [ID, pid, ...REF, "Enter"]],
			[KEY_SCRIPT, [ID, pid, ...REF, ""]],
			[KEY_SCRIPT, [ID, pid, ...REF, "close", "1;2"]],
			[KEY_SCRIPT, [ID, pid, ...REF, "close", ""]],
			[KEY_SCRIPT, ["../x", pid, ...REF, "slash"]],
			[KEY_SCRIPT, [ID, "1;x", ...REF, "stop"]],
			[CAPTURE_SCRIPT, ["../x", pid, ...REF]],
			[CAPTURE_SCRIPT, ["abcdefghijk", pid, ...REF]],
			[RECORD_SCRIPT, ["not-a-session"]],
			[RECORD_SCRIPT, ["zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz"]],
			// the pane id is `%` and at most six digits, the server pid at most ten digits: nothing else reaches `-t`
			...[
				"",
				"3",
				"%",
				"%x",
				"%3;x",
				"%1234567",
				"=neo-abcdefghij:",
				"-x",
				"%-1",
			].flatMap(
				(pane) =>
					[
						[LOOK_SCRIPT, [ID, pid, pane, "777"]],
						[ENTER_SCRIPT, [ID, pid, pane, "777", "any"]],
						[KEY_SCRIPT, [ID, pid, pane, "777", "stop"]],
						[PASTE_SCRIPT, [ID, pid, pane, "777", BUFFER, "cr"]],
						[CAPTURE_SCRIPT, [ID, pid, pane, "777"]],
					] as [string, string[]][],
			),
			...["", "x", "7;7", "12345678901", "-1"].flatMap(
				(server) =>
					[
						[LOOK_SCRIPT, [ID, pid, "%3", server]],
						[CAPTURE_SCRIPT, [ID, pid, "%3", server]],
					] as [string, string[]][],
			),
		];
		for (const [script, args] of bad) {
			const r = run(script, args, "text");
			expect(r.status, JSON.stringify(args)).toBe(EXIT.BAD_ARGS);
		}
		expect(log()).toBe("");
		expect(existsSync(join(home, ".local"))).toBe(false);
	});
});

// Every program works on the pane the probe found Claude in and refuses (exit 3, nothing pressed or pasted) unless that
// pane is in this terminal's session, on the tmux server the probe saw, and its process is the Claude or an ancestor of it.
describe("the pane check", () => {
	const pid = String(process.pid);
	const programs = (ref: string[], id = ID): [string, string, string[]][] => [
		["LOOK", LOOK_SCRIPT, [id, pid, ...ref]],
		["PASTE", PASTE_SCRIPT, [id, pid, ...ref, BUFFER, "cr"]],
		["ENTER", ENTER_SCRIPT, [id, pid, ...ref, "any"]],
		["KEY slash", KEY_SCRIPT, [id, pid, ...ref, "slash"]],
		["KEY stop", KEY_SCRIPT, [id, pid, ...ref, "stop"]],
		["CAPTURE", CAPTURE_SCRIPT, [id, pid, ...ref]],
	];
	const typed = () =>
		logLines().filter((l) => /load-buffer|paste-buffer|send-keys/.test(l));

	it("runs when the pane's process is the Claude, and when it is an ancestor of the Claude (the shell that started it)", () => {
		registry("busy");
		for (const paneProcess of [process.pid, process.ppid]) {
			writeFileSync(join(stubDir, "pane-pid"), String(paneProcess));
			for (const [name, script, args] of programs(REF))
				expect(run(script, args, "x").status, name).toBe(0);
		}
	});

	it.each([
		[
			"a pane whose process is another program (the active teammate's pane or a shell)",
			() => writeFileSync(join(stubDir, "pane-pid"), "99999"),
			REF,
			ID,
		],
		["a pane that is gone", () => {}, ["%9", "777"], ID],
		[
			"a pane of another tmux server with the same pane id",
			() => {},
			["%3", "778"],
			ID,
		],
		[
			"a pane that sits in another terminal session",
			() => {},
			REF,
			"zzzzzzzzzz",
		],
	])(
		"%s: every program exits 3 and presses, pastes and loads nothing",
		(_name, setup, ref, id) => {
			registry("busy");
			setup();
			for (const [name, script, args] of programs(ref, id)) {
				expect(run(script, args, "x").status, name).toBe(EXIT.NO_PANE);
				expect(typed(), name).toEqual([]);
			}
		},
	);

	// Claude below the pane is not enough: with Claude stopped (Ctrl-Z) the shell has the pane, and a paste would land in the shell
	// stopped or in the background has an exit code of its own (the owner can bring it back with `fg`); no terminal or no answer is "not there"
	it.each([
		["stopped (state T, the shell has the terminal)", "T 5 9", EXIT.STOPPED],
		["stopped and still the foreground group", "T+ 5 5", EXIT.STOPPED],
		[
			"running in the background (its group is not the terminal's foreground group)",
			"S 5 9",
			EXIT.STOPPED,
		],
		["without a terminal", "S -1 -1", EXIT.NO_PANE],
		["not answered", "", EXIT.NO_PANE],
	])(
		"Claude %s: every program refuses and presses, pastes and loads nothing",
		(_name, answer, code) => {
			registry("busy");
			writeFileSync(join(stubDir, "fg"), `${answer}\n`);
			for (const [name, script, args] of programs(REF)) {
				expect(run(script, args, "x").status, name).toBe(code);
				expect(typed(), name).toEqual([]);
			}
		},
	);

	it("Claude running in the foreground (any state letters with a plus) is let through", () => {
		registry("busy");
		for (const answer of ["S+ 5 5", "Ssl+ 812 812", "R+ 1 1"]) {
			writeFileSync(join(stubDir, "fg"), `${answer}\n`);
			for (const [name, script, args] of programs(REF))
				expect(run(script, args, "x").status, `${name} ${answer}`).toBe(0);
		}
	});

	it("Claude stopped between the first check and the paste: nothing is pasted, the buffer is deleted, the stopped exit code", () => {
		registry("idle");
		writeFileSync(join(stubDir, "fg-after-load"), "T 5 9\n");
		const r = run(PASTE_SCRIPT, [ID, pid, ...REF, BUFFER, "cr"], "text");
		expect(r.status).toBe(EXIT.STOPPED);
		expect(logLines().some((l) => l.includes("paste-buffer"))).toBe(false);
		expect(logLines().at(-1)).toBe(`-u -L neo delete-buffer -b ${BUFFER}`);
	});

	it("a pane that changed between the first check and the paste: nothing is pasted, the buffer is deleted, exit 3", () => {
		registry("idle");
		writeFileSync(join(stubDir, "pane-pid-after-load"), "99999");
		const r = run(PASTE_SCRIPT, [ID, pid, ...REF, BUFFER, "cr"], "text");
		expect(r.status).toBe(EXIT.NO_PANE);
		expect(logLines().some((l) => l.includes("paste-buffer"))).toBe(false);
		expect(logLines().at(-1)).toBe(`-u -L neo delete-buffer -b ${BUFFER}`);
	});

	it("never aims a tmux command at the session or its active pane", () => {
		registry("busy");
		for (const [, script, args] of programs(REF)) run(script, args, "x");
		const targets = logLines()
			.flatMap((l) => l.match(/ -t (\S+)/)?.[1] ?? [])
			.filter((t) => t !== "%3");
		expect(targets).toEqual([]);
	});
});

describe("PASTE", () => {
	it("puts the text on stdin only, never in argv, and runs nothing it holds", () => {
		const text = "a $(touch PWNED) `touch PWNED2`; rm -rf x\n'quoted' \"d\"";
		const r = run(
			PASTE_SCRIPT,
			[ID, String(process.pid), ...REF, BUFFER, "cr"],
			text,
		);
		expect(r.status).toBe(0);
		const lines = logLines();
		expect(lines.filter((l) => !l.includes("display-message"))[0]).toBe(
			`-u -L neo load-buffer -b ${BUFFER} -`,
		);
		expect(log()).toContain(`<<${text}`);
		expect(lines).toContain(`-u -L neo paste-buffer -p -d -b ${BUFFER} -t %3`);
		// the text is in the log only behind `<<`: no argv line holds it
		const argvLines = lines.filter(
			(l) => l.startsWith("-u ") && !l.startsWith("<<"),
		);
		expect(argvLines.join("\n")).not.toContain("touch");
		expect(argvLines.join("\n")).not.toContain("rm -rf");
		for (const dir of [work, home, stubDir])
			expect(readdirSync(dir).filter((f) => f.startsWith("PWNED"))).toEqual([]);
		// the stub's prompt line shows the first line of the paste
		expect(readFileSync(join(stubDir, "screen"), "utf8")).toContain(
			"❯ a $(touch PWNED)",
		);
	});

	it("with lf adds -r", () => {
		const r = run(
			PASTE_SCRIPT,
			[ID, String(process.pid), ...REF, BUFFER, "lf"],
			"a\nb",
		);
		expect(r.status).toBe(0);
		expect(logLines()).toContain(
			`-u -L neo paste-buffer -p -d -r -b ${BUFFER} -t %3`,
		);
	});

	it("deletes the buffer and exits 4 when the paste fails", () => {
		writeFileSync(join(stubDir, "fail-paste"), "");
		const r = run(
			PASTE_SCRIPT,
			[ID, String(process.pid), ...REF, BUFFER, "cr"],
			"x",
		);
		expect(r.status).toBe(EXIT.TMUX_FAILED);
		expect(logLines().at(-1)).toBe(`-u -L neo delete-buffer -b ${BUFFER}`);
	});
});

describe("ENTER", () => {
	const enter = (mode = "any") =>
		run(ENTER_SCRIPT, [ID, String(process.pid), ...REF, mode]);
	const pressed = () => logLines().some((l) => l.includes("send-keys"));

	it("vetoes on a waiting registry, a dialog footer and copy mode, and presses Enter otherwise", () => {
		registry("waiting");
		expect(enter().status).toBe(EXIT.VETO);
		expect(pressed()).toBe(false);
		registry("idle");
		writeFileSync(
			join(stubDir, "screen"),
			`Do you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel\n${"\n".repeat(5)}`,
		);
		expect(enter().status).toBe(EXIT.VETO);
		writeFileSync(
			join(stubDir, "screen"),
			"Enter to confirm · Esc to cancel\n",
		);
		expect(enter().status).toBe(EXIT.VETO);
		writeFileSync(join(stubDir, "screen"), PROMPT_SCREEN);
		writeFileSync(join(stubDir, "mode"), "1");
		expect(enter().status).toBe(EXIT.VETO);
		expect(pressed()).toBe(false);
		writeFileSync(join(stubDir, "mode"), "0");
		const ok = enter();
		expect(ok.status).toBe(0);
		expect(logLines().at(-1)).toBe(`-u -L neo send-keys -t %3 Enter`);
	});

	it("looks only at the last lines: an old footer far above does not veto", () => {
		registry("idle");
		const old = `Esc to cancel\n${"x\n".repeat(30)}${PROMPT_SCREEN}`;
		writeFileSync(join(stubDir, "screen"), old);
		expect(enter().status).toBe(0);
	});

	it("idle mode stops at a busy registry or an interrupt footer; any mode (a queued message) does not", () => {
		registry("busy");
		expect(enter("idle").status).toBe(EXIT.BUSY);
		expect(pressed()).toBe(false);
		expect(enter("any").status).toBe(0);
		writeFileSync(join(stubDir, "log"), "");
		registry("idle");
		writeFileSync(
			join(stubDir, "screen"),
			`${RULE}\n❯ x\n${RULE}\n  esc to interrupt\n`,
		);
		expect(enter("idle").status).toBe(EXIT.BUSY);
		expect(pressed()).toBe(false);
		expect(enter("any").status).toBe(0);
		expect(
			run(ENTER_SCRIPT, [ID, String(process.pid), ...REF, "x"]).status,
		).toBe(2);
	});

	it("an unknown session exits 3 (the pane check refuses: nothing is pressed)", () => {
		registry("idle");
		const r = run(ENTER_SCRIPT, [
			"zzzzzzzzzz",
			String(process.pid),
			...REF,
			"any",
		]);
		expect(r.status).toBe(EXIT.NO_PANE);
		expect(pressed()).toBe(false);
	});
});

describe("KEY", () => {
	const key = (...rest: string[]) =>
		run(KEY_SCRIPT, [ID, String(process.pid), ...REF, ...rest]);
	const pressed = () => logLines().filter((l) => l.includes("send-keys"));

	it("stop sends Escape only while the registry says busy", () => {
		registry("idle");
		expect(key("stop").status).toBe(EXIT.VETO);
		registry("waiting");
		expect(key("stop").status).toBe(EXIT.VETO);
		expect(pressed()).toEqual([]);
		registry("busy");
		writeFileSync(join(stubDir, "mode"), "1");
		expect(key("stop").status).toBe(EXIT.VETO);
		expect(pressed()).toEqual([]);
		writeFileSync(join(stubDir, "mode"), "0");
		expect(key("stop").status).toBe(0);
		expect(pressed()).toEqual([`-u -L neo send-keys -t %3 Escape`]);
	});

	it("stop with no registry file presses nothing", () => {
		expect(key("stop").status).toBe(EXIT.VETO);
		expect(pressed()).toEqual([]);
	});

	it("slash types a literal slash, but not into a waiting session or in copy mode", () => {
		registry("idle");
		expect(key("slash").status).toBe(0);
		expect(pressed()).toEqual([`-u -L neo send-keys -t %3 -l /`]);
		writeFileSync(join(stubDir, "log"), "");
		registry("waiting");
		expect(key("slash").status).toBe(EXIT.VETO);
		registry("idle");
		writeFileSync(join(stubDir, "mode"), "1");
		expect(key("slash").status).toBe(EXIT.VETO);
		expect(pressed()).toEqual([]);
	});

	it("close sends Escape only while the screen still has the peeked checksum", () => {
		panelRegistry();
		const overlay = "Status\n  Version 0.0.0-fake\n\n  Esc to close\n";
		const sum = sumOf(overlay);
		expect(CHECKSUM.test(sum)).toBe(true);
		expect(key("close", sum).status).toBe(0);
		expect(pressed()).toEqual([`-u -L neo send-keys -t %3 Escape`]);
		writeFileSync(join(stubDir, "log"), "");
		writeFileSync(join(stubDir, "screen"), `${overlay}x\n`);
		expect(key("close", sum).status).toBe(EXIT.CHANGED);
		expect(pressed()).toEqual([]);
		// a permission prompt or a question is waiting too, but it is answered, never closed from here
		registry("waiting");
		writeFileSync(join(stubDir, "screen"), overlay);
		expect(key("close", sum).status).toBe(EXIT.VETO);
		// no panel at all: the registry is idle
		registry("idle");
		expect(key("close", sum).status).toBe(EXIT.VETO);
		expect(pressed()).toEqual([]);
	});
});

describe("CAPTURE", () => {
	it("answers the checksum and the plain screen", () => {
		const r = run(CAPTURE_SCRIPT, [ID, String(process.pid), ...REF]);
		expect(r.status).toBe(0);
		const captured = parseCapture(r.stdout);
		expect(captured?.sum).toMatch(CHECKSUM);
		expect(captured?.screen.trimEnd()).toBe(PROMPT_SCREEN.trimEnd());
		expect(logLines().filter((l) => !l.includes("display-message"))).toEqual([
			`-u -L neo capture-pane -p -t %3`,
		]);
		// the same screen, the same sum; another screen, another sum
		expect(sumOf(PROMPT_SCREEN)).toBe(captured?.sum);
		expect(sumOf(`${PROMPT_SCREEN}x\n`)).not.toBe(captured?.sum);
	});

	it("exits 3 for an unknown session; parseCapture refuses a sum that is not a checksum", () => {
		expect(
			run(CAPTURE_SCRIPT, ["zzzzzzzzzz", String(process.pid), ...REF]).status,
		).toBe(EXIT.NO_PANE);
		expect(parseCapture("sum 1;2\nscreen\nx")).toBeNull();
		expect(parseCapture("sum 12 34\nx")).toBeNull();
		expect(parseCapture("")).toBeNull();
		expect(parseCapture("sum 12 34\nscreen\nx")).toEqual({
			sum: "12 34",
			screen: "x",
		});
	});

	it("BUFFER_NAME matches only the shape the scripts accept", () => {
		expect(BUFFER_NAME.test(BUFFER)).toBe(true);
		expect(BUFFER_NAME.test("neo-cv-ABCDEFGHIJKL")).toBe(false);
		expect(BUFFER_NAME.test("neo-cv-abcdefghijk")).toBe(false);
	});
});

describe("RECORD", () => {
	it("keeps at most 256 lines and adds the session", () => {
		const dir = join(home, ".local", "state", "neo", "claude");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "reloaded"),
			`${Array.from({ length: 300 }, (_, i) => `old-${i}`).join("\n")}\n`,
		);
		const r = run(RECORD_SCRIPT, [SESSION]);
		expect(r.status).toBe(0);
		expect(r.stdout.trim()).toBe("neo-cv:recorded");
		const lines = readFileSync(join(dir, "reloaded"), "utf8")
			.trim()
			.split("\n");
		expect(lines).toHaveLength(256);
		expect(lines.at(-1)).toBe(SESSION);
		expect(lines[0]).toBe("old-45");
	});
});
