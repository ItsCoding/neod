import { execFileSync, spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { container, ok, root, run, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import {
	addressOf,
	copyNodeToSecond,
	runSecond,
	SECOND_NAME,
	startSecond,
	stopSecond,
} from "./second-target.js";

// 2b.6 on a real host: neo opens terminals in a machine over ssh. The machine is the second dev-target container
// (sshd with password login for one account, tmux); the machine list is stubbed because the container has no VMs, the
// rest is the installed release's own code: enrolment with a password over ssh under a pty, the restricted
// authorized_keys line, host key pinning by alias, tmux on the other side, the websocket, and what happens when the
// machine's host key changes (tests/integration-real/vm-terminal-scenario.mjs runs as the neo user in the main container).
// The machine's files are opened the same way, by its UUID and with no terminal session.
// Not verified here: a real VM (cloud images, its own sshd, DHCP addresses changing), a guest without tmux.

const remote = `/var/tmp/neo-vm-terminal-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const NODE = "/opt/neo/node/bin/node";
const ACCOUNT = "vmuser";
const ACCOUNT_PASSWORD = "a vm account password 42";
const FEATURES = ["home", "machines", "terminal", "terminal.vms", "settings"];

interface Scenario {
	result: Record<string, any>;
	checkpoints: string[];
}

/** Runs the scenario as neo; `onCheckpoint` runs while it waits at a checkpoint. */
function scenario(
	args: string[],
	onCheckpoint: (name: string, detail: string) => void,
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
		}, 480_000);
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

const vmAsAccount = (script: string) =>
	runSecond(["bash", "-c", script], { user: ACCOUNT });

/** Everything in the machine's home folder and `/tmp` that belongs to the account neod signs in as. */
const ownedByAccount = () =>
	runSecond([
		"bash",
		"-c",
		`find /home/${ACCOUNT} /tmp -xdev -user ${ACCOUNT} | sort`,
	]).out;

describe.skipIf(skipRealHost)("terminal in a machine on the dev target", () => {
	let host: NeoHost | undefined;
	let first: Scenario;
	const seen: Record<string, any> = {};

	beforeAll(async () => {
		host = await installNeo(remote, FEATURES);
		startSecond();
		// The "machine": an account with a password, and sshd allowing passwords (the drop-in sorts before the image's own).
		runSecond(["useradd", "--create-home", "--shell", "/bin/bash", ACCOUNT]);
		runSecond(["chpasswd"], { input: `${ACCOUNT}:${ACCOUNT_PASSWORD}\n` });
		// A sudo account that needs its password (the image's own admin has NOPASSWD): tmux is installed through it.
		runSecond(["usermod", "-aG", "sudo", ACCOUNT]);
		runSecond(["tee", "/etc/ssh/sshd_config.d/00-vm-password.conf"], {
			input: "PasswordAuthentication yes\nKbdInteractiveAuthentication yes\n",
		});
		runSecond(["systemctl", "reload", "ssh"]);
		execFileSync("docker", [
			"cp",
			`${root}/tests/integration-real/vm-terminal-scenario.mjs`,
			`${container}:${SCRIPT}`,
		]);
		ok(["chmod", "644", SCRIPT]);
		const address = addressOf(SECOND_NAME);
		first = await scenario(
			[address, SECOND_NAME, ACCOUNT, ACCOUNT_PASSWORD],
			(name, detail) => {
				if (name === "wrong-password") {
					seen[name] = {
						sshDir: vmAsAccount("ls -A ~/.ssh 2>/dev/null || true").out.trim(),
					};
				} else if (name === "enrolled") {
					seen[name] = {
						authorizedKeys: vmAsAccount("cat ~/.ssh/authorized_keys").out,
						sshMode: vmAsAccount("stat -c %a ~/.ssh ~/.ssh/authorized_keys")
							.out.trim()
							.split("\n"),
						tmuxConf: vmAsAccount("cat ~/.config/neo/tmux.conf").out,
						neoAddress: address,
						neoClient: addressOf(container),
					};
				} else if (name === "remove-tmux") {
					const removed = runSecond(["apt-get", "remove", "-y", "tmux"], {
						timeoutMs: 300_000,
					});
					seen[name] = {
						removed: removed.status,
						binary: vmAsAccount("command -v tmux || echo gone").out.trim(),
					};
				} else if (name === "tmux-installed") {
					seen[name] = {
						binary: vmAsAccount("command -v tmux || echo gone").out.trim(),
						processes: runSecond([
							"bash",
							"-c",
							"ps -eo comm= | grep -cE '^(apt-get|dpkg|sudo)$' || true",
						]).out.trim(),
					};
				} else if (name === "old-key-line") {
					// A listener on the socket the VS Code server would use, and the key line of an older release.
					runSecond(["apt-get", "install", "-y", "socat"], {
						timeoutMs: 300_000,
					});
					// The reply reads the request head first: an answer sent by a process that is gone before the request arrives
					// ends in a reset on a slow machine (curl: "Empty reply from server"), as on a runner without KVM.
					runSecond(["tee", "/tmp/reply.sh"], {
						input: [
							"#!/bin/sh",
							'while IFS= read -r l; do l=$(printf %s "$l" | tr -d \'\\r\'); [ -z "$l" ] && break; done',
							'printf \'HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\nContent-Length: 18\\r\\nConnection: close\\r\\n\\r\\n{"status":"alive"}\'',
							"",
						].join("\n"),
					});
					runSecond(["chmod", "755", "/tmp/reply.sh"]);
					vmAsAccount(
						"mkdir -p ~/.local/share/neo/code-server-run && chmod 700 ~/.local/share/neo/code-server-run",
					);
					vmAsAccount(
						"setsid nohup socat -d -d UNIX-LISTEN:$HOME/.local/share/neo/code-server-run/s,fork,mode=600 EXEC:'sh /tmp/reply.sh' </dev/null >/dev/null 2>$HOME/socat.log &",
					);
					vmAsAccount("sed -i 's/,port-forwarding / /' ~/.ssh/authorized_keys");
					seen[name] = {
						authorizedKeys: vmAsAccount("cat ~/.ssh/authorized_keys").out,
					};
				} else if (name === "key-line-upgraded") {
					seen[name] = {
						authorizedKeys: vmAsAccount("cat ~/.ssh/authorized_keys").out,
						sshMode: vmAsAccount("stat -c %a ~/.ssh ~/.ssh/authorized_keys")
							.out.trim()
							.split("\n"),
						// for the message of a failed forward: is the listener up in the machine, and does it answer there?
						listener: vmAsAccount(
							"command -v socat; pgrep -a socat; ls -l ~/.local/share/neo/code-server-run; curl -sS --max-time 5 --unix-socket ~/.local/share/neo/code-server-run/s http://x/healthz; echo curl-rc=$?; ls -l /tmp/reply.sh; printf 'GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n' | sh /tmp/reply.sh; echo reply-rc=$?; tail -n 20 ~/socat.log",
						),
					};
				} else if (name === "session") {
					seen[name] = {
						inMachine: vmAsAccount(
							"tmux -L neo list-sessions -F '#{session_name}'",
						).out,
						onHost: run(
							["tmux", "-L", "neo", "list-sessions", "-F", "#{session_name}"],
							"user",
						).out,
						id: detail,
					};
				} else if (name === "pasted") {
					seen[name] = { content: vmAsAccount(`cat '${detail}'`).out };
				} else if (name === "files-start") {
					runSecond(["rm", "-f", "/usr/local/bin/node"]);
					seen[name] = { owned: ownedByAccount() };
				} else if (name === "files-node") {
					copyNodeToSecond();
				} else if (name === "files-uploaded") {
					seen[name] = {
						sum: vmAsAccount("sha256sum ~/big.bin").out.split(" ")[0],
						note: vmAsAccount("cat ~/from-neod.txt").out,
					};
					runSecond([
						"bash",
						"-c",
						"umask 077 && echo of root > /etc/files-root-only.txt",
					]);
				} else if (name === "files-done") {
					seen[name] = { owned: ownedByAccount() };
				} else if (name === "sshd-stop") {
					runSecond([
						"bash",
						"-c",
						"systemctl stop ssh.socket 2>/dev/null; systemctl stop ssh",
					]);
				} else if (name === "sshd-start") {
					runSecond(["systemctl", "start", "ssh"]);
				} else if (name === "restarted") {
					seen[name] = {
						inMachine: vmAsAccount(
							"tmux -L neo list-sessions -F '#{session_name}'",
						).out,
					};
				} else if (name === "hostkey-changed") {
					seen[name] = {
						stillThere: vmAsAccount(
							"tmux -L neo list-sessions -F '#{session_name}'",
						).out,
					};
				}
				if (name === "restarted") {
					// The machine gets new host keys (a rebuilt VM, or someone in the middle).
					runSecond([
						"bash",
						"-c",
						"rm -f /etc/ssh/ssh_host_* && ssh-keygen -A && systemctl restart ssh",
					]);
				}
			},
		);
	}, 60 * 60_000);

	afterAll(() => {
		vmAsAccount("tmux -L neo kill-server");
		run(["tmux", "-L", "neo", "kill-server"], "user");
		if (host) removeNeoHost(host);
		stopSecond();
	}, 600_000);

	it("the machine is not a target and has no access before the enrolment", () => {
		const r = first.result;
		expect(r.targetsBefore).toEqual(["host"]);
		expect(r.statusBefore).toEqual({ enrolled: false, user: null, tmux: null });
	});

	it("a wrong password is refused as such and leaves nothing in the machine or in neo", () => {
		const r = first.result;
		expect(r.wrong).toMatchObject({
			code: "INVALID",
			message: "Wrong user or password",
		});
		expect(r.statusAfterWrong.enrolled).toBe(false);
		expect(seen["wrong-password"].sshDir).toBe("");
	});

	it("the enrolment installs exactly one restricted key line and neo's tmux settings, and pins the host key", () => {
		const r = first.result;
		expect(r.enrolled).toEqual({ enrolled: true, user: ACCOUNT, tmux: true });
		const e = seen.enrolled;
		const keys = String(e.authorizedKeys).trim().split("\n");
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatch(
			new RegExp(
				`^from="${e.neoClient.replaceAll(".", "\\.")}",restrict,pty,port-forwarding ssh-ed25519 \\S+ .*neo-terminal$`,
			),
		);
		expect(e.sshMode).toEqual(["700", "600"]);
		expect(e.tmuxConf.length).toBeGreaterThan(0);
		// Host key trust is by alias, not by the (changing) address.
		const aliased = r.knownHosts.filter((k: { host: string }) =>
			k.host.startsWith("neo-vm-"),
		);
		expect(aliased).toHaveLength(1);
		expect(
			r.knownHosts.some((k: { host: string }) => k.host === e.neoAddress),
		).toBe(false);
	});

	it("the password is not kept, and the enrolment is audited without it", () => {
		const r = first.result;
		expect(r.passwordInDatabase).toBe(false);
		expect(r.audit).toEqual([
			expect.stringMatching(/^machine\.terminal\.enroll vmuser SHA256:/),
		]);
		expect(r.targetsAfter).toEqual(["host:", "dev-box:available"]);
	});

	it("a machine without tmux: the session command says so, neo remembers it across a restart, a wrong sudo password changes nothing", () => {
		const r = first.result;
		expect(seen["remove-tmux"]).toEqual({ removed: 0, binary: "gone" });
		expect(r.noTmuxCreate).toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("tmux is not installed"),
		});
		expect(r.statusAfterMissing).toEqual({
			enrolled: true,
			user: ACCOUNT,
			tmux: false,
		});
		// A new app on the same database (a restart of neo) still knows.
		expect(r.statusAfterRestart.tmux).toBe(false);
		expect(r.installWrong).toMatchObject({
			code: "INVALID",
			message: "Wrong password or no sudo rights",
		});
		expect(r.statusAfterWrongSudo.tmux).toBe(false);
	});

	it("tmux is installed in the machine through sudo with the account's password; neo keeps no password", () => {
		const r = first.result;
		expect(r.installed).toEqual({ enrolled: true, user: ACCOUNT, tmux: true });
		expect(seen["tmux-installed"].binary).toMatch(/\/tmux$/);
		expect(r.installAudit).toEqual([
			`machine.terminal.install-tmux ${ACCOUNT} failed (INVALID)`,
			`machine.terminal.install-tmux ${ACCOUNT} installed`,
		]);
		expect(r.passwordInDatabaseAfterInstall).toBe(false);
		// Nothing of the install keeps running as root in the machine afterwards.
		expect(seen["tmux-installed"].processes).toBe("0");
	});

	it("a key line of an older release (restrict,pty) refuses the unix forward; neo's upgrade makes it current in place and the forward then answers", () => {
		const r = first.result;
		const before = String(seen["old-key-line"].authorizedKeys).trim();
		expect(before).toMatch(/",restrict,pty ssh-ed25519 \S+ .*neo-terminal$/);
		expect(before).not.toContain("port-forwarding");
		// the old line: ssh binds the socket and sshd refuses every channel
		expect(r.forwardOldLine.status).not.toBe(200);
		expect(r.accessUpgrade).toBe("updated");
		const after = String(seen["key-line-upgraded"].authorizedKeys)
			.trim()
			.split("\n");
		expect(after).toHaveLength(1);
		expect(after[0]).toMatch(
			/^from="[0-9.]+",restrict,pty,port-forwarding ssh-ed25519 \S+ .*neo-terminal$/,
		);
		expect(seen["key-line-upgraded"].sshMode).toEqual(["700", "600"]);
		expect(
			r.forwardNewLine,
			JSON.stringify(seen["key-line-upgraded"].listener),
		).toEqual({
			status: 200,
			body: '{"status":"alive"}',
		});
		// a current line: nothing to do, one ssh exec
		expect(r.accessUpgradeAgain).toBe("unchanged");
	});

	it("a session on the machine runs there as that account, in the machine's own tmux", () => {
		const r = first.result;
		expect(r.created).toMatchObject({
			target: "dev-box",
			user: ACCOUNT,
			state: "running",
		});
		expect(r.hello).toBe(true);
		expect(r.ranInMachine).toBe(true);
		expect(r.ranAsAccount).toBe(true);
		const s = seen.session;
		expect(s.inMachine).toContain(`neo-${s.id}`);
		expect(s.onHost).not.toContain(s.id);
	});

	it("after neo restarts the session is still there and attaches again without a password", () => {
		const r = first.result;
		expect(r.afterRestartListed).toBe(true);
		expect(r.restartHello).toBe(true);
		expect(r.restartRepaint).toBe(true);
		expect(r.restartTyped).toBe(true);
		expect(r.history).toBe(true);
		expect(seen.restarted.inMachine).toContain(`neo-${seen.session.id}`);
	});

	it("a file pasted into the session lands in the machine", () => {
		const r = first.result;
		expect(r.paste).toMatchObject({ status: 200, ok: true });
		expect(seen.pasted.content).toBe("pasted into the machine\n");
	});

	it("the machine's files: no access, then no Node.js, then ready", () => {
		const r = first.result;
		expect(r.filesWithoutAccess).toMatchObject({ state: "setup" });
		expect(r.filesWithoutNode).toMatchObject({ state: "node", text: null });
		expect(r.filesReady).toMatchObject({
			state: "ready",
			user: ACCOUNT,
			address: seen.enrolled.neoAddress,
		});
	});

	it("by its UUID and with no session: list, save, upload 50 MB, delete; a root-only file is refused and nothing of neod is left", () => {
		const r = first.result;
		expect(r.filesList).toEqual(expect.arrayContaining([".ssh"]));
		expect(r.filesCreate).toEqual({ ok: true });
		expect(r.filesSave).toBe("saved");
		expect(seen["files-uploaded"].note).toBe("written by neod\n");
		expect(r.filesUpload).toMatchObject({
			status: 200,
			size: 50 * 1024 * 1024,
		});
		expect(seen["files-uploaded"].sum).toBe(r.filesSum);
		expect(r.filesRootOnly).toMatchObject({
			message: expect.stringContaining("Permission denied"),
		});
		expect(r.filesAudit).toEqual(
			expect.arrayContaining([
				"files.machine.open",
				"files.write",
				"files.upload",
				"files.delete",
			]),
		);
		expect(seen["files-done"].owned).toBe(seen["files-start"].owned);
	});

	it("the files of a machine with another host key or without sshd are not reached", () => {
		const r = first.result;
		expect(r.filesChangedKey).toMatchObject({
			state: "hostkey",
			text: expect.stringContaining("host key changed"),
		});
		expect(r.filesAfterChange).toBeDefined();
		expect(vmAsAccount("ls ~/must-not-exist 2>/dev/null").out).toBe("");
		// neod's words for the kind of failure, none of ssh's
		expect(r.filesStopped).toMatchObject({
			state: "unreachable",
			text: expect.stringMatching(/^Connection (refused|timed out)\. Check /),
		});
		expect(r.filesStopped.ms).toBeLessThan(15_000);
	});

	it("access that was removed refuses the next call about the machine's files", () => {
		expect(first.result.filesRemoved).toMatchObject({ code: "CONFLICT" });
	});

	it("a machine whose box is away keeps its session and its access across a restart of neo, and the same session is there when the box is back", () => {
		const r = first.result;
		expect(r.awayTarget).toEqual({
			state: "unreachable",
			away: "The other box",
		});
		expect(r.awaySession).toBe("running");
		expect(r.awayStatus).toMatchObject({ enrolled: true, user: ACCOUNT });
		expect(r.backTarget).toBe(true);
		expect(r.backHello).toBe(true);
		expect(r.backRepaint).toBe(true);
		expect(r.backTyped).toBe(true);
		expect(r.backSession).toBe("running");
	});

	it("a changed host key is refused, not trusted; the machine counts as unreachable and its sessions are kept", () => {
		const r = first.result;
		expect(r.hostKeyChanged).toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("host key changed"),
		});
		// The socket is closed by the server (ssh refuses the changed key); it is not left hanging.
		expect(typeof r.attachAfterChange.closeCode).toBe("number");
		expect(r.unreachable).toBe(true);
		expect(r.sessionKept).toBe("running");
		expect(r.knownHostsAfterChange).toBe(1);
		expect(seen["hostkey-changed"].stillThere).toContain(
			`neo-${seen.session.id}`,
		);
	});

	it("removing the access forgets the machine's host key and ends its sessions in neo's list, and leaves the machine alone", () => {
		const r = first.result;
		expect(r.removed).toEqual({ enrolled: false, user: null, tmux: null });
		expect(r.afterRemove).toMatchObject({
			knownHosts: 0,
			session: "ended",
			targets: ["host"],
		});
		expect(r.afterRemove.audit).toContain("machine.terminal.remove");
		// What neo put into the machine stays (documented): the key line, and the tmux session is not killed.
		expect(vmAsAccount("cat ~/.ssh/authorized_keys").out).toContain(
			"neo-terminal",
		);
	});

	it("the installed neo.service has the machine terminal wired in (no machine here, so nothing to enrol)", () => {
		const api = host?.api;
		if (!api) throw new Error("not installed");
		const answer = api.mutate("machines.terminal.enroll", {
			name: "nothing-here",
			user: "x",
			password: "y",
		});
		expect(answer.error?.data?.neoCode).toBe("NOT_FOUND");
		expect(
			api
				.query<Array<{ id: string }>>("terminal.targets.list")
				.map((t) => t.id),
		).toEqual(["host"]);
	});

	it("the checkpoints came in order", () => {
		expect(first.checkpoints).toEqual([
			"wrong-password",
			"enrolled",
			"remove-tmux",
			"tmux-installed",
			"old-key-line",
			"key-line-upgraded",
			"session",
			"pasted",
			"files-start",
			"files-node",
			"files-uploaded",
			"files-done",
			"restarted",
			"hostkey-changed",
			"sshd-stop",
			"sshd-start",
		]);
	});
});
