import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// The terminal WebSocket against the real driver on the dev target. The server (createApp from the installed release,
// real driver, in-memory database) and `ws` clients run inside the container as the neo user
// (tests/integration-real/terminal-ws-scenario.mjs); this file installs the release, runs the scenario and looks at tmux
// from the outside, as the login user.

const remote = `/var/tmp/neo-terminal-ws-test-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const NODE = "/opt/neo/node/bin/node";

const tmux = (...args: string[]) => run(["tmux", "-L", "neo", ...args], "user");
const flags = (id: string) =>
	tmux("list-clients", "-t", `=neo-${id}`, "-F", "#{client_readonly}")
		.out.trim()
		.split("\n")
		.filter(Boolean)
		.sort();

/** The tmux clients (read-only flags) each checkpoint should show: a controller and a mirror, or none, or the session is gone. */
const WANT: Record<string, string[]> = {
	"both-attached": ["0", "1"],
	"after-takeover": ["0", "1"],
	dropped: [],
	killed: [],
};

interface Scenario {
	result: Record<string, unknown>;
	checkpoints: string[];
}

/** Runs the scenario script as neo; `onCheckpoint` runs while it waits at a checkpoint. */
function scenario(
	onCheckpoint: (name: string, detail: string) => void,
): Promise<Scenario> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"docker",
			["exec", "-i", container, "runuser", "-u", "neo", "--", NODE, SCRIPT],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		const checkpoints: string[] = [];
		let buffer = "";
		let err = "";
		let result: Record<string, unknown> | undefined;
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`scenario timed out\n${buffer}\n${err}`));
		}, 240_000);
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

describe.skipIf(skipRealHost)("terminal websocket on the dev target", () => {
	let work = "";
	let id = "";
	let first: Scenario;
	const seen: Record<string, unknown> = {};

	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "neo-terminal-ws-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		execFileSync("docker", [
			"cp",
			join(root, "tests", "integration-real", "terminal-ws-scenario.mjs"),
			`${container}:${SCRIPT}`,
		]);
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		tmux("kill-server");

		first = await scenario((name, detail) => {
			id = detail;
			// tmux's view from outside, while the scenario waits.
			// A closed ssh client takes a moment to leave tmux's list, so wait for the expected picture (or give up).
			const want = WANT[name] ?? [];
			let got = flags(detail);
			for (let tries = 0; tries < 20 && got.join() !== want.join(); tries++) {
				execFileSync("sleep", ["0.5"]);
				got = flags(detail);
			}
			seen[name] = {
				flags: got,
				exists: tmux("has-session", "-t", `=neo-${detail}`).status === 0,
			};
		});
	}, 60 * 60_000);

	afterAll(() => {
		rmSync(work, { recursive: true, force: true });
		tmux("kill-server");
		run(["rm", "-rf", remote]);
		removeNeo();
	});

	it("a controller gets a hello, types and sees the output", () => {
		const r = first.result;
		expect(r.hello).toEqual({ role: "controller", gapMs: null, sessionId: id });
		expect(r.sawTyped).toBe(true);
	});

	it("a mirror sees the output, its input is dropped, and tmux has it read-only", () => {
		const r = first.result;
		expect(r.mirrorRole).toBe("mirror");
		expect(r.mirrorSaw).toBe(true);
		expect(r.mirrorInputAppears).toBe(false);
		expect(seen["both-attached"]).toEqual({
			flags: ["0", "1"],
			exists: true,
		});
	});

	it("takeover swaps the roles, tells the old controller, and re-attaches the tmux clients", () => {
		const r = first.result;
		expect(r).toMatchObject({
			takeoverRole: "controller",
			demotedRole: "mirror",
			movedTo: true,
			newControllerTyped: true,
			oldSawNewOutput: true,
			oldInputAppears: false,
		});
		expect(seen["after-takeover"]).toEqual({ flags: ["0", "1"], exists: true });
	});

	it("a dropped socket leaves the session running, and a reconnect repaints it", () => {
		const r = first.result;
		expect(seen.dropped).toEqual({ flags: [], exists: true });
		expect(r.reconnectHello).toEqual({ role: "controller", gapMs: "number" });
		expect(r.reconnectSaw).toBe(true);
		// tmux repaints the whole screen on attach, and twice (once more when it has the terminal's answers), over the same
		// cells; the server adds no replay of its own on top.
		expect(r.reconnectCount).toBeGreaterThanOrEqual(1);
		expect(r.reconnectCount).toBeLessThanOrEqual(2);
		expect(r.reconnectTyped).toBe(true);
	});

	it("history keeps the colours", () => {
		expect(first.result.historyAnsi).toBe(true);
	});

	it("refuses plain HTTP from the LAN, accepts Tailscale, and a revoked session closes with 4401", () => {
		const r = first.result;
		expect(r.lanClose).toBe(4403);
		expect(r.tailscaleHello).toBe(true);
		expect(r.revokedClose).toBe(4401);
	});

	it("killing the session closes the sockets with 4410 and ends the tmux session", () => {
		const r = first.result;
		expect(r.killedClose).toBe(4410);
		// the owner ended it: no row stays, and neod knows why
		expect(r.listedAfterKill).toBe(false);
		expect(r.goneBy).toBe("ended by the owner");
		expect(seen.killed).toMatchObject({ exists: false });
		expect(first.checkpoints).toEqual([
			"both-attached",
			"after-takeover",
			"dropped",
			"killed",
		]);
	});

	it("opens the identity once per ssh invocation and removes the files", () => {
		const identity = first.result.identity as {
			opened: number;
			disposed: number;
			dirsRemoved: boolean;
		};
		expect(identity.opened).toBeGreaterThan(5);
		expect(identity.disposed).toBe(identity.opened);
		expect(identity.dirsRemoved).toBe(true);
	});
});
