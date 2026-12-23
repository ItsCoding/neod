import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
		}, 180_000);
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
});
