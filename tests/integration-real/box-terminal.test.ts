import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	ok,
	releaseTarball,
	removeGateway,
	removeNeo,
	root,
	run,
	runAsync,
	skipRealHost,
} from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	startSecond,
	stopSecond,
} from "./second-target.js";
import { Api, waitFor } from "./vm-api.js";

// The terminal on box 2, on real hosts: the main dev-target container is box 1 (the panel), the second one is box 2, added the way the
// owner does it. A shell on box 2 goes over real ssh with the terminal key box 1 made for it and the host key it pinned, into box 2's own
// tmux, as box 2's login user. Covers: the key line the installer wrote, a session over tRPC and the WebSocket, a session that survives
// a dropped socket and a restart of sshd, the switch (off closes the open terminal, takes the key line out of terminal.keys so that box
// 2's sshd itself refuses the key, and leaves the connection of the panel alone; on puts it back), a host key that is not the pinned one,
// and removing a box whose terminal is off (the key kept aside goes too).
// Needs room like box-adopt.test.ts (about 20 GB free in the Docker VM): each run builds a release and installs two hosts.

const remote = "/var/tmp/neo-box-terminal-test";
const CLIENT = `${remote}/client.mjs`;
const KEY_SCRIPT = `${remote}/box-terminal-key.mjs`;
const NODE = "/opt/neo/node/bin/node";
const PASSWORD = "an owner password for the test";
// --no-docker: Docker on a box is worker-docker.test.ts; here it would only add its download to the run.
const FLAGS = "--allow-tcg --skip-bridge --no-tailscale --no-docker";
const PANEL_FLAGS = [
	"--no-docker",
	"--no-tailscale",
	"--skip-gateway",
	"--no-nas",
	"--no-cloudflared",
	"--no-netflows",
];
const KEY_FILE = "/var/tmp/box-terminal-test.key";
const HOST_KEYS = "/var/tmp/box-terminal-test-hostkeys";
const ORIGIN = "http://localhost:8080";
const DESKTOP = {
	id: "11111111-1111-4111-8111-111111111111",
	label: "Desktop",
	kind: "desktop",
};
/** The close code of a socket whose device was let go (TERMINAL_CLOSE.DETACHED). */
const DETACHED = 4408;

interface BoxView {
	id: string;
	name: string;
	link: string;
	terminalEnabled: boolean;
}
interface Target {
	id: string;
	kind: string;
	label: string;
	state?: string;
}
interface Session {
	id: string;
	target: string;
	state: string;
	user: string;
}
interface ClientResult {
	opened: boolean;
	closeCode: number;
	hello: { role: string; sessionId: string } | null;
	expected: boolean[];
	text: string;
}

describe.skipIf(skipRealHost)("the terminal on box 2", () => {
	let work = "";
	let box1Address = "";
	let id = "";
	let loginUser = "";
	let box2Host = "";
	let sessionId = "";
	const api = new Api();

	const boxes = () => api.query<BoxView[]>("boxes.list");
	const box = () => boxes().find((b) => b.id === id);
	const targets = () => api.query<Target[]>("terminal.targets.list");
	const sessions = () => api.query<Session[]>("terminal.sessions.list");
	const confirmed = <T>(path: string, body: unknown): T => {
		api.do("auth.confirm", { password: PASSWORD });
		return api.do<T>(path, body);
	};
	const keysText = () => runSecond(["cat", "/etc/neo/ssh/terminal.keys"]).out;
	const keyLines = () =>
		keysText()
			.split("\n")
			.filter((l) => l.includes("ssh-ed25519"));
	const stashLines = () =>
		runSecond(["bash", "-c", "cat /etc/neo/ssh/terminal.keys.off 2>/dev/null"])
			.out.split("\n")
			.filter((l) => l.includes("ssh-ed25519"));
	/** The sessions of box 2's own tmux, as its login user sees them. */
	const tmuxOnBox2 = (...args: string[]) =>
		runSecond(["tmux", "-L", "neo", ...args], { user: loginUser });
	const hasSessionOnBox2 = (sid: string) =>
		tmuxOnBox2("has-session", "-t", `=neo-${sid}`).status === 0;

	const clientOptions = (
		sid: string,
		steps: Array<Record<string, unknown>>,
		end: "close" | "terminate" = "close",
	) =>
		JSON.stringify({
			url: `ws://127.0.0.1:8080/ws/terminal/${sid}?device=${DESKTOP.id}&label=${DESKTOP.label}&kind=${DESKTOP.kind}&mode=controller&cols=100&rows=30`,
			origin: ORIGIN,
			cookie: api.cookie,
			steps,
			end,
		});
	const parse = (r: { status: number; out: string; err: string }) => {
		expect(r.status, r.err).toBe(0);
		return JSON.parse(r.out.trim().split("\n").pop() ?? "{}") as ClientResult;
	};
	const connect = (
		sid: string,
		steps: Array<Record<string, unknown>>,
		end: "close" | "terminate" = "close",
	) => parse(run([NODE, CLIENT, clientOptions(sid, steps, end)]));

	/** ssh from box 1 to box 2 with a key of the panel (written to a file for the length of the call, as root, 0600). */
	const sshWith = (secret: string, user: string) => {
		const made = run([
			"bash",
			"-c",
			`umask 077 && runuser -u neo -- ${NODE} ${KEY_SCRIPT} ${secret} > ${KEY_FILE}`,
		]);
		expect(made.status, made.err).toBe(0);
		try {
			return run([
				"ssh",
				"-i",
				KEY_FILE,
				"-o",
				"IdentitiesOnly=yes",
				"-o",
				"BatchMode=yes",
				"-o",
				"StrictHostKeyChecking=no",
				"-o",
				"UserKnownHostsFile=/dev/null",
				"-o",
				"LogLevel=ERROR",
				"-o",
				"ConnectTimeout=10",
				`${user}@${addressOf(SECOND_NAME)}`,
				"echo",
				"it-worked",
			]);
		} finally {
			run(["rm", "-f", KEY_FILE]);
		}
	};

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-box-terminal-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		stopSecond();
		startSecond();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		// a gateway or cloudflared that an earlier file of the shard left installed (the uninstaller keeps them by design) fails the
		// verify.sh of a panel installed without them
		removeGateway();
		for (const [file, to] of [
			["terminal-ws-client.mjs", CLIENT],
			["box-terminal-key.mjs", KEY_SCRIPT],
		] as const)
			execFileSync("docker", [
				"cp",
				join(root, "tests", "integration-real", file),
				`${container}:${to}`,
			]);
		box1Address = addressOf(container);
	}, 60 * 60_000);

	afterAll(() => {
		run(["rm", "-f", KEY_FILE]);
		run([
			"bash",
			`${remote}/a/neo/install/uninstall.sh`,
			"--purge-data",
			"--yes",
		]);
		removeNeo();
		run(["rm", "-rf", remote, HOST_KEYS]);
		stopSecond();
		rmSync(work, { recursive: true, force: true });
	}, 600_000);

	it(
		"box 1 is a panel and box 2 a box added with the owner's command",
		async () => {
			const r = run(
				[
					"bash",
					`${remote}/a/neo/install/install.sh`,
					"--yes",
					"--allow-tcg",
					"--skip-bridge",
					...PANEL_FLAGS,
				],
				undefined,
				1_800_000,
			);
			expect(r.status, r.err + r.out).toBe(0);
			api.signIn(r.out, PASSWORD);
			await api.waitHealthy();
			const started = confirmed<{ id: string; command: string }>(
				"boxes.addStart",
				{ name: "box-2", color: "teal" },
			);
			id = started.id;
			const setup = runSecond(
				[
					"bash",
					"-c",
					`cd /var/tmp && rm -f neo-setup.sh && ${started.command} ${FLAGS}`,
				],
				{ timeoutMs: 2_400_000 },
			);
			expect(setup.status, setup.err + setup.out).toBe(0);
			await waitFor(
				"the box to be online",
				() => box()?.link === "online",
				60_000,
			);
			loginUser = /^NEO_LOGIN_USER=(.*)$/m.exec(
				runSecond(["cat", "/etc/neo/neo.env"]).out,
			)?.[1] as string;
			expect(loginUser).toBeTruthy();
			box2Host = runSecond(["hostname"]).out.trim();
			expect(box()).toMatchObject({ terminalEnabled: true });
		},
		45 * 60_000,
	);

	it("box 2 has box 1's terminal key for its login user, from box 1 only, with the restricted options", () => {
		const lines = keyLines();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(
			new RegExp(
				`^restrict,pty,port-forwarding,from="${box1Address.replaceAll(".", "\\.")}" ssh-ed25519 [A-Za-z0-9+/]+=* neo-box-terminal$`,
			),
		);
		// root's file, and the agent (neo) cannot write it
		const mode = runSecond([
			"stat",
			"-c",
			"%a %U:%G",
			"/etc/neo/ssh/terminal.keys",
		]);
		expect(mode.out.trim()).toBe("644 root:root");
		expect(
			runSecond(["bash", "-c", "test -w /etc/neo/ssh/terminal.keys"], {
				user: "neo",
			}).status,
		).not.toBe(0);
		expect(runSecond(["ls", "/etc/neo/ssh"]).out.trim().split("\n")).toEqual([
			"agent.keys",
			"terminal.keys",
		]);
	});

	it("box 2 is a terminal target, and a session made over tRPC runs in its own tmux as its login user", () => {
		expect(targets().find((t) => t.id === id)).toMatchObject({
			kind: "box",
			label: "box-2",
			state: "available",
		});
		const created = api.do<Session>("terminal.sessions.create", {
			target: id,
			cwd: `/home/${loginUser}`,
		});
		sessionId = created.id;
		expect(created).toMatchObject({
			target: id,
			state: "running",
			user: loginUser,
		});
		expect(hasSessionOnBox2(sessionId)).toBe(true);
		// not in box 1's tmux
		expect(
			run(
				["tmux", "-L", "neo", "has-session", "-t", `=neo-${sessionId}`],
				loginUser,
			).status,
		).not.toBe(0);
	}, 120_000);

	it("typing over the WebSocket runs on box 2", () => {
		const r = connect(sessionId, [
			{ send: "echo on-$(hostname)-$((20+22))\r" },
			{ expect: `on-${box2Host}-42` },
		]);
		expect(r.hello).toMatchObject({ role: "controller", sessionId });
		expect(r.expected).toEqual([true]);
	}, 120_000);

	it("the session survives a dropped socket and a restart of sshd, and a new socket repaints it", async () => {
		const dropped = connect(
			sessionId,
			// the sum is what proves the line ran in the shell on box 2: the typed text alone also comes back as the local echo of the pty
			[{ send: "echo before-drop-$((20+22))\r" }, { expect: "before-drop-42" }],
			"terminate",
		);
		expect(dropped.expected).toEqual([true]);
		expect(hasSessionOnBox2(sessionId)).toBe(true);
		// every ssh session of box 2 ends, the control connection of the panel too; tmux is not sshd's child
		const restarted = runSecond(["systemctl", "restart", "ssh.service"]);
		expect(restarted.status, restarted.err).toBe(0);
		expect(hasSessionOnBox2(sessionId)).toBe(true);
		await waitFor(
			"the box to be online again",
			() => box()?.link === "online",
			120_000,
		);
		const again = connect(sessionId, [
			{ expect: "before-drop-42" },
			{ send: "echo after-restart-$((1+1))\r" },
			{ expect: "after-restart-2" },
		]);
		expect(
			again.expected,
			JSON.stringify({
				opened: again.opened,
				closeCode: again.closeCode,
				hello: again.hello,
				text: again.text.slice(-1500),
			}),
		).toEqual([true, true]);
		expect(sessions().find((s) => s.id === sessionId)?.state).toBe("running");
	}, 300_000);

	it("the terminal key opens a shell for the login user, and the control key does not", () => {
		const terminal = sshWith(`box/${id}/terminal`, loginUser);
		expect(terminal.status, terminal.err).toBe(0);
		expect(terminal.out).toContain("it-worked");
		// the key of the agent opens the agent for neo only, and no shell for the login user
		const control = sshWith(`box/${id}/ssh`, loginUser);
		expect(control.status).not.toBe(0);
		expect(control.out).not.toContain("it-worked");
	}, 120_000);

	it("a host key that is not the pinned one is refused, for the terminal as for the connection", async () => {
		// the real host keys, kept to put them back
		runSecond([
			"bash",
			"-c",
			`rm -rf ${HOST_KEYS} && mkdir ${HOST_KEYS} && cp -a /etc/ssh/ssh_host_* ${HOST_KEYS}/`,
		]);
		try {
			runSecond(["bash", "-c", "rm -f /etc/ssh/ssh_host_* && ssh-keygen -A"]);
			// a reload keeps the sessions that are open (the control connection stays), new connections see the new key
			expect(runSecond(["systemctl", "reload", "ssh.service"]).status).toBe(0);
			const answer = api.mutate("terminal.sessions.create", { target: id });
			expect(answer.error?.message).toMatch(/host key|pinned/i);
			expect(answer.error?.message).not.toContain("PRIVATE KEY");
			// nothing on box 2 was touched by the attempt
			expect(
				runSecond(["bash", "-c", "ls /etc/neo/ssh"])
					.out.trim()
					.split("\n")
					.sort(),
			).toEqual(["agent.keys", "terminal.keys"]);
		} finally {
			runSecond([
				"bash",
				"-c",
				`rm -f /etc/ssh/ssh_host_* && cp -a ${HOST_KEYS}/ssh_host_* /etc/ssh/ && systemctl reload ssh.service`,
			]);
		}
		// with the right key back, the terminal works again
		const created = api.do<Session>("terminal.sessions.create", { target: id });
		expect(created.state).toBe("running");
		api.do("terminal.sessions.kill", { id: created.id });
	}, 300_000);

	it("switching the terminal off closes the open terminal, takes the key line out of terminal.keys, and leaves the connection alone", async () => {
		const before = keyLines()[0] as string;
		// a socket that stays open while the switch is used
		const open = runAsync(
			[
				NODE,
				CLIENT,
				clientOptions(sessionId, [
					{ send: "echo up-$((3+4))\r" },
					{ expect: "up-7" },
					{ wait: 25_000 },
				]),
			],
			undefined,
			120_000,
		);
		await waitFor(
			"the terminal to be attached",
			() =>
				(
					sessions().find((s) => s.id === sessionId) as
						| (Session & { controller: unknown })
						| undefined
				)?.controller,
			30_000,
		);
		const result = confirmed<{ applied: boolean }>("boxes.setTerminal", {
			id,
			enabled: false,
		});
		expect(result).toEqual({ applied: true });
		const closed = parse(await open);
		expect(closed.expected[0]).toBe(true);
		expect(closed.closeCode).toBe(DETACHED);

		// box 2's own files: no key line where sshd reads, the line kept aside where it does not
		expect(keyLines()).toEqual([]);
		expect(stashLines()).toEqual([before]);
		expect(
			runSecond([
				"stat",
				"-c",
				"%a %U",
				"/etc/neo/ssh/terminal.keys.off",
			]).out.trim(),
		).toBe("600 root");
		// box 2's sshd refuses the terminal key itself (not only box 1 declining to use it)
		const refused = sshWith(`box/${id}/terminal`, loginUser);
		expect(refused.status).not.toBe(0);
		expect(refused.out).not.toContain("it-worked");
		// box 1's side: not a target, no new session, the connection and the session list are as they were
		expect(box()).toMatchObject({ link: "online", terminalEnabled: false });
		expect(targets().some((t) => t.id === id)).toBe(false);
		expect(
			api.mutate("terminal.sessions.create", { target: id }).error,
		).toBeDefined();
		expect(sessions().find((s) => s.id === sessionId)?.state).toBe("running");
		expect(hasSessionOnBox2(sessionId)).toBe(true);
		// control works: an operation of the agent that needs the connection
		expect(box()?.link).toBe("online");
	}, 300_000);

	it("switching it on puts the line back, and the old session is there again", async () => {
		const result = confirmed<{ applied: boolean }>("boxes.setTerminal", {
			id,
			enabled: true,
		});
		expect(result).toEqual({ applied: true });
		expect(keyLines()).toHaveLength(1);
		expect(stashLines()).toEqual([]);
		const worked = sshWith(`box/${id}/terminal`, loginUser);
		expect(worked.status, worked.err).toBe(0);
		expect(targets().find((t) => t.id === id)).toMatchObject({
			state: "available",
		});
		const again = connect(sessionId, [
			{ expect: "after-restart-2" },
			{ send: "echo back-$((5+5))\r" },
			{ expect: "back-10" },
		]);
		expect(again.expected).toEqual([true, true]);
	}, 300_000);

	it("removing a box whose terminal is off deletes the key kept aside too", () => {
		confirmed("boxes.setTerminal", { id, enabled: false });
		expect(stashLines()).toHaveLength(1);
		const done = confirmed<{ released: boolean }>("boxes.remove", {
			id,
			forget: false,
		});
		expect(done).toEqual({ released: true });
		expect(runSecond(["bash", "-c", "ls /etc/neo/ssh"]).out.trim()).toBe("");
		expect(boxes().map((b) => b.id)).toEqual(["local"]);
		expect(targets().some((t) => t.kind === "box")).toBe(false);
		// its sessions end for the panel (they are gone with the box), and they were not killed on box 2 by the panel
		expect(sessions().find((s) => s.id === sessionId)?.state).toBe("ended");
		expect(hasSessionOnBox2(sessionId)).toBe(true);
	}, 120_000);
});
