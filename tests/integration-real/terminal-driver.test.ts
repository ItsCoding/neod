import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeNeo,
	root,
	run,
	skipRealHost,
} from "./helpers.js";
import {
	CLICKS,
	COLS,
	DRAGS,
	marked as highlighted,
	LOADED,
	paneScript,
	ROWS,
	SCREEN,
	SCROLLED,
} from "./terminal-copy-cases.mjs";

// The real terminal driver against the dev target. The driver runs inside the container, as the neo user, from the
// installed release (tests/integration-real/terminal-driver-scenario.mjs): `ssh` to localhost as the login user with
// neo's restricted key, into tmux -L neo. This file installs the release, runs the scenario and looks at tmux
// from the outside (as the login user).

const remote = `/var/tmp/neo-terminal-test-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const NODE = "/opt/neo/node/bin/node";
const HOSTILE_CWD = "/var/tmp/neo t'est $(touch /var/tmp/neo-pwned) `x`";

const tmux = (...args: string[]) => run(["tmux", "-L", "neo", ...args], "user");

interface Scenario {
	result: Record<string, unknown>;
	checkpoints: string[];
}

/** Runs the scenario script as neo; `onCheckpoint` runs while it waits at a checkpoint. */
function scenario(
	args: string[],
	onCheckpoint: (name: string, detail: string) => void = () => {},
	timeoutMs = 180_000,
): Promise<Scenario> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"docker",
			[
				"exec",
				"-i",
				container,
				"runuser",
				"-u",
				"neo",
				"--",
				NODE,
				SCRIPT,
				...args,
			],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		const checkpoints: string[] = [];
		let buffer = "";
		let err = "";
		let result: Record<string, unknown> | undefined;
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`scenario timed out\n${buffer}\n${err}`));
		}, timeoutMs);
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.stdout.on("data", (d) => {
			buffer += d;
			let at = buffer.indexOf("\n");
			while (at >= 0) {
				const line = buffer.slice(0, at);
				buffer = buffer.slice(at + 1);
				at = buffer.indexOf("\n");
				if (line.startsWith("CHECKPOINT ")) {
					const [name = "", detail = ""] = line.slice(11).split(" ");
					checkpoints.push(name);
					try {
						onCheckpoint(name, detail);
					} finally {
						child.stdin.write("go\n");
					}
				} else if (line.startsWith("RESULT ")) {
					result = JSON.parse(line.slice(7));
				}
			}
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0 || !result) {
				reject(new Error(`scenario failed (${code}): ${buffer}\n${err}`));
			} else resolve({ result, checkpoints });
		});
	});
}

describe.skipIf(skipRealHost)("real terminal driver on the dev target", () => {
	let work = "";
	let id = "";
	let first: Scenario;
	let readonlyFlags: string[] = [];
	let windowSize = "";

	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "neo-terminal-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		execFileSync("docker", [
			"cp",
			join(root, "tests", "integration-real", "terminal-driver-scenario.mjs"),
			`${container}:${SCRIPT}`,
		]);
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);

		// A session from outside neo, and a directory with hostile characters in its name.
		run(["mkdir", "-p", `${HOSTILE_CWD}/.git`], "user");
		tmux("kill-server");
		const foreign = tmux(
			"-f",
			"/usr/share/neo/tmux.conf",
			"new-session",
			"-d",
			"-s",
			"my work",
		);
		expect(foreign.status, foreign.err).toBe(0);

		let server = "";
		let socket = "";
		first = await scenario(["one", HOSTILE_CWD], (name, detail) => {
			if (name === "stall") {
				[server = "", socket = ""] = tmux(
					"display-message",
					"-p",
					"#{pid} #{socket_path}",
				)
					.out.trim()
					.split(" ");
				run(["kill", "-STOP", server], "user");
			}
			if (name === "resume") run(["kill", "-CONT", server], "user");
			if (name === "deny") run(["chmod", "000", socket], "user");
			if (name === "allow") run(["chmod", "660", socket], "user");
			if (name !== "both-attached") return;
			// tmux's view of the two clients, while they are attached.
			readonlyFlags = tmux(
				"list-clients",
				"-t",
				`=neo-${detail}`,
				"-F",
				"#{client_readonly}",
			)
				.out.trim()
				.split("\n")
				.sort();
			windowSize = tmux(
				"display-message",
				"-p",
				"-t",
				`=neo-${detail}:`,
				"#{window_width}x#{window_height}",
			).out.trim();
		});
		id = String(first.result.id);
	}, 60 * 60_000);

	afterAll(() => {
		rmSync(work, { recursive: true, force: true });
		tmux("kill-server");
		run(["rm", "-rf", remote, HOSTILE_CWD, "/var/tmp/neo-pwned"]);
		removeNeo();
	});

	it("creates a session, shows what was typed, and keeps it across detach and reattach", () => {
		const r = first.result;
		expect(r.listed).toEqual([{ id, name: `neo-${id}`, cwd: "/home/user" }]);
		expect(r.homeRepo).toBeNull();
		expect(r.sawFirst).toBe(true);
		expect(r.detachedClients).toBeTruthy();
		expect(r.survivedDetach).toBe(true);
		expect(r.sawAfterReattach).toBe(true);
		expect(r.sawSecond).toBe(true);
	});

	it("passes UTF-8 through and keeps the colours in a capture", () => {
		const r = first.result;
		expect(r.sawUnicode).toBe(true);
		expect(r.captureHasOutput).toBe(true);
		expect(r.captureHasAnsi).toBe(true);
		expect(r.captureTrailing).toBe(true);
	});

	it("a mirror sees the output, is read-only in tmux, and does not resize the window", () => {
		const r = first.result;
		expect(first.checkpoints[0]).toBe("both-attached");
		expect(r.mirrorSawControl).toBe(true);
		expect(r.mirrorTypedAppears).toBe(false);
		expect(r.clientsWhileBoth).toBe(2);
		expect(readonlyFlags).toEqual(["0", "1"]);
		expect(windowSize).toBe("100x30");
	});

	it("adopts a session that was started outside neo", () => {
		expect(first.result.foreign).toEqual({ id: null, cwd: expect.any(String) });
		expect(first.result.adopted).toBe(true);
	});

	it("hostile values reach the host as written and run nothing", () => {
		const r = first.result;
		expect(r.hostileCwd).toBe(true);
		expect(r.hostileRepo).toBe(basename(HOSTILE_CWD));
		expect(r.hostileCommand).toBe(true);
		expect(r.hostileGone).toBe(true);
		expect(run(["test", "-e", "/var/tmp/neo-pwned"]).status).not.toBe(0);
		expect(String(r.captureGone)).toMatch(/can't find/);
	});

	it("a listing that is held up ends no session: it is there afterwards", () => {
		const r = first.result;
		expect(r.stalledList).toBe("failed");
		expect(r.stalledHas).toBe("failed");
		expect(r.afterStall).toEqual({
			listed: true,
			has: "running",
			never: "no-session",
		});
		// the same for a socket tmux may not open
		expect(r.deniedList).toBe("failed");
		expect(r.deniedHas).toBe("failed");
	});

	it("opens the identity once per ssh invocation, records the host key, and removes the files", () => {
		const identity = first.result.identity as {
			opened: number;
			disposed: number;
			dirsRemoved: boolean;
			knownHostsRecorded: boolean;
		};
		expect(identity.opened).toBeGreaterThan(10);
		expect(identity.disposed).toBe(identity.opened);
		expect(identity.dirsRemoved).toBe(true);
		expect(identity.knownHostsRecorded).toBe(true);
	});

	it("the session survives `systemctl restart neo`, still has its screen, and can be killed", async () => {
		expect(tmux("has-session", "-t", `=neo-${id}`).status).toBe(0);
		ok(["systemctl", "restart", "neo.service"]);
		expect(ok(["systemctl", "is-active", "neo.service"]).trim()).toBe("active");
		expect(tmux("has-session", "-t", `=neo-${id}`).status).toBe(0);

		const second = await scenario(["two", id]);
		expect(second.result).toMatchObject({
			listed: true,
			sawOldOutput: true,
			sawNewOutput: true,
			killed: true,
		});
		expect(["no-server", "no-session"]).toContain(second.result.hasAfterKill);
		expect(tmux("has-session", "-t", `=neo-${id}`).status).not.toBe(0);
	}, 240_000);

	// The owner selects with the mouse and pastes elsewhere: what is marked has to be what arrives, to the last character.
	// tmux's own rules drop one or add a newline (`window_copy_get_selection`), and only a real tmux, a real attach and
	// real mouse reports show what ours do (terminal-copy-cases.mjs has the screen and the cases).
	describe("what a mouse selection copies", () => {
		const copy = `${remote}/copy`;
		const conf = "/usr/share/neo/tmux.conf";
		/** What neo's settings file held before the copy bindings: a server that runs since then. */
		const oldConf = [
			"set -g status off",
			"set -g window-size latest",
			"set -g mouse on",
			"set -g history-limit 50000",
			'set -g default-terminal "tmux-256color"',
			"set -sg escape-time 10",
			"set -g set-clipboard external",
			"",
		].join("\n");
		/** A second tmux that shows the session in one of its panes: its capture has the highlight as the owner sees it. */
		const viewer = (...args: string[]) =>
			run(
				["tmux", "-u", "-L", "copyview", "-f", `${copy}/viewer.conf`, ...args],
				"user",
			);
		const bound = () => tmux("list-keys", "-T", "copy-mode").out;

		interface Seen {
			result: Record<string, unknown>;
			marked: Array<[string, string]>;
			modes: Record<string, string>;
			windowModeKeys: string;
		}

		const expected = Object.fromEntries(
			Object.entries({ ...DRAGS, ...CLICKS }).map(([name, one]) => [
				name,
				[one.expected],
			]),
		);
		const some = (names: string[]) =>
			Object.fromEntries(names.map((name) => [name, expected[name]]));
		/**
		 * One limit of tmux: an end of the selection does not light a wide character when it is on its right half (the copy has
		 * it, as it is under the mouse).
		 */
		const LIMITS: Record<string, string> = {
			"from the right half of a wide character": "文c",
			"from the right half of an emoji": "z",
			"back to the right half of a wide character": "文c",
			"back onto the right half of an emoji": "z",
		};
		const squash = (text: string) => text.replace(/\s/g, "");
		/** What has to be highlighted while the button is down: what is copied, newlines and blanks aside. */
		const lit = (name: string) =>
			squash(
				LIMITS[name] ??
					(name === "keyboard selection" ? "alpha" : expected[name]?.[0]) ??
					"",
			);
		/** The highlight of a held selection; looked at again while a slow machine has not drawn it yet. */
		const highlight = (name: string) => {
			let text = "";
			for (let i = 0; i < 10; i += 1) {
				text = squash(highlighted(viewer("capture-pane", "-e", "-p").out));
				if (text === lit(name)) break;
			}
			return text;
		};
		const checkMarks = (seen: Seen) => {
			expect(seen.marked.length).toBeGreaterThan(0);
			for (const [name, text] of seen.marked)
				expect([name, text]).toEqual([name, lit(name)]);
		};

		/** Starts a server with `file`, runs the cases in a session of it and looks at tmux while they run. */
		async function selections(
			file: string,
			which: "all" | "some",
			before: () => void = () => {},
		): Promise<Seen> {
			tmux("kill-server");
			// a session id is ten letters and digits
			const session = `copy${String(Date.now()).slice(-6)}`;
			const made = tmux(
				"-f",
				file,
				"new-session",
				"-d",
				"-s",
				`neo-${session}`,
				`sh ${copy}/pane.sh`,
			);
			expect(made.status, made.err).toBe(0);
			before();
			const marked: Seen["marked"] = [];
			const modes: Seen["modes"] = {};
			const done = await scenario(
				["copy", session, which],
				(name, detail) => {
					if (name === "attached") {
						const shown = viewer(
							"new-session",
							"-d",
							"-x",
							String(COLS),
							"-y",
							String(ROWS),
							`env -u TMUX tmux -u -L neo attach -t =neo-${session}`,
						);
						expect(shown.status, shown.err).toBe(0);
					}
					// somebody else ends copy mode: here tmux itself, right after a mode was entered
					if (name === "leaving")
						expect(
							tmux(
								"set-hook",
								"-g",
								"pane-mode-changed",
								// through a second tmux client: `run -C` would queue behind the click's own delay
								"if -F '#{pane_in_mode}' 'run -b \"sleep 0.1; tmux send -X -t #{pane_id} cancel\"'",
							).status,
						).toBe(0);
					if (name === "held") {
						const held = decodeURIComponent(detail);
						marked.push([held, highlight(held)]);
					}
					if (name === "mode")
						modes[decodeURIComponent(detail)] = tmux(
							"display-message",
							"-p",
							"-t",
							`=neo-${session}:`,
							"#{pane_in_mode} #{mode-keys}",
						).out.trim();
				},
				15 * 60_000,
			);
			const windowModeKeys = tmux(
				"show-options",
				"-w",
				"-t",
				`=neo-${session}:`,
			).out.trim();
			viewer("kill-server");
			return { result: done.result, marked, modes, windowModeKeys };
		}

		beforeAll(() => {
			const host = mkdtempSync(join(tmpdir(), "neo-copy-test-"));
			writeFileSync(join(host, "screen"), SCREEN);
			writeFileSync(join(host, "pane.sh"), paneScript(`${copy}/screen`));
			writeFileSync(join(host, "old.conf"), oldConf);
			writeFileSync(
				join(host, "viewer.conf"),
				`set -g status off\nset -g default-terminal "tmux-256color"\nset -g default-size ${COLS}x${ROWS}\n`,
			);
			ok(["mkdir", "-p", copy]);
			execFileSync("docker", ["cp", `${host}/.`, `${container}:${copy}/`]);
			execFileSync("docker", [
				"cp",
				join(root, "tests", "integration-real", "terminal-copy-cases.mjs"),
				`${container}:${remote}/terminal-copy-cases.mjs`,
			]);
			ok(["chmod", "-R", "a+rX", copy, `${remote}/terminal-copy-cases.mjs`]);
			rmSync(host, { recursive: true, force: true });
		});

		afterAll(() => {
			viewer("kill-server");
			// the sessions of these cases, and the `mode-keys vi` of the last one
			tmux("kill-server");
		});

		it("copies exactly what is marked, on a server started with the installed settings", async () => {
			const seen = await selections(conf, "all", () => {
				// the file alone does it, before neo has touched the server
				expect(bound()).toMatch(/User990 .*pipe-and-cancel/);
			});
			expect(seen.result.shown).toBe(true);
			expect(seen.result.normal).toEqual(expected);
			expect(seen.result.scrolled).toEqual(some(SCROLLED));
			expect(seen.result.keyboard).toEqual(["alpha"]);
			// what a program copies itself arrives as it is, trailing space and newline included
			expect(seen.result.loads).toEqual(LOADED);
			// copy mode ended under a double click: no copy, and (below) no `mode-keys` left on the window
			expect(seen.result.left).toEqual([]);
			checkMarks(seen);
			// scroll mode keeps its keys: Escape, q and PageUp as before, and the option is back
			expect(seen.modes).toEqual({
				"before escape": "1 emacs",
				"after escape": "0 emacs",
				"before q": "1 emacs",
				"after q": "0 emacs",
				"after page up": "1 emacs",
			});
			expect(seen.windowModeKeys).toBe("");
		}, 1_200_000);

		it("does the same on a server that runs since before these settings, without a restart", async () => {
			const seen = await selections(`${copy}/old.conf`, "all", () => {
				expect(bound()).not.toContain("User990");
			});
			expect(bound()).toMatch(/User990 .*pipe-and-cancel/);
			expect(seen.result.normal).toEqual(expected);
			expect(seen.result.scrolled).toEqual(some(SCROLLED));
			expect(seen.result.keyboard).toEqual(["alpha"]);
			expect(seen.result.loads).toEqual(LOADED);
			expect(seen.result.left).toEqual([]);
			expect(seen.windowModeKeys).toBe("");
			checkMarks(seen);
		}, 1_200_000);

		it("copies the same with vi keys in copy mode (EDITOR=vim)", async () => {
			const seen = await selections(conf, "some", () => {
				expect(tmux("set", "-g", "mode-keys", "vi").status).toBe(0);
			});
			expect(seen.result.normal).toEqual(some(SCROLLED));
			checkMarks(seen);
			expect(seen.windowModeKeys).toBe("");
		}, 1_200_000);

		it("leaves a window its own emacs keys where the server's are vi", async () => {
			const seen = await selections(conf, "some", () => {
				expect(tmux("set", "-g", "mode-keys", "vi").status).toBe(0);
				// the server has one session, with one window
				expect(tmux("set", "-w", "mode-keys", "emacs").status).toBe(0);
			});
			expect(seen.result.normal).toEqual(some(SCROLLED));
			expect(seen.windowModeKeys).toBe("mode-keys emacs");
		}, 1_200_000);
	});
});
