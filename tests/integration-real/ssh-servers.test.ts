import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";
import { ApprovalService } from "../../apps/server/src/claude-view/approval/service.js";
import { createClaudeBridge } from "../../apps/server/src/claude-view/bridge/services.js";
import { EventHub } from "../../apps/server/src/claude-view/events.js";
import {
	routeClaudeDriver,
	routeClaudeEvents,
} from "../../apps/server/src/claude-view/routed.js";
import {
	followListener,
	LISTENER_SCRIPT,
	listenerArgs,
} from "../../apps/server/src/claude-view/server-listener.js";
import { ClaudeServers } from "../../apps/server/src/claude-view/servers.js";
import { ClaudeViewService } from "../../apps/server/src/claude-view/service.js";
import { TmuxSender } from "../../apps/server/src/claude-view/tmux-sender.js";
import { runMigrations } from "../../apps/server/src/db/migrate.js";
import { openDb } from "../../apps/server/src/db/open.js";
import { FilesService } from "../../apps/server/src/files/service.js";
import { createSftpExecutor } from "../../apps/server/src/files/sftp-executor.js";
import type { SshServerRow } from "../../apps/server/src/ssh-servers/store.js";
import { VsCodeSwitches } from "../../apps/server/src/ssh-servers/vscode-switch.js";
import {
	ACCESS_SCRIPT,
	ENROL_SCRIPT,
} from "../../apps/server/src/vault/enrol.js";
import {
	CODE_SERVER_VERSION,
	pinFor,
} from "../../apps/server/src/vscode/pins.js";
import { PROBE_SCRIPT } from "../../apps/server/src/vscode/scripts.js";
import { VsCodeServers } from "../../apps/server/src/vscode/servers.js";
import { VsCodeService } from "../../apps/server/src/vscode/service.js";
import type { PtyAttachment } from "../../packages/host/src/ports.js";
import { createRealTerminal } from "../../packages/host/src/real/terminal.js";
import { createLoginGates } from "../../packages/host/src/remote/login-gate.js";
import { runSsh } from "../../packages/host/src/remote/run-ssh.js";
import {
	installServerKey,
	KEY_INSTALL_SCRIPT,
	KEY_REMOVE_SCRIPT,
	removeServerKey,
	setServerKeyForwarding,
	testServer,
} from "../../packages/host/src/remote/server-key-install.js";
import {
	makeServerSshFiles,
	probeServerHostKey,
	type ServerAuthReport,
	type ServerEndpoint,
	type ServerHop,
	serverSshArgs,
} from "../../packages/host/src/remote/server-ssh.js";
import {
	followerArgs,
	followerConfig,
} from "../../packages/host/src/remote/shared-ssh.js";
import { parseHostKey } from "../../packages/host/src/remote/ssh.js";
import { STUB } from "./claude-plugin-common.js";
import { prepareContainer, WORK } from "./claude-tmux-host.js";
import {
	container,
	releaseTarball,
	root,
	run,
	skipRealHost,
	sshPort,
} from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	SECOND_SSH_PORT,
	startSecond,
	stopSecond,
} from "./second-target.js";

// Saved ssh servers, S1a (packages/host): against real OpenSSH. The second dev-target container is "the saved server" (its sshd is
// published on 127.0.0.1), the main one is the jump host. The test process plays neod: it runs `ssh` itself, with the generated config.
// Covers: the host key probe (direct and through a jump host, design D6's claim that accept-new with every login method off records
// the key and then fails the login), the key setup with a password, the test (tmux and sftp), a session in tmux that outlives a
// detach and a new driver, a session kept in neod when tmux is gone, the sftp subsystem, a jump host, and a changed host key.
// The part that needs neod installed (the private key not readable by the login user under /run/neo) is S1b's.

const LOGIN_USER = process.env.NEO_DEV_TARGET_USER || "user";
const STATE = join(root, "install", "dev-target", ".state");
const ACCOUNT = "neodsrv";
const PASSWORD = "a password for the saved-server test";
const ID = "abcdefghij";
const TARGET = "srv-0a1b2c3d";
const COMMENT = "neod-srv-0a1b2c3d";

// the product's own runner: a saved password needs the environment it sets and the process it tells
const exec = runSsh;
// S1c: two different passwords, so that a log that shows one on the wrong server would be seen
const SAVED = "pw-PLANTED-7f3a9c";
const JUMP_SAVED = "pw-JUMP-PLANTED-41b2";
const JUMP_ACCOUNT = "neodjump";

const CLAUDE_SESSION = "11111111-1111-4111-8111-111111111111";
/** A stand-in for a running Claude Code: it writes the registry file, then runs neod's hook for each event name typed to it. */
const FAKE_SESSION = `mkdir -p "$HOME/.claude/sessions"
printf '{"pid":%s,"sessionId":"${CLAUDE_SESSION}","cwd":"%s","startedAt":1,"status":"idle"}' "$$" "$HOME" >"$HOME/.claude/sessions/$$.json"
echo fake-claude-up
while read -r event; do
	printf '{"session_id":"${CLAUDE_SESSION}","hook_event_name":"%s"}' "$event" | sh "$HOME/.config/neo/claude-marketplace/neo/hooks/neo-event.sh"
	echo "said-$event"
done
`;

/**
 * The same stand-in, for the approvals: each word typed to it is one permission dialog, asked through neod's decision hook as
 * Claude Code would; what the hook printed (nothing: Claude Code's own dialog) is kept in `approve-<n>.json`.
 */
const FAKE_ASKING_SESSION = `mkdir -p "$HOME/.claude/sessions"
printf '{"pid":%s,"sessionId":"${CLAUDE_SESSION}","cwd":"%s","startedAt":1,"status":"busy"}' "$$" "$HOME" >"$HOME/.claude/sessions/$$.json"
echo fake-claude-up
n=0
while read -r word; do
	n=$((n + 1))
	printf '{"session_id":"${CLAUDE_SESSION}","hook_event_name":"PermissionRequest","cwd":"%s","tool_name":"Bash","tool_use_id":"toolu_%s","tool_input":{"command":"npm test"}}' "$HOME" "$n" |
		sh "$HOME/.config/neo/claude-marketplace/neo/hooks/neo-approve.sh" >"$HOME/approve-$n.json"
	echo "asked-$n-done"
done
`;

/** Stands in for the downloaded code-server: listens on the socket it is given and answers the health look. */
const FAKE_CODE_SERVER = String.raw`#!/usr/bin/perl
use strict;
use warnings;
use IO::Socket::UNIX;
$SIG{PIPE} = "IGNORE";
my $path;
for my $i (0 .. $#ARGV) { $path = $ARGV[$i + 1] if $ARGV[$i] eq "--socket" }
umask 0177;
unlink $path;
my $server = IO::Socket::UNIX->new(Local => $path, Listen => 8) or die "listen: $!\n";
$| = 1;
print "HTTP server listening on $path\n";
while (my $client = $server->accept) {
	while (my $line = <$client>) { last if $line =~ /^\r?\n$/ }
	my $body = '{"status":"alive"}';
	print $client "HTTP/1.1 200 OK\r\nContent-Length: " . length($body) . "\r\nConnection: close\r\n\r\n$body";
	close $client;
}
`;

/** What a unix socket of this computer answers to the health look; "" when nothing does. */
const health = (socketPath: string): Promise<string> =>
	new Promise((resolve) => {
		const req = request(
			{ socketPath, path: "/healthz", timeout: 5000 },
			(res) => {
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => resolve(body));
			},
		);
		req.on("timeout", () => req.destroy());
		req.on("error", () => resolve(""));
		req.end();
	});

const keyOf = (pub: string): string => {
	const [type = "", blob = ""] = pub.trim().split(/\s+/);
	return `${type} ${blob}`;
};

describe.skipIf(skipRealHost)("saved ssh servers: ssh to a real sshd", () => {
	let work = "";
	let serverHostKey = "";
	let jump: ServerHop;
	let ownKey = "";
	let ownPublic = "";
	const loginKey = () => readFileSync(join(STATE, "id_ed25519"), "utf8");

	const endpoint = (over: Partial<ServerEndpoint> = {}): ServerEndpoint => ({
		address: "127.0.0.1",
		port: Number(SECOND_SSH_PORT),
		user: LOGIN_USER,
		signIn: { kind: "key", privateKey: loginKey() },
		hostKey: serverHostKey,
		...over,
	});

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-ssh-servers-test-"));
		startSecond();
		serverHostKey = keyOf(
			runSecond(["cat", "/etc/ssh/ssh_host_ed25519_key.pub"]).out,
		);
		jump = {
			address: "127.0.0.1",
			port: Number(sshPort),
			user: LOGIN_USER,
			signIn: { kind: "key", privateKey: loginKey() },
			hostKey: keyOf(run(["cat", "/etc/ssh/ssh_host_ed25519_key.pub"]).out),
		};
		// neod's own key for the account that takes a password
		execFileSync("ssh-keygen", [
			"-q",
			"-t",
			"ed25519",
			"-N",
			"",
			"-C",
			COMMENT,
			"-f",
			join(work, "own"),
		]);
		ownKey = readFileSync(join(work, "own"), "utf8");
		ownPublic = readFileSync(join(work, "own.pub"), "utf8").trim();
		// an account with a password, and sshd taking passwords (the dev target has them off)
		runSecond(["useradd", "--create-home", "--shell", "/bin/bash", ACCOUNT]);
		runSecond(["chpasswd"], { input: `${ACCOUNT}:${PASSWORD}\n` });
		// no source penalties: this file fails logins on purpose, and OpenSSH 10 would then drop the test's next connections
		runSecond(["tee", "/etc/ssh/sshd_config.d/00-neod-test.conf"], {
			input:
				"PasswordAuthentication yes\nKbdInteractiveAuthentication no\nPerSourcePenalties no\n",
		});
		runSecond(["systemctl", "reload", "ssh"]);
	}, 600_000);

	afterAll(() => {
		stopSecond();
		rmSync(work, { recursive: true, force: true });
	}, 120_000);

	it("the probe reads the host key of a direct server and the methods it offers", async () => {
		const probe = await probeServerHostKey(
			{ address: "127.0.0.1", port: Number(SECOND_SSH_PORT), user: ACCOUNT },
			{ exec },
		);
		expect(probe.error).toBeNull();
		// the key ssh recorded is one the server really has (compare with `ssh-keygen -lf`)
		const offered = runSecond(["sh", "-c", "cat /etc/ssh/ssh_host_*_key.pub"])
			.out.split("\n")
			.filter(Boolean)
			.map((line) => parseHostKey(line)?.fingerprint);
		expect(offered).toContain(probe.hostKey?.fingerprint);
		const lf = execFileSync("ssh-keygen", ["-lf", "-"], {
			input: `${probe.hostKey?.key}\n`,
			encoding: "utf8",
		});
		expect(lf).toContain(probe.hostKey?.fingerprint);
		// D6's claim: with every login method off the server still tells which it takes
		expect(probe.authMethods).toContain("publickey");
		expect(probe.authMethods).toContain("password");
	});

	it("the probe works through a jump host too, and says the same key", async () => {
		const direct = await probeServerHostKey(
			{ address: "127.0.0.1", port: Number(SECOND_SSH_PORT), user: ACCOUNT },
			{ exec },
		);
		const through = await probeServerHostKey(
			{ address: addressOf(SECOND_NAME), port: 22, user: ACCOUNT, jump },
			{ exec },
		);
		expect(through.error).toBeNull();
		expect(through.hostKey?.fingerprint).toBe(direct.hostKey?.fingerprint);
	});

	it("a server that does not answer is told as unreachable", async () => {
		const probe = await probeServerHostKey(
			{ address: "127.0.0.1", port: 1, user: ACCOUNT },
			{ exec },
		);
		expect(probe.hostKey).toBeNull();
		expect(probe.error?.kind).toBe("unreachable");
	});

	it("a wrong password is refused with the one sentence, and sends nothing twice", async () => {
		await expect(
			installServerKey({
				target: {
					address: "127.0.0.1",
					port: Number(SECOND_SSH_PORT),
					user: ACCOUNT,
					hostKey: serverHostKey,
				},
				password: "not the password",
				publicKeyLine: ownPublic,
				comment: COMMENT,
			}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "Wrong user or password.",
		});
		expect(
			runSecond(["cat", `/home/${ACCOUNT}/.ssh/authorized_keys`]).status,
		).not.toBe(0);
	});

	it("sets neod's key up with the password, then the key works: test, tmux and sftp", async () => {
		await installServerKey({
			target: {
				address: "127.0.0.1",
				port: Number(SECOND_SSH_PORT),
				user: ACCOUNT,
				hostKey: serverHostKey,
			},
			password: PASSWORD,
			publicKeyLine: ownPublic,
			comment: COMMENT,
		});
		const lines = runSecond(["cat", `/home/${ACCOUNT}/.ssh/authorized_keys`])
			.out.split("\n")
			.filter(Boolean);
		expect(lines).toEqual([`restrict,pty ${keyOf(ownPublic)} ${COMMENT}`]);
		expect(
			runSecond([
				"stat",
				"-c",
				"%a",
				`/home/${ACCOUNT}/.ssh/authorized_keys`,
			]).out.trim(),
		).toBe("600");
		// again: the one line is replaced, not doubled
		await installServerKey({
			target: {
				address: "127.0.0.1",
				port: Number(SECOND_SSH_PORT),
				user: ACCOUNT,
				hostKey: serverHostKey,
			},
			password: PASSWORD,
			publicKeyLine: ownPublic,
			comment: COMMENT,
		});
		expect(
			runSecond([
				"grep",
				"-c",
				COMMENT,
				`/home/${ACCOUNT}/.ssh/authorized_keys`,
			]).out.trim(),
		).toBe("1");

		const facts = await testServer(
			endpoint({ user: ACCOUNT, signIn: { kind: "key", privateKey: ownKey } }),
			{ exec },
		);
		expect(facts.tmux).toBe(true);
		expect(facts.sftp).toBe(true);
		expect(facts.system).toMatch(/^Linux /);
	});

	it("a jump host: the same test through the main target", async () => {
		const facts = await testServer(
			endpoint({
				address: addressOf(SECOND_NAME),
				port: 22,
				jump,
			}),
			{ exec },
		);
		expect(facts.tmux).toBe(true);
		expect(facts.sftp).toBe(true);
	});

	it("a jump host that refuses neod's key is told as the jump host's refusal, before any password", async () => {
		// a key the jump host does not know
		await expect(
			installServerKey({
				target: {
					address: addressOf(SECOND_NAME),
					port: 22,
					user: ACCOUNT,
					hostKey: serverHostKey,
					jump: { ...jump, signIn: { kind: "key", privateKey: ownKey } },
				},
				name: "web-02",
				jumpName: "bastion",
				password: PASSWORD,
				publicKeyLine: ownPublic,
				comment: COMMENT,
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(
				new RegExp(`^bastion refused neod's key for ${LOGIN_USER}\\.`),
			),
		});
	});

	it("through a jump host: a jump that is not there, and a server the jump cannot reach", async () => {
		const attempt = (port: number, over: Partial<ServerHop> = {}) =>
			installServerKey({
				target: {
					address: addressOf(SECOND_NAME),
					port,
					user: ACCOUNT,
					hostKey: serverHostKey,
					jump: { ...jump, ...over },
				},
				name: "web-02",
				jumpName: "bastion",
				password: PASSWORD,
				publicKeyLine: ownPublic,
				comment: COMMENT,
			});
		await expect(attempt(22, { port: 1 })).rejects.toMatchObject({
			message:
				"The jump host bastion cannot be reached: connection refused. Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
		});
		// nothing listens there: the jump's channel fails, and ssh gives no reason at `LogLevel ERROR`
		await expect(attempt(1)).rejects.toMatchObject({
			message:
				"bastion was reached, but web-02 cannot be reached from it: bastion could not open the connection.",
		});
	});

	it("the key is taken off again, and then the server refuses it", async () => {
		const ep = endpoint({
			user: ACCOUNT,
			signIn: { kind: "key", privateKey: ownKey },
		});
		await expect(removeServerKey(ep, COMMENT, { exec })).resolves.toBe(
			"removed",
		);
		await expect(testServer(ep, { exec })).rejects.toMatchObject({
			kind: "auth",
		});
	});

	// Only GNU grep leaves a line it cannot decode out of its output (and exits 0), so only this run proves the scripts against it.
	it("lines of the key file that are not valid text survive install and removal byte for byte", () => {
		const file = `/home/${ACCOUNT}/.ssh/authorized_keys`;
		const others = Buffer.from(
			"ssh-ed25519 AAAAOTHERLATINLATINLATIN M\xfcller@old-laptop\nssh-ed25519 AAAAOTHERNULNULNULNULNULNUL a\x00b@example.com\n# \xff\xfe\x80 a note\n",
			"latin1",
		);
		const read = () =>
			Buffer.from(runSecond(["base64", "-w0", file]).out, "base64").toString(
				"latin1",
			);
		/** The script as the account, in the UTF-8 locale a Debian server gives an ssh command. */
		let client = "10.0.0.1";
		const asAccount = (script: string, ...args: string[]) =>
			runSecond(
				[
					"env",
					`HOME=/home/${ACCOUNT}`,
					"LC_ALL=C.UTF-8",
					`SSH_CONNECTION=${client} 5555 10.0.0.2 22`,
					"sh",
					"-c",
					script,
					"neo-key",
					...args,
				],
				{ user: ACCOUNT },
			);
		runSecond(
			["sh", "-c", `mkdir -p /home/${ACCOUNT}/.ssh && base64 -d > ${file}`],
			{ user: ACCOUNT, input: others.toString("base64") },
		);
		expect(read()).toBe(others.toString("latin1"));

		const key = keyOf(ownPublic);
		expect(asAccount(KEY_INSTALL_SCRIPT, key, COMMENT).status).toBe(0);
		expect(read()).toBe(
			`${others.toString("latin1")}restrict,pty ${key} ${COMMENT}\n`,
		);
		expect(asAccount(KEY_REMOVE_SCRIPT, COMMENT).out.trim()).toBe(
			"neod-key:removed",
		);
		expect(read()).toBe(others.toString("latin1"));

		// the same for the key of a machine (apps/server vault/enrol.ts): enrolment, then the rewrite of its line
		const lineFrom = (from: string) =>
			`from="${from}",restrict,pty,port-forwarding ${key} neo-terminal\n`;
		expect(asAccount(ENROL_SCRIPT, key, "set -g status off\n").status).toBe(0);
		expect(read()).toBe(`${others.toString("latin1")}${lineFrom("10.0.0.1")}`);
		client = "10.0.0.9";
		expect(asAccount(ACCESS_SCRIPT, key).out.trim()).toBe("neo-access:updated");
		expect(read()).toBe(`${others.toString("latin1")}${lineFrom("10.0.0.9")}`);
	});

	describe("a saved password (design D5b)", () => {
		const SERVER_CONF = "/etc/ssh/sshd_config.d/00-neod-test.conf";
		const JUMP_CONF = "/etc/ssh/sshd_config.d/00-neod-jump-test.conf";
		const drivers: Array<ReturnType<typeof createRealTerminal>> = [];
		const attachments: PtyAttachment[] = [];
		const accounts: string[] = [];

		const passwordsOn = (keyboardInteractive: "yes" | "no") => {
			runSecond(["tee", SERVER_CONF], {
				input: `PasswordAuthentication yes\nKbdInteractiveAuthentication ${keyboardInteractive}\nPerSourcePenalties no\n`,
			});
			runSecond(["systemctl", "reload", "ssh"]);
		};
		/** An account of its own for each case, so that the log lines about it are that case's. */
		const account = (name: string): string => {
			runSecond(["useradd", "--create-home", "--shell", "/bin/bash", name]);
			runSecond(["chpasswd"], { input: `${name}:${SAVED}\n` });
			accounts.push(name);
			return name;
		};
		/** `run` (the main target, the jump host) or `runSecond` (the saved server). */
		type On = (args: string[]) => { out: string };
		const shell = (on: On, script: string): string =>
			on(["sh", "-c", script]).out;
		// The whole journal (`--merge`): the second container got a new machine id after its journald had started, which keeps
		// writing where it did. Without the option journalctl reads a persistent journal only from the folder of the id it finds
		// now (systemd 257, sd-journal.c `add_directory`).
		const journal = (on: On, options: string): string =>
			shell(on, `journalctl --sync; journalctl --merge --no-pager ${options}`);
		/** sshd's lines about logins of an account: what was sent, and whether it was taken. */
		const logins = (on: On, name: string): string[] =>
			// filtered in the target: the whole journal is more than `spawnSync` takes
			journal(
				on,
				`-o cat | grep -E '^(Accepted|Failed) [^ ]+ for ${name} ' || true`,
			)
				.split("\n")
				.filter(Boolean)
				.map((line) => line.split(" ").slice(0, 2).join(" "));
		// the target's clock when the case began
		let since = "";
		/** What a failed log assertion shows: where the journal lies, and what it holds from the case's time. */
		const raw = (on: On): string =>
			[
				shell(
					on,
					"cat /etc/machine-id; ls /var/log/journal /run/log/journal 2>&1; systemctl is-active ssh",
				),
				journal(on, `-o short-precise --since=@${since} | tail -n 150`),
			].join("\n");
		/** The lines of an account once there are `count` of them (journald may take one in late on a busy target). */
		const atLeast = async (
			on: On,
			name: string,
			count: number,
		): Promise<string[]> => {
			let lines = logins(on, name);
			for (let tries = 0; lines.length < count && tries < 20; tries += 1) {
				await new Promise((resolve) => setTimeout(resolve, 500));
				lines = logins(on, name);
			}
			return lines;
		};
		// An empty answer says nothing about what was sent (the journal may simply not be read), so each check below needs a line.
		/** Exactly these lines, at least one. */
		const expectLogins = async (
			on: On,
			name: string,
			expected: [string, ...string[]],
		): Promise<void> => {
			const lines = await atLeast(on, name, expected.length);
			expect(lines, raw(on)).toEqual(expected);
		};
		/** At least one accepted password and nothing else. */
		const expectOnlyAccepted = async (
			on: On,
			name: string,
		): Promise<string[]> => {
			const lines = await atLeast(on, name, 1);
			expect(lines.length, raw(on)).toBeGreaterThan(0);
			expect(
				lines.filter((line) => line !== "Accepted password"),
				raw(on),
			).toEqual([]);
			return lines;
		};

		const saved = (value: string, gate: string): ServerEndpoint["signIn"] => ({
			kind: "password",
			password: () => value,
			gate,
		});
		const passwordServer = (
			user: string,
			over: Partial<ServerEndpoint> = {},
		): ServerEndpoint =>
			endpoint({ user, signIn: saved(SAVED, `${TARGET}/${user}`), ...over });

		beforeAll(() => {
			run(["useradd", "--create-home", "--shell", "/bin/bash", JUMP_ACCOUNT]);
			run([
				"sh",
				"-c",
				`echo '${JUMP_ACCOUNT}:${JUMP_SAVED}' | chpasswd && printf 'Match User ${JUMP_ACCOUNT}\\nPasswordAuthentication yes\\n' > ${JUMP_CONF} && systemctl reload ssh`,
			]);
		}, 120_000);

		beforeEach(() => {
			since = runSecond(["date", "+%s"]).out.trim();
		});

		afterEach(async () => {
			for (const attached of attachments.splice(0)) attached.close();
			for (const driver of drivers.splice(0)) await driver.drain?.();
			passwordsOn("no");
		});

		afterAll(() => {
			run(["sh", "-c", `rm -f ${JUMP_CONF}; systemctl reload ssh`]);
			run(["userdel", "--remove", "--force", JUMP_ACCOUNT]);
			for (const name of accounts)
				runSecond(["userdel", "--remove", "--force", name]);
		}, 120_000);

		const driverFor = (ep: ServerEndpoint, dir = work) => {
			const reports: ServerAuthReport[] = [];
			const driver = createRealTerminal({
				loginUser: LOGIN_USER,
				identity: {
					async open() {
						throw new Error("the vault is not used for a saved server");
					},
				},
				resolver: {
					async resolve() {
						return {
							host: ep.address,
							port: ep.port,
							user: ep.user,
							hostKeyAlias: null,
							server: {
								endpoint: ep,
								keep: "tmux" as const,
								label: "web-02",
								jumpLabel: "bastion",
								report: (report: ServerAuthReport) => reports.push(report),
							},
						};
					},
					targets: async () => [],
				},
				pinnedKeyDir: dir,
				gates: createLoginGates(),
			});
			drivers.push(driver);
			return { driver, reports };
		};
		const attach = (driver: ReturnType<typeof createRealTerminal>) =>
			driver.attach(ID, {
				target: TARGET,
				mode: "control",
				cols: 100,
				rows: 30,
			});
		const textOf = async (promise: Promise<unknown>): Promise<string> => {
			const error = await promise.then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(error).toBeInstanceOf(Error);
			return (error as Error).message;
		};

		it("signs in for Test, a tmux session, an attach after a new driver, and sftp", async () => {
			const user = account("neodpw");
			const ep = passwordServer(user);
			const facts = await testServer(ep, { exec, gates: createLoginGates() });
			expect(facts.tmux).toBe(true);
			expect(facts.sftp).toBe(true);

			const first = driverFor(ep);
			await first.driver.ensure({ id: ID, target: TARGET });
			const attached = await attach(first.driver);
			attachments.push(attached);
			const seen = collect(attached);
			await seen.until("$");
			attached.write("echo from-$((20 + 22))\n");
			await seen.until("from-42");
			attached.close();
			await first.driver.drain?.();
			expect(first.reports).toEqual([{ hop: "dest", result: "ok" }]);

			const second = driverFor(ep).driver;
			const listed = await second.list(TARGET);
			expect(listed.map((s) => s.id)).toContain(ID);
			// the look for repositories ran on the server and finished: the account's home is in none
			expect(listed.find((s) => s.id === ID)?.repo).toBeNull();
			const sftp = await second.openSftp?.(TARGET);
			if (!sftp) throw new Error("no sftp");
			try {
				sftp.stdin.write(Buffer.from([0, 0, 0, 5, 1, 0, 0, 0, 3]));
				const answer = await Promise.race([
					new Promise<Buffer>((resolve) => sftp.stdout.once("data", resolve)),
					sftp.exited.then((gone) => {
						throw new Error(`ssh ended with ${gone.code}: ${gone.stderr}`);
					}),
				]);
				expect(answer[4]).toBe(2);
			} finally {
				sftp.kill();
				await sftp.exited;
			}
			await second.kill(ID, TARGET);
			await expectOnlyAccepted(runSecond, user);
			expect(execFileSync("ls", [work]).toString()).not.toMatch(/neo-srv-/);
		});

		it("through a jump host with its own password: each server's log shows its own account only", async () => {
			const user = account("neodjumped");
			const ep = passwordServer(user, {
				address: addressOf(SECOND_NAME),
				port: 22,
				jump: {
					...jump,
					user: JUMP_ACCOUNT,
					signIn: saved(JUMP_SAVED, "srv-jump/1"),
				},
			});
			const facts = await testServer(ep, { exec, gates: createLoginGates() });
			expect(facts.sftp).toBe(true);
			// each log shows its own account (which also proves the log is read), and not the other one
			await expectOnlyAccepted(runSecond, user);
			// this account is the jump of other cases too
			expect(await atLeast(run, JUMP_ACCOUNT, 1), raw(run)).toContain(
				"Accepted password",
			);
			expect(logins(runSecond, JUMP_ACCOUNT), raw(runSecond)).toEqual([]);
			expect(logins(run, user), raw(run)).toEqual([]);
		});

		it.each(["password", "key", "key through a jump host"] as const)(
			"a held server with %s: one sign-in for scripts, transcript reads and a tunnel, none by a call after a cut",
			async (kind) => {
				const user = account(`neodshared${kind.replace(/\W/g, "")}`);
				const byKey = kind !== "password";
				if (byKey)
					runSecond([
						"sh",
						"-c",
						`install -d -m 700 -o ${user} -g ${user} /home/${user}/.ssh && echo '${ownPublic}' > /home/${user}/.ssh/authorized_keys && chown ${user}:${user} /home/${user}/.ssh/authorized_keys && chmod 600 /home/${user}/.ssh/authorized_keys`,
					]);
				const taken = byKey ? "Accepted publickey" : "Accepted password";
				const own = { kind: "key", privateKey: ownKey } as const;
				const ep = !byKey
					? passwordServer(user)
					: kind === "key"
						? endpoint({ user, signIn: own })
						: endpoint({
								user,
								signIn: own,
								address: addressOf(SECOND_NAME),
								port: 22,
								jump,
							});
				// a unix socket's path is short: the control socket and the tunnel's go under /tmp itself
				const short = mkdtempSync("/tmp/neo-mux-test-");
				const { driver } = driverFor(ep, short);
				const hold = driver.holdServer?.(TARGET);
				const run = (script: string, stdin?: string) => {
					if (!driver.runScript) throw new Error("no runScript");
					return driver.runScript({
						target: TARGET,
						script,
						...(stdin === undefined ? {} : { stdin }),
						savedServer: true,
					});
				};
				try {
					await hold?.connect();
					const transcript = `.claude/projects/-home-${user}/${CLAUDE_SESSION}.jsonl`;
					await run(
						`mkdir -p "$HOME/.claude/projects/-home-${user}" && cat > "$HOME/${transcript}"`,
						'{"type":"user"}\n',
					);
					// more at once than the connection has channels: they wait in line, none signs in
					const many = await Promise.all(
						Array.from({ length: 20 }, (_, i) => run(`echo ${i}`)),
					);
					expect(many.map((r) => r.stdout.trim())).toEqual(
						Array.from({ length: 20 }, (_, i) => `${i}`),
					);
					const read = await driver.readClaudeTranscript?.({
						target: TARGET,
						path: transcript,
						from: 0,
						maxBytes: 1024,
						savedServer: true,
					});
					expect(read?.bytes.toString("utf8")).toBe('{"type":"user"}\n');
					await run('cat > "$HOME/sent"', "typed from neod");
					expect(runSecond(["cat", `/home/${user}/sent`]).out).toContain(
						"typed from neod",
					);

					const remoteSocket = `/tmp/neod-test-${user}.sock`;
					await run(
						`rm -f ${remoteSocket}; nohup perl -MIO::Socket::UNIX -e 'my $s = IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 1) or die; my $c = $s->accept; print $c "pong\\n"' ${remoteSocket} >/dev/null 2>&1 & while [ ! -S ${remoteSocket} ]; do sleep 0.1; done`,
					);
					const localSocket = join(short, "t.sock");
					const tunnel = await driver.openTunnel?.({
						target: TARGET,
						localSocket,
						remoteSocket,
						savedServer: true,
					});
					const answer = await new Promise<string>((resolve, reject) => {
						const socket = connect(localSocket);
						let said = "";
						socket.on("data", (chunk) => {
							said += chunk.toString("utf8");
						});
						socket.on("end", () => resolve(said));
						socket.on("error", reject);
					});
					expect(answer).toBe("pong\n");
					tunnel?.close();
					await expectLogins(runSecond, user, [taken]);

					// the connection is cut on the server: a call says so and signs in no second time
					runSecond(["pkill", "-KILL", "-u", user]);
					await expect(run("echo after")).rejects.toThrow();
					await expectLogins(runSecond, user, [taken]);
					// its holder signs in again, and the same calls work
					await waitFor(
						async () => {
							try {
								await hold?.connect();
								return (await run("echo back")).stdout.trim() === "back";
							} catch {
								return false;
							}
						},
						() => "the server to be back",
					);
					await expectLogins(runSecond, user, [taken, taken]);

					hold?.release();
					await driver.drain?.();
					// no socket, no folder and no ssh of the connection stays
					await waitFor(
						() => readdirSync(short).length === 0,
						() => `nothing left: ${readdirSync(short).join(", ")}`,
					);
					expect(
						spawnSync("pgrep", ["-f", short], { encoding: "utf8" }).status,
					).not.toBe(0);

					// a follower without a master only runs the command that fails: it signs in nowhere
					const config = join(short, "follow");
					writeFileSync(config, followerConfig(join(short, "s")), {
						mode: 0o600,
					});
					const follower = await runSsh("ssh", followerArgs(config, "true"));
					expect(follower.code).toBe(255);
					await expectLogins(runSecond, user, [taken, taken]);
				} finally {
					hold?.release();
					rmSync(short, { recursive: true, force: true });
				}
			},
		);

		it.each(["no", "yes"] as const)(
			"a wrong saved password fails once, whatever follows (KbdInteractiveAuthentication %s)",
			async (keyboardInteractive) => {
				passwordsOn(keyboardInteractive);
				const user = account(`neodwrong${keyboardInteractive}`);
				const { driver, reports } = driverFor(
					passwordServer(user, {
						signIn: saved("not the password", `${TARGET}/${user}`),
					}),
				);
				const refused = `web-02 refused the saved password for ${user}.`;
				expect(await textOf(driver.list(TARGET))).toContain(refused);
				for (let reconnect = 0; reconnect < 5; reconnect += 1)
					expect(await textOf(attach(driver))).toContain(refused);
				expect(await textOf(driver.list(TARGET))).toContain(refused);
				await expectLogins(runSecond, user, ["Failed password"]);
				expect(reports).toEqual([
					{ hop: "dest", result: "refused", reason: "password" },
				]);
			},
		);

		it("an expired password is refused with the change text, and is not sent again", async () => {
			const user = account("neodexpired");
			runSecond(["chage", "-d", "0", user]);
			const { driver, reports } = driverFor(passwordServer(user));
			const change = `web-02 asks to change the password of ${user}.`;
			expect(await textOf(driver.list(TARGET))).toContain(change);
			expect(await textOf(driver.list(TARGET))).toContain(change);
			await expectLogins(runSecond, user, ["Accepted password"]);
			expect(reports).toEqual([
				{ hop: "dest", result: "refused", reason: "change" },
			]);
		});

		// sshd with PAM lets the login through and then takes the account's forwarding away, as far as we know: the log says what
		// the owner is told. Whatever it is, the password went once.
		it("an expired password on a jump host: what happens is logged, and there is no second try", async () => {
			const user = "neodjexpired";
			const conf = "/etc/ssh/sshd_config.d/00-neod-jump-expired-test.conf";
			run(["useradd", "--create-home", "--shell", "/bin/bash", user]);
			try {
				run([
					"sh",
					"-c",
					`echo '${user}:${JUMP_SAVED}' | chpasswd && chage -d 0 ${user} && printf 'Match User ${user}\\nPasswordAuthentication yes\\n' > ${conf} && systemctl reload ssh`,
				]);
				const reports: ServerAuthReport[] = [];
				// the probe is one ssh: the jump host logs in with the password and opens the way to the server
				const probe = await probeServerHostKey(
					{
						address: addressOf(SECOND_NAME),
						port: 22,
						user: LOGIN_USER,
						jump: {
							...jump,
							user,
							signIn: saved(JUMP_SAVED, "srv-jump-expired/1"),
						},
					},
					{
						exec,
						gates: createLoginGates(),
						report: (report) => reports.push(report),
					},
				);
				console.log(
					"expired password on a jump host:",
					JSON.stringify({
						hostKey: probe.hostKey !== null,
						kind: probe.error?.kind,
						hop: probe.error?.hop,
						message: probe.error?.message,
						reports,
					}),
				);
				expect(probe.error?.message ?? "").not.toContain(JUMP_SAVED);
				await expectLogins(run, user, ["Accepted password"]);
			} finally {
				run(["sh", "-c", `rm -f ${conf}; systemctl reload ssh`]);
				run(["userdel", "--remove", "--force", user]);
			}
		});

		/** The password jump host in front of the saved server, as neod reaches both. */
		const behind = (
			user: string,
			over: Partial<ServerEndpoint> = {},
		): ServerEndpoint =>
			endpoint({
				address: addressOf(SECOND_NAME),
				port: 22,
				jump: { ...jump, user, signIn: saved(JUMP_SAVED, `srv-jump/${user}`) },
				...over,
			});

		// PAM's account step runs once the password was taken and before sshd says so: the login stands still there
		it("a jump host that stalls after its password is marked, and gets the password once", async () => {
			const user = "neodjstall";
			const conf = "/etc/ssh/sshd_config.d/00-neod-jump-stall-test.conf";
			const script = "/usr/local/sbin/neod-test-stall";
			const count = "/var/tmp/neod-test-stall.count";
			const line = `account required pam_exec.so quiet ${script}`;
			run(["useradd", "--create-home", "--shell", "/bin/bash", user]);
			try {
				const setup = run([
					"sh",
					"-c",
					`printf '#!/bin/sh\\n[ "$PAM_USER" = ${user} ] || exit 0\\necho taken >> ${count}\\nexec sleep 45\\n' > ${script} && chmod 755 ${script} && sed -i '1i ${line}' /etc/pam.d/sshd && echo '${user}:${JUMP_SAVED}' | chpasswd && printf 'Match User ${user}\\nPasswordAuthentication yes\\n' > ${conf} && systemctl reload ssh`,
				]);
				expect(setup.status, setup.err).toBe(0);
				const { driver, reports } = driverFor(behind(user));
				const silent = /^bastion did not answer after the password/;
				expect(await textOf(driver.list(TARGET))).toMatch(silent);
				expect(await textOf(driver.list(TARGET))).toMatch(silent);
				expect(await textOf(attach(driver))).toMatch(silent);
				expect(reports).toEqual([
					{ hop: "jump", result: "refused", reason: "silent" },
				]);
				expect(run(["cat", count]).out).toBe("taken\n");
			} finally {
				run([
					"sh",
					"-c",
					`sed -i '\\#${script}#d' /etc/pam.d/sshd; rm -f ${conf} ${script} ${count}; systemctl reload ssh`,
				]);
				run(["userdel", "--remove", "--force", user]);
			}
		}, 120_000);

		it("a server that is off behind a password jump host does not mark the jump host", async () => {
			const ep = behind(JUMP_ACCOUNT);
			const { driver, reports } = driverFor(ep);
			await driver.list(TARGET);
			// nothing listens there
			ep.port = 1;
			expect(await textOf(driver.list(TARGET))).toContain(
				"bastion was reached, but web-02 cannot be reached from it",
			);
			// an address that does not answer (TEST-NET-1): the tab is closed while the jump host still waits for it
			ep.port = 22;
			await driver.list(TARGET);
			ep.address = "192.0.2.1";
			const before = (await atLeast(run, JUMP_ACCOUNT, 1)).length;
			const attached = await attach(driver);
			expect(
				(await atLeast(run, JUMP_ACCOUNT, before + 1)).length,
				raw(run),
			).toBeGreaterThan(before);
			attached.close();
			// and one that runs into ssh's own limit
			await textOf(driver.list(TARGET));
			ep.address = addressOf(SECOND_NAME);
			await driver.list(TARGET);
			expect(reports.filter((r) => r.result === "refused")).toEqual([]);
			await expectOnlyAccepted(run, JUMP_ACCOUNT);
		}, 120_000);

		it("a changed host key: no password is sent", async () => {
			const user = account("neodpin");
			// a login that does happen first, so that "no new line" below is read from a log that shows this account
			await testServer(passwordServer(user), {
				exec,
				gates: createLoginGates(),
			});
			const before = await expectOnlyAccepted(runSecond, user);
			// any other key than the server's: the pin does not match
			const { driver } = driverFor(
				passwordServer(user, { hostKey: keyOf(ownPublic) }),
			);
			expect(await textOf(driver.list(TARGET))).toContain(
				"web-02 answered with a different host key",
			);
			expect(logins(runSecond, user), raw(runSecond)).toEqual(before);
		});

		// the installed server's limits: it reads its ssh's process tree and runs the askpass program of the release, with its
		// private folders on a filesystem nothing can be run from
		it("works under the unit limits of neod: ProtectProc, NoNewPrivileges, a noexec runtime folder", () => {
			const user = account("neodunit");
			// not under /tmp or /run: those are tmpfs mounts in the target, and `docker cp` writes beneath them
			const remote = "/var/tmp/neo-s1c-unit";
			const unpacked = join(work, "release");
			execFileSync("mkdir", ["-p", unpacked]);
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", unpacked]);
			const scenario = join(work, "unit-scenario.mjs");
			writeFileSync(
				scenario,
				[
					`const app = "${remote}/neo/app/node_modules/@neo/host/dist";`,
					"const { testServer } = await import(app + '/remote/server-key-install.js');",
					"const { runSsh } = await import(app + '/remote/run-ssh.js');",
					'let input = ""; for await (const chunk of process.stdin) input += chunk;',
					"const { ep, keyed, passwords } = JSON.parse(input);",
					"const signIn = (name) => ({ kind: 'password', password: () => passwords[name], gate: name });",
					"ep.signIn = signIn('dest'); ep.jump.signIn = signIn('jump');",
					// without the file ssh's `LocalCommand` leaves, a password login counts as refused and these calls throw
					"const facts = await testServer(ep, { exec: runSsh });",
					// a gate of its own, so that the login is checked again
					"const direct = { ...ep, jump: undefined, signIn: { ...signIn('dest'), gate: 'direct' } };",
					"const directFacts = await testServer(direct, { exec: runSsh });",
					// a key on both hops: ssh gets this process's environment, not one made for the askpass program
					"const keyFacts = await testServer(keyed, { exec: runSsh });",
					"console.log(JSON.stringify({ shell: process.env.SHELL, facts, directFacts, keyFacts }));",
				].join("\n"),
			);
			run(["rm", "-rf", remote]);
			run(["mkdir", "-p", remote]);
			execFileSync("docker", [
				"cp",
				`${unpacked}/.`,
				`${container}:${remote}/`,
			]);
			execFileSync("docker", ["cp", scenario, `${container}:${remote}/`]);
			// Node 26 needs libatomic1, which not every Debian has (the installer's stage 30 adds it the same way)
			const node = run([
				"sh",
				"-c",
				`mkdir -p ${remote}/node && tar -xJf ${remote}/neo/node/node-v*.tar.xz -C ${remote}/node --strip-components=1 && chmod -R a+rX ${remote} && { ! ldd ${remote}/node/bin/node | grep -q 'libatomic.so.1 => not found' || { apt-get update -qq && apt-get install -y -qq --no-install-recommends libatomic1; }; } && ${remote}/node/bin/node --version`,
			]);
			expect(node.status, node.out + node.err).toBe(0);
			run([
				"useradd",
				"--system",
				"--shell",
				"/usr/sbin/nologin",
				"--no-create-home",
				"neos1c",
			]);
			try {
				const ep = {
					address: addressOf(SECOND_NAME),
					port: 22,
					user,
					hostKey: serverHostKey,
					jump: {
						address: "127.0.0.1",
						port: 22,
						user: JUMP_ACCOUNT,
						hostKey: jump.hostKey,
					},
				};
				const unit = spawnSync(
					"docker",
					[
						"exec",
						"-i",
						container,
						"systemd-run",
						"--quiet",
						"--pipe",
						"--wait",
						"--collect",
						"--property=User=neos1c",
						"--property=NoNewPrivileges=yes",
						"--property=ProtectProc=invisible",
						"--property=ProtectSystem=strict",
						"--property=TemporaryFileSystem=/run/neo-s1c:noexec,mode=1777",
						"--setenv=RUNTIME_DIRECTORY=/run/neo-s1c",
						// systemd on Debian 13 sets none for an account with this shell, so the test names it
						"--setenv=SHELL=/usr/sbin/nologin",
						`${remote}/node/bin/node`,
						`${remote}/unit-scenario.mjs`,
					],
					{
						encoding: "utf8",
						// keys and passwords go in on stdin only
						input: JSON.stringify({
							ep,
							keyed: endpoint({
								address: addressOf(SECOND_NAME),
								port: 22,
								// the scenario runs inside the target: the jump host is itself, not the mapped port
								jump: { ...jump, address: "127.0.0.1", port: 22 },
							}),
							passwords: { dest: SAVED, jump: JUMP_SAVED },
						}),
						timeout: 120_000,
					},
				);
				expect(unit.status, unit.stderr + unit.stdout).toBe(0);
				expect(JSON.parse(unit.stdout)).toMatchObject({
					// the hard case: with this in the environment ssh would run the jump through a shell that runs nothing
					shell: "/usr/sbin/nologin",
					facts: { tmux: true, sftp: true },
					directFacts: { tmux: true, sftp: true },
					keyFacts: { tmux: true, sftp: true },
				});
			} finally {
				run(["userdel", "--force", "neos1c"]);
				run(["rm", "-rf", remote]);
			}
		}, 300_000);
	});

	describe("the terminal driver on the server", () => {
		// whatever a test left open is ended here: a failed one must not leave its key files for the next one to find
		const drivers: Array<ReturnType<typeof createRealTerminal>> = [];
		const attachments: PtyAttachment[] = [];
		afterEach(async () => {
			for (const attached of attachments.splice(0)) attached.close();
			for (const driver of drivers.splice(0)) await driver.drain?.();
		});

		const watch = (attached: PtyAttachment) => {
			attachments.push(attached);
			return collect(attached);
		};

		/** A driver whose resolver answers like the real one: a server told its tmux is missing keeps its sessions in neod from then on. */
		const driverFor = (
			initial: "tmux" | "neod",
			ep: ServerEndpoint = endpoint(),
		) => {
			const missing: string[] = [];
			const state = { keep: initial };
			const driver = createRealTerminal({
				loginUser: LOGIN_USER,
				identity: {
					async open() {
						throw new Error("the vault is not used for a saved server");
					},
				},
				resolver: {
					async resolve() {
						return {
							host: ep.address,
							port: ep.port,
							user: ep.user,
							hostKeyAlias: null,
							server: { endpoint: ep, keep: state.keep, label: "web-02" },
						};
					},
					targets: async () => [],
					tmuxMissing(target) {
						missing.push(target);
						state.keep = "neod";
					},
				},
				pinnedKeyDir: work,
			});
			drivers.push(driver);
			return { driver, missing };
		};

		it("a session in tmux outlives a detach and a new driver (neod restarted), and is killed", async () => {
			const first = driverFor("tmux").driver;
			await first.ensure({ id: ID, target: TARGET });
			const attached = await first.attach(ID, {
				target: TARGET,
				mode: "control",
				cols: 100,
				rows: 30,
			});
			const terminal = watch(attached);
			// the prompt first: what is typed while ssh and tmux are still starting is not what this test is about
			await terminal.until("$");
			attached.write("echo from-$((20 + 22))\n");
			await terminal.until("from-42");
			attached.close();
			await first.drain?.();

			const second = driverFor("tmux").driver;
			const sessions = await second.list(TARGET);
			expect(sessions.map((s) => s.id)).toContain(ID);
			expect(await second.capture(ID, 20, TARGET)).toContain("from-42");
			await second.kill(ID, TARGET);
			expect((await second.list(TARGET)).map((s) => s.id)).not.toContain(ID);
			// the private folders of every call are gone
			expect(execFileSync("ls", [work]).toString()).not.toMatch(/neo-srv-/);
		});

		it("without tmux the session is kept in neod: it replays, and it ends with the connection", async () => {
			runSecond(["mv", "/usr/bin/tmux", "/usr/bin/tmux.off"]);
			try {
				const kept = driverFor("tmux");
				await kept.driver.ensure({ id: ID, target: TARGET });
				// the create found no tmux, told the resolver, and went on in neod
				expect(kept.missing).toEqual([TARGET]);
				expect(await kept.driver.list(TARGET)).toHaveLength(1);
				const attached = await kept.driver.attach(ID, {
					target: TARGET,
					mode: "control",
					cols: 100,
					rows: 30,
				});
				const terminal = watch(attached);
				await terminal.until("$");
				attached.write("echo kept-$((1 + 1))\n");
				await terminal.until("kept-2");
				attached.close();
				const again = await kept.driver.attach(ID, {
					target: TARGET,
					mode: "mirror",
					cols: 100,
					rows: 30,
				});
				await watch(again).until("kept-2");
				again.close();
				// the connection ends: the shell exits
				const control = await kept.driver.attach(ID, {
					target: TARGET,
					mode: "control",
					cols: 100,
					rows: 30,
					replay: false,
				});
				attachments.push(control);
				control.write("exit\n");
				await waitFor(
					async () => (await kept.driver.list(TARGET)).length === 0,
					() => "the shell kept in neod to end",
				);
				await kept.driver.drain?.();
			} finally {
				runSecond(["mv", "/usr/bin/tmux.off", "/usr/bin/tmux"]);
			}
		});

		it("Claude Code there: the listener brings the state, and what is said during a cut arrives from the spool", async () => {
			const home = `/home/${LOGIN_USER}`;
			const as = { user: LOGIN_USER };
			const put = (path: string, content: string) => {
				runSecond(["mkdir", "-p", dirname(path)], as);
				runSecond(["tee", path], { ...as, input: content });
				runSecond(["chmod", "755", path], as);
			};
			put(`${home}/.local/bin/claude`, STUB);
			put(`${home}/fake-session.sh`, FAKE_SESSION);
			const socketUsers = () =>
				runSecond(["pgrep", "-f", "state/neo/claude/events.sock"]);

			const { driver } = driverFor("tmux");
			await driver.ensure({ id: ID, target: TARGET });
			const attached = await driver.attach(ID, {
				target: TARGET,
				mode: "control",
				cols: 100,
				rows: 30,
			});
			const terminal = watch(attached);
			await terminal.until("$");

			const db = openDb(":memory:");
			runMigrations(db);
			const row = {
				id: TARGET,
				name: "web-02",
				user: LOGIN_USER,
				address: "127.0.0.1",
				port: Number(SECOND_SSH_PORT),
				hostKey: serverHostKey,
				keep: "tmux",
				signIn: "key",
				jumpId: null,
				passwordEpoch: 0,
				lastOk: true,
				lastText: null,
			} as unknown as SshServerRow;
			const who = { actor: "owner1", ip: "192.168.1.10" };
			const claude = new ClaudeServers({
				db,
				clock: Date.now,
				store: { get: (id) => (id === TARGET ? row : undefined) },
				// only asked whether it refuses; the driver gets its endpoint from the resolver
				connections: { endpoint: () => ({}) as never },
				driver: () => driver,
				sessions: () => [{ id: ID, target: TARGET, state: "running" }],
				// a wait long enough to look at the spool before the listener is back
				limits: { reconnectMs: [8_000] },
			});
			const becomes = (state: string) =>
				waitFor(
					async () => (await claude.state(TARGET, ID)) === state,
					() => `the session to be ${state}`,
					90_000,
				);
			const listening = (status: "on" | "away") =>
				waitFor(
					() => claude.status(TARGET) === status,
					() => `the listener to be ${status}`,
					60_000,
				);
			try {
				await claude.enable(TARGET, who);
				claude.start();
				await listening("on");
				attached.write("sh ~/fake-session.sh\n");
				await terminal.until("fake-claude-up");
				await becomes("idle");
				attached.write("PermissionRequest\n");
				await terminal.until("said-PermissionRequest");
				await becomes("waiting");

				// the connection of the listener is cut: what Claude says then is kept in a file there
				runSecond([
					"pkill",
					"-u",
					LOGIN_USER,
					"-f",
					"state/neo/claude/events.sock",
				]);
				await listening("away");
				attached.write("Stop\n");
				await terminal.until("said-Stop");
				expect(
					runSecond(["cat", `${home}/.local/state/neo/claude/events.jsonl`])
						.out,
				).toContain('"event":"Stop"');
				await listening("on");
				await becomes("idle");

				// off: no process of neod's and no folder of neod's stay there
				expect((await claude.disable(TARGET, who)).left).toBe(false);
				await waitFor(
					() => socketUsers().status !== 0,
					() => `no listener left: ${socketUsers().out}`,
				);
				expect(
					runSecond(["test", "-e", `${home}/.local/state/neo/claude`]).status,
				).not.toBe(0);
				attached.write("\x04");
			} finally {
				await claude.stop();
				db.$client.close();
				// the cases after this one meet the account as it was
				await driver.kill(ID, TARGET);
				runSecond(
					["rm", "-f", `${home}/.local/bin/claude`, `${home}/fake-session.sh`],
					as,
				);
			}
		});

		it("Claude Code there: the decision hook gets the owner's answer over the listener, and nothing after a cut", async () => {
			const home = `/home/${LOGIN_USER}`;
			const as = { user: LOGIN_USER };
			const put = (path: string, content: string) => {
				runSecond(["mkdir", "-p", dirname(path)], as);
				runSecond(["tee", path], { ...as, input: content });
				runSecond(["chmod", "755", path], as);
			};
			put(`${home}/.local/bin/claude`, STUB);
			put(`${home}/fake-asking-session.sh`, FAKE_ASKING_SESSION);

			const { driver } = driverFor("tmux");
			await driver.ensure({ id: ID, target: TARGET });
			const attached = await driver.attach(ID, {
				target: TARGET,
				mode: "control",
				cols: 100,
				rows: 30,
			});
			const terminal = watch(attached);
			await terminal.until("$");

			const db = openDb(":memory:");
			runMigrations(db);
			const row = {
				id: TARGET,
				name: "web-02",
				user: LOGIN_USER,
				address: "127.0.0.1",
				port: Number(SECOND_SSH_PORT),
				hostKey: serverHostKey,
				keep: "tmux",
				signIn: "key",
				jumpId: null,
				passwordEpoch: 0,
				lastOk: true,
				lastText: null,
			} as unknown as SshServerRow;
			const who = { actor: "owner1", ip: "192.168.1.10" };
			let claude: ClaudeServers | undefined;
			const servers = () => claude as ClaudeServers;
			const approvals = new ApprovalService({
				run: (options) => servers().run(options),
				driverTarget: (target) => target,
				link: {
					acquire: (target) => servers().hub.acquire(target),
					transport: (target) => servers().hub.transport(target),
					pluginTrusted: (target) => servers().hub.pluginTrusted(target),
				},
				hookEvents: (target, cb) => servers().hub.subscribe(target, cb),
				sessionName: () => "build",
				terminalEnded: () => false,
				audit: () => {},
				auditKey: () => undefined,
				clock: Date.now,
			});
			claude = new ClaudeServers({
				db,
				clock: Date.now,
				store: { get: (id) => (id === TARGET ? row : undefined) },
				connections: { endpoint: () => ({}) as never },
				driver: () => driver,
				sessions: () => [{ id: ID, target: TARGET, state: "running" }],
				approvals,
				limits: { reconnectMs: [2_000] },
			});
			const listening = (status: "on" | "away") =>
				waitFor(
					() => servers().status(TARGET) === status,
					() => `the listener to be ${status}`,
					60_000,
				);
			const card = async () => {
				await waitFor(
					() =>
						approvals.message(ID).requests.some((r) => r.state === "pending"),
					() => "a card for the dialog",
					60_000,
				);
				return approvals.message(ID).requests.find((r) => r.state === "pending")
					?.id as string;
			};
			/** What the hook of the n-th dialog printed, once it ended. */
			const printed = async (n: number) => {
				await terminal.until(`asked-${n}-done`);
				return runSecond(["cat", `${home}/approve-${n}.json`]).out.trim();
			};
			try {
				await servers().enable(TARGET, who);
				servers().start();
				await listening("on");
				attached.write("sh ~/fake-asking-session.sh\n");
				await terminal.until("fake-claude-up");
				await approvals.commitArm(
					await approvals.prepareArm(TARGET, ID),
					"all",
				);

				attached.write("ask\n");
				approvals.answer(ID, { request: await card(), verdict: "allow" });
				expect(JSON.parse(await printed(1))).toMatchObject({
					hookSpecificOutput: { decision: { behavior: "allow" } },
				});

				// the connection is cut while the dialog waits: the hook decides nothing and the card answers nobody
				attached.write("ask\n");
				const cut = await card();
				runSecond([
					"pkill",
					"-u",
					LOGIN_USER,
					"-f",
					"state/neo/claude/events.sock",
				]);
				expect(await printed(2)).toBe("");
				await listening("away");
				expect(() =>
					approvals.answer(ID, { request: cut, verdict: "allow" }),
				).toThrow("This dialog has closed.");

				await listening("on");
				attached.write("ask\n");
				approvals.answer(ID, { request: await card(), verdict: "deny" });
				expect(JSON.parse(await printed(3))).toMatchObject({
					hookSpecificOutput: { decision: { behavior: "deny" } },
				});

				expect((await servers().disable(TARGET, who)).left).toBe(false);
				expect(approvals.message(ID).arm).toBeNull();
				expect(
					runSecond(["test", "-e", `${home}/.local/state/neo/claude`]).status,
				).not.toBe(0);
				attached.write("\x04");
			} finally {
				await approvals.stop();
				await servers().stop();
				db.$client.close();
				// the cases after this one meet the account as it was
				await driver.kill(ID, TARGET);
				runSecond(
					[
						"rm",
						"-f",
						`${home}/.local/bin/claude`,
						`${home}/fake-asking-session.sh`,
						`${home}/approve-1.json`,
						`${home}/approve-2.json`,
						`${home}/approve-3.json`,
					],
					as,
				);
			}
		});

		/** sshd's accepted key sign-ins of the login user so far. */
		const signIns = () =>
			Number(
				runSecond([
					"sh",
					"-c",
					`journalctl --sync; journalctl --merge --no-pager -o cat | grep -c '^Accepted publickey for ${LOGIN_USER} ' || true`,
				]).out.trim(),
			);

		it("Claude Code there: the chat view reads the conversation, and what it sends is typed into Claude's pane over the shared connection", async () => {
			const home = `/home/${LOGIN_USER}`;
			const as = { user: LOGIN_USER };
			const chat = "/var/tmp/cv-chat";
			const put = (path: string, content: string) => {
				runSecond(["mkdir", "-p", dirname(path)], as);
				runSecond(["tee", path], { ...as, input: content });
				runSecond(["chmod", "755", path], as);
			};
			put(`${home}/.local/bin/claude`, STUB);
			// a Claude Code TUI for a real pane, and the Node that runs it
			prepareContainer();
			execFileSync("docker", [
				"cp",
				`${container}:${WORK}/node`,
				join(work, "node"),
			]);
			runSecond(["mkdir", "-p", `${chat}/proj`]);
			execFileSync("docker", [
				"cp",
				join(work, "node"),
				`${SECOND_NAME}:${chat}/node`,
			]);
			execFileSync("docker", [
				"cp",
				join(root, "apps/server/src/claude-view/harness/fake-tui.mjs"),
				`${SECOND_NAME}:${chat}/fake-tui.mjs`,
			]);
			runSecond(["sh", "-c", `: >${chat}/log && : >${chat}/ctl`]);
			runSecond(["chown", "-R", LOGIN_USER, chat]);
			runSecond(["chmod", "755", `${chat}/node`]);

			const { driver } = driverFor("tmux");
			await driver.ensure({ id: ID, target: TARGET });
			const attached = await driver.attach(ID, {
				target: TARGET,
				mode: "control",
				cols: 100,
				rows: 30,
			});
			const terminal = watch(attached);
			await terminal.until("$");

			const db = openDb(":memory:");
			runMigrations(db);
			const row = {
				id: TARGET,
				name: "web-02",
				user: LOGIN_USER,
				address: "127.0.0.1",
				port: Number(SECOND_SSH_PORT),
				hostKey: serverHostKey,
				keep: "tmux",
				signIn: "key",
				jumpId: null,
				passwordEpoch: 0,
				lastOk: true,
				lastText: null,
			} as unknown as SshServerRow;
			const claude = new ClaudeServers({
				db,
				clock: Date.now,
				store: { get: (id) => (id === TARGET ? row : undefined) },
				connections: { endpoint: () => ({}) as never },
				driver: () => driver,
				sessions: () => [{ id: ID, target: TARGET, state: "running" }],
			});
			// wired as the app wires the chat of a saved server
			const chatDriver = () => routeClaudeDriver(driver, () => claude);
			const chatEvents = routeClaudeEvents(
				new EventHub({ driver: () => driver }),
				() => claude.hub,
			);
			const bridge = createClaudeBridge({
				db,
				now: Date.now,
				run: (options) => claude.runScript(options),
			});
			const view = new ClaudeViewService({
				driver: chatDriver,
				events: chatEvents,
				bridge: bridge.inbox,
				limits: { pollMs: 250 },
			});
			const tmux = new TmuxSender({
				inbox: bridge.inbox,
				service: view,
				driver: chatDriver,
				hub: chatEvents,
			});
			view.enableTmuxRoute();
			bridge.sender.setTmux(tmux);
			let handle: Awaited<ReturnType<typeof view.open>> | undefined;
			try {
				await claude.enable(TARGET, { actor: "owner1", ip: "192.168.1.10" });
				claude.start();
				await waitFor(
					() => claude.status(TARGET) === "on",
					() => "the listener",
					60_000,
				);
				attached.write(
					`cd ${chat}/proj && env FAKE_TUI_LOG=${chat}/log FAKE_TUI_CTL=${chat}/ctl ${chat}/node ${chat}/fake-tui.mjs\n`,
				);
				// The stand-in sends no hook event, which is what makes neod look at once: so it has to run before the first look, and
				// a look from before it started is believed for SERVER_ROSTER_TTL_MS (60 s).
				await waitFor(
					() =>
						runSecond([
							"sh",
							"-c",
							`grep -q -F '"cwd":"${chat}/proj"' ${home}/.claude/sessions/*.json`,
						]).status === 0,
					() => "the stand-in to start",
					30_000,
				);
				await waitFor(
					async () => (await claude.probe(TARGET, ID)).present,
					() => "Claude in the pane",
					90_000,
				);
				const before = signIns();

				handle = await view.open(TARGET, ID);
				const thread: unknown[] = [...handle.drain()];
				await waitFor(
					() => view.live(TARGET, ID) !== null,
					() => "the view to follow the session",
					30_000,
				);
				const claudeSession = (
					view.live(TARGET, ID)?.sessionId ?? ""
				).toLowerCase();
				const sent = bridge.sender.send(
					"owner-login",
					{ target: TARGET, terminalId: ID, claudeSession },
					{
						kind: "prompt",
						text: "typed from neod",
						clientId: randomUUID(),
					},
					{},
				).view;
				expect(sent.source).toBe("tmux");
				const state = () =>
					bridge.inbox
						.sends({ target: TARGET, claudeSession })
						.find((v) => v.id === sent.id)?.state;
				await waitFor(
					() => state() === "submitted",
					() => `the message to be typed and confirmed, now ${state()}`,
					30_000,
				);
				// once, into the real pane
				const submitted = runSecond(["cat", `${chat}/log`])
					.out.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as { ev: string; text?: string })
					.filter((e) => e.ev === "submit");
				expect(submitted.map((e) => e.text)).toEqual(["typed from neod"]);
				// and read back from the transcript by the view
				await waitFor(
					() => {
						thread.push(...(handle?.drain() ?? []));
						return JSON.stringify(thread).includes("typed from neod");
					},
					() => "the message in the thread",
					30_000,
				);
				// all of it went over the connection that was there
				expect(signIns()).toBe(before);
				attached.write("\x04");
			} finally {
				handle?.close();
				tmux.stop();
				view.stop();
				await claude.disable(TARGET, { actor: "owner1", ip: "192.168.1.10" });
				await claude.stop();
				db.$client.close();
				await driver.kill(ID, TARGET);
				runSecond([
					"sh",
					"-c",
					`rm -rf ${chat} ${home}/.local/bin/claude ${home}/.claude/projects/-var-tmp-cv-chat-proj; grep -l -F '"cwd":"${chat}/proj"' ${home}/.claude/sessions/*.json | xargs -r rm -f`,
				]);
			}
		}, 300_000);

		// The listener, what the chat asks and VS Code's forward are on one connection. `MaxSessions` counts the first two, not the
		// forward: with sshd's usual ten everything waits its turn, with very few neod says so and the listener stays.
		it.each([
			["sshd's own limit", null],
			["a MaxSessions of 3", 3],
		] as const)(
			"listener, chat and a forward on one connection, with %s",
			async (_what, maxSessions) => {
				const conf = "/etc/ssh/sshd_config.d/00-neod-sessions-test.conf";
				const remoteSocket = "/tmp/neod-shared-standin.sock";
				const short = mkdtempSync("/tmp/neo-mux-test-");
				const localSocket = join(short, "f.sock");
				if (maxSessions !== null) {
					runSecond(["tee", conf], { input: `MaxSessions ${maxSessions}\n` });
					runSecond(["systemctl", "reload", "ssh"]);
				}
				// stands in for code-server: a program of the account that answers on a unix socket
				const started = runSecond([
					"systemd-run",
					"--collect",
					"--unit=neod-test-shared-standin",
					`--uid=${LOGIN_USER}`,
					"socat",
					`UNIX-LISTEN:${remoteSocket},fork,mode=600`,
					"EXEC:cat",
				]);
				expect(started.status, started.err).toBe(0);
				const { driver } = driverFor("tmux");
				const hold = driver.holdServer?.(TARGET);
				const script = async (text: string) => {
					const done = await driver.runScript?.({
						target: TARGET,
						script: text,
						savedServer: true,
					});
					return done?.stdout.trim();
				};
				/** What the forward brings back for "ping". */
				const through = () =>
					new Promise<string>((resolve) => {
						let got = "";
						const socket = connect(localSocket, () => socket.write("ping"));
						socket.setTimeout(10_000, () => socket.destroy());
						socket.on("data", (chunk) => {
							got += chunk.toString("utf8");
							if (got.length >= 4) socket.destroy();
						});
						socket.on("error", () => {});
						socket.on("close", () => resolve(got));
					});
				/** An event as a hook on the server hands it to the listener, and what the hook is told. */
				const event = () =>
					script(
						`perl -MIO::Socket::UNIX -e 'my $s = IO::Socket::UNIX->new(Peer => $ARGV[0]) or die; print $s "an event\\n"; print scalar <$s>' "$HOME/.local/state/neo/claude/events.sock"`,
					);
				const lines: string[] = [];
				try {
					await waitFor(
						() => runSecond(["test", "-S", remoteSocket]).status === 0,
						() => "the stand-in's socket",
					);
					await hold?.connect();
					const before = signIns();
					const child = await driver.spawnServerScript?.({
						target: TARGET,
						script: LISTENER_SCRIPT,
						args: listenerArgs(),
					});
					if (!child) throw new Error("no listener");
					const listener = await followListener(child, {
						onLine: (line) => {
							lines.push(line);
							return true;
						},
					});
					const tunnel = await driver.openTunnel?.({
						target: TARGET,
						localSocket,
						remoteSocket,
						savedServer: true,
					});
					try {
						expect(await through()).toBe("ping");
						expect(await event()).toBe("ok");
						if (maxSessions === null) {
							// more at once than the connection has places: they wait, none is refused
							const many = await Promise.all(
								Array.from({ length: 20 }, (_, i) =>
									script(`sleep 0.3; echo ${i}`),
								),
							);
							expect(many).toEqual(
								Array.from({ length: 20 }, (_, i) => `${i}`),
							);
						} else {
							// the master and the listener hold two of the three: one more fits, two do not
							const two = await Promise.allSettled([
								script("sleep 2; echo a"),
								script("sleep 2; echo b"),
							]);
							const refused = two.filter((r) => r.status === "rejected");
							expect(refused).toHaveLength(1);
							expect(
								String((refused[0] as PromiseRejectedResult).reason),
							).toContain("has no session left on the shared connection");
							expect(await script("echo after")).toBe("after");
						}
						// the listener and the forward are as they were, on the one sign-in
						expect(await event()).toBe("ok");
						expect(await through()).toBe("ping");
						expect(lines.length).toBe(2);
						expect(signIns()).toBe(before);
					} finally {
						tunnel?.close();
						listener.close();
					}
				} finally {
					hold?.release();
					await driver.drain?.();
					runSecond(["systemctl", "stop", "neod-test-shared-standin"]);
					runSecond(["rm", "-f", remoteSocket, conf]);
					runSecond(["systemctl", "reload", "ssh"]);
					rmSync(short, { recursive: true, force: true });
				}
			},
			300_000,
		);

		it("sftp: the subsystem answers the version request", async () => {
			const { driver } = driverFor("tmux");
			const sftp = await driver.openSftp?.(TARGET);
			if (!sftp) throw new Error("no sftp");
			try {
				sftp.stdin.write(Buffer.from([0, 0, 0, 5, 1, 0, 0, 0, 3]));
				const answer = await Promise.race([
					new Promise<Buffer>((resolve) => sftp.stdout.once("data", resolve)),
					sftp.exited.then((gone) => {
						throw new Error(
							`ssh ended with ${gone.code} before an answer: ${gone.stderr}`,
						);
					}),
				]);
				expect(answer[4]).toBe(2);
			} finally {
				sftp.kill();
				await sftp.exited;
			}
			expect(execFileSync("ls", [work]).toString()).not.toMatch(/neo-srv-/);
		});

		it("sftp: files are listed, uploaded, read in part, renamed and deleted, and a link to /etc only goes", async () => {
			const home = `/home/${LOGIN_USER}`;
			const dir = `${home}/neod-sftp-files`;
			const there = (...test: string[]) =>
				runSecond(["test", ...test]).status === 0;
			const made = runSecond([
				"sh",
				"-c",
				`rm -rf ${dir} && mkdir -p ${dir}/keep ${dir}/tree/sub && touch ${dir}/keep/file ${dir}/tree/sub/file && ln -s /etc ${dir}/tree/sub/etc && ln -s ${dir}/keep ${dir}/tree/sub/keep && chown -R ${LOGIN_USER}: ${dir}`,
			]);
			expect(made.status, made.out).toBe(0);
			const { driver } = driverFor("tmux");
			const executor = createSftpExecutor({
				open: async () => {
					const remote = await driver.openSftp?.(TARGET);
					if (!remote) throw new Error("no sftp");
					return remote;
				},
				name: "web-02",
				user: LOGIN_USER,
			});
			const files = new FilesService({
				executor,
				user: LOGIN_USER,
				machine: "web-02",
				maxUploadBytes: 512 * 1024 * 1024,
			});
			const read = async (path: string, start: number, end: number) => {
				const part = await files.preview(path, { start, end });
				const chunks: Buffer[] = [];
				try {
					for await (const chunk of part.body) chunks.push(chunk as Buffer);
				} finally {
					part.done();
				}
				return Buffer.concat(chunks);
			};
			try {
				const small = randomBytes(1024 * 1024);
				await files.upload({
					dir,
					name: "small.bin",
					size: small.length,
					overwrite: false,
					stream: Readable.from([small]),
				});
				const zeros = Buffer.alloc(1024 * 1024);
				await files.upload({
					dir,
					name: "large.bin",
					size: 200 * zeros.length,
					overwrite: false,
					stream: Readable.from(
						(function* () {
							for (let i = 0; i < 200; i += 1) yield zeros;
						})(),
					),
				});
				const listed = await files.list(dir);
				expect(
					listed.entries.map((e) => [e.name, e.type, e.size]).sort(),
				).toEqual(
					expect.arrayContaining([
						["large.bin", "file", 200 * zeros.length],
						["small.bin", "file", small.length],
					]),
				);
				expect(listed.entries.map((e) => e.name)).not.toContainEqual(
					expect.stringMatching(/\.part$/),
				);
				expect(await read(`${dir}/small.bin`, 1000, 70_999)).toEqual(
					small.subarray(1000, 71_000),
				);

				// without replace an existing name stays; with it (an upload, OpenSSH's posix-rename) it is replaced
				await expect(
					files.rename(`${dir}/small.bin`, `${dir}/large.bin`),
				).rejects.toMatchObject({ filesCode: "EXISTS" });
				await files.rename(`${dir}/small.bin`, `${dir}/renamed.bin`);
				expect(there("-f", `${dir}/renamed.bin`)).toBe(true);
				await files.upload({
					dir,
					name: "renamed.bin",
					size: 3,
					overwrite: true,
					stream: Readable.from([Buffer.from("new")]),
				});
				expect(runSecond(["cat", `${dir}/renamed.bin`]).out).toBe("new");

				await files.remove(`${dir}/tree`, true);
				expect(there("-e", `${dir}/tree`)).toBe(false);
				expect(there("-f", `${dir}/keep/file`)).toBe(true);
				expect(there("-f", "/etc/ssh/sshd_config")).toBe(true);
			} finally {
				await executor.close();
				runSecond(["rm", "-rf", dir]);
			}
			expect(execFileSync("ls", [work]).toString()).not.toMatch(/neo-srv-/);
		}, 300_000);

		it("sftp: a file the account may not read is refused, and one of another group keeps what the account may give", async () => {
			const dir = `/home/${LOGIN_USER}/neod-sftp-rights`;
			// `neodshared` is a group of the account (a new login has it), `neodother` is not
			const made = runSecond([
				"sh",
				"-c",
				`rm -rf ${dir} && groupadd -f neodother && groupadd -f neodshared && usermod -aG neodshared ${LOGIN_USER} && mkdir -p ${dir} && printf secret > ${dir}/secret && printf old > ${dir}/other && printf old > ${dir}/shared && chown -R ${LOGIN_USER}: ${dir} && chown root: ${dir}/secret && chmod 600 ${dir}/secret && chgrp neodother ${dir}/other && chgrp neodshared ${dir}/shared && chmod 640 ${dir}/other ${dir}/shared`,
			]);
			expect(made.status, made.out).toBe(0);
			const own = runSecond(["id", "-gn", LOGIN_USER]).out.trim();
			const rights = (name: string) =>
				runSecond(["stat", "-c", "%U:%G:%a", `${dir}/${name}`]).out.trim();
			const { driver } = driverFor("tmux");
			const executor = createSftpExecutor({
				open: async () => {
					const remote = await driver.openSftp?.(TARGET);
					if (!remote) throw new Error("no sftp");
					return remote;
				},
				name: "web-02",
				user: LOGIN_USER,
			});
			const files = new FilesService({
				executor,
				user: LOGIN_USER,
				machine: "web-02",
				maxUploadBytes: 1024 * 1024,
			});
			const save = async (name: string, content: string) => {
				const read = await files.read(`${dir}/${name}`);
				if (read.kind !== "text") throw new Error("text expected");
				return files.save({
					path: `${dir}/${name}`,
					content,
					token: read.token,
				});
			};
			const upload = (name: string) =>
				files.upload({
					dir,
					name,
					size: 4,
					overwrite: true,
					stream: Readable.from([Buffer.from("sent")]),
				});
			try {
				for (const asked of [
					() => files.download(`${dir}/secret`),
					() => files.preview(`${dir}/secret`, null),
					() => files.read(`${dir}/secret`),
				])
					await expect(asked()).rejects.toMatchObject({
						filesCode: "PERMISSION",
						message: `Permission denied for ${LOGIN_USER}`,
					});

				// a group of the account: a new file takes it, so the file is replaced whole
				expect(await save("shared", "new")).toMatchObject({
					status: "saved",
					atomic: true,
				});
				expect(rights("shared")).toBe(`${LOGIN_USER}:neodshared:640`);
				// a group that is not the account's: written in place, and the file stays what it was
				expect(await save("other", "new")).toMatchObject({
					status: "saved",
					atomic: false,
				});
				expect(rights("other")).toBe(`${LOGIN_USER}:neodother:640`);

				await upload("shared");
				expect(rights("shared")).toBe(`${LOGIN_USER}:neodshared:640`);
				// an upload replaces the file; the group it may not give is the account's own then
				await upload("other");
				expect(rights("other")).toBe(`${LOGIN_USER}:${own}:640`);
				expect(runSecond(["cat", `${dir}/other`]).out).toBe("sent");
			} finally {
				await executor.close();
				runSecond(["gpasswd", "-d", LOGIN_USER, "neodshared"]);
				runSecond(["rm", "-rf", dir]);
			}
		}, 300_000);

		// VS Code on a saved server: sshd opens the forward's channel only while neod's key line allows forwarding.
		it("VS Code: a forward to a program's socket works only while neod's key line allows it", async () => {
			const keyFile = `/home/${ACCOUNT}/.ssh/authorized_keys`;
			const remoteSocket = "/tmp/neod-vscode-standin.sock";
			const localSocket = join(work, "vscode.sock");
			const account = endpoint({
				user: ACCOUNT,
				signIn: { kind: "key", privateKey: ownKey },
			});
			const lines = () =>
				runSecond(["cat", keyFile]).out.split("\n").filter(Boolean);
			const lineWith = (options: string) => [
				`${options} ${keyOf(ownPublic)} ${COMMENT}`,
			];
			runSecond(["rm", "-f", keyFile]);
			await installServerKey({
				target: {
					address: "127.0.0.1",
					port: Number(SECOND_SSH_PORT),
					user: ACCOUNT,
					hostKey: serverHostKey,
				},
				password: PASSWORD,
				publicKeyLine: ownPublic,
				comment: COMMENT,
			});
			expect(lines()).toEqual(lineWith("restrict,pty"));
			const { driver } = driverFor("tmux", account);

			/** What comes back through a new forward for "ping"; "" when sshd refuses to open the channel. */
			const through = async (): Promise<string> => {
				const tunnel = await driver.openTunnel?.({
					target: TARGET,
					localSocket,
					remoteSocket,
					savedServer: true,
				});
				if (!tunnel) throw new Error("no tunnel");
				try {
					return await new Promise<string>((resolve) => {
						let got = "";
						const socket = connect(localSocket, () => socket.write("ping"));
						socket.setTimeout(10_000, () => socket.destroy());
						socket.on("data", (chunk) => {
							got += chunk.toString("utf8");
							if (got.length >= 4) socket.destroy();
						});
						socket.on("error", () => {});
						socket.on("close", () => resolve(got));
					});
				} finally {
					tunnel.close();
				}
			};

			// stands in for code-server: a program of the account that answers on a unix socket
			const started = runSecond([
				"systemd-run",
				"--collect",
				"--unit=neod-test-standin",
				`--uid=${ACCOUNT}`,
				"socat",
				`UNIX-LISTEN:${remoteSocket},fork,mode=600`,
				"EXEC:cat",
			]);
			expect(started.status, started.err).toBe(0);
			try {
				await waitFor(
					() => runSecond(["test", "-S", remoteSocket]).status === 0,
					() => "the stand-in's socket",
				);
				expect(await through()).toBe("");

				expect(
					await setServerKeyForwarding(account, COMMENT, true, { exec }),
				).toBe("changed");
				expect(lines()).toEqual(lineWith("restrict,pty,port-forwarding"));
				expect(await through()).toBe("ping");

				expect(
					await setServerKeyForwarding(account, COMMENT, false, { exec }),
				).toBe("changed");
				expect(lines()).toEqual(lineWith("restrict,pty"));
				expect(await through()).toBe("");
			} finally {
				runSecond(["systemctl", "stop", "neod-test-standin"]);
				runSecond(["rm", "-f", keyFile, remoteSocket]);
			}
		}, 300_000);

		// The whole of "VS Code" on a saved server, with Claude Code holding the same connection. The download is stood in for:
		// the program lies where the install puts it, with the proof of its hash, so the install finds it there.
		it("VS Code: switched on, started, reached and switched off while Claude Code holds the connection", async () => {
			const user = "neodcode";
			const home = `/home/${user}`;
			const as = { user };
			const short = mkdtempSync("/tmp/neo-vsc-test-");
			const who = { actor: "owner1", ip: "192.168.1.10" };
			runSecond(["useradd", "--create-home", "--shell", "/bin/bash", user]);
			runSecond(["chpasswd"], { input: `${user}:${PASSWORD}\n` });
			const put = (path: string, content: string) => {
				runSecond(["mkdir", "-p", dirname(path)], as);
				runSecond(["tee", path], { ...as, input: content });
			};
			const there = (path: string) =>
				runSecond(["test", "-e", path]).status === 0;
			const keyLine = () =>
				runSecond(["cat", `${home}/.ssh/authorized_keys`]).out.trim();
			const lineWith = (options: string) =>
				`${options} ${keyOf(ownPublic)} ${COMMENT}`;
			put(`${home}/.ssh/authorized_keys`, `${lineWith("restrict,pty")}\n`);
			runSecond(["chmod", "600", `${home}/.ssh/authorized_keys`]);
			// the user's own VS Code, and something else of neod's: none of it may go
			const theirs = [
				`${home}/.local/share/code-server/theirs`,
				`${home}/.vscode-server/theirs`,
				`${home}/.local/share/neo/something-else`,
			];
			for (const path of theirs) put(path, "x");

			const neo = `${home}/.local/share/neo`;
			const binary = `${neo}/code-server/${CODE_SERVER_VERSION}/bin/code-server`;
			const install = async () => {
				// as a start does first: the mark, before anything is there (folders without one are taken for somebody's)
				await claude?.connect();
				await driver.runScript?.({
					target: TARGET,
					script: PROBE_SCRIPT,
					args: [TARGET, "start"],
					savedServer: true,
				});
				const arch = runSecond(["uname", "-m"]).out.trim();
				put(binary, FAKE_CODE_SERVER);
				runSecond(["chmod", "755", binary], as);
				put(
					`${neo}/code-server/${CODE_SERVER_VERSION}/.neo-sha256`,
					`${pinFor("Linux", arch).sha256}\n`,
				);
			};
			const serving = () =>
				runSecond(["pgrep", "-u", user, "-f", "code-server-run/s"]).status ===
				0;

			const account = endpoint({
				user,
				signIn: { kind: "key", privateKey: ownKey },
			});
			const { driver } = driverFor("tmux", account);
			const db = openDb(":memory:");
			runMigrations(db);
			const row = {
				id: TARGET,
				name: "web-02",
				user,
				address: "127.0.0.1",
				port: Number(SECOND_SSH_PORT),
				hostKey: serverHostKey,
				keep: "tmux",
				signIn: "key",
				keySource: "own",
				keyInstalledAt: null,
				passwordRefusedAt: null,
				jumpId: null,
				passwordEpoch: 0,
				lastOk: true,
				lastText: null,
			} as unknown as SshServerRow;
			const errors: unknown[] = [];
			let localSocket = "";
			let service: VsCodeService | undefined;
			const vscode = () => service as VsCodeService;
			const servers = new VsCodeServers({
				db,
				clock: Date.now,
				switches: new VsCodeSwitches(db, Date.now),
				store: { get: (id) => (id === TARGET ? row : undefined) },
				driver: () => driver,
				keys: () => ({
					keyTurn: (_id, fn) => fn(),
					keyForwarding: (_row, forwarding) =>
						setServerKeyForwarding(account, COMMENT, forwarding, { exec }),
				}),
				vscode,
				sessions: () => [],
			});
			service = new VsCodeService({
				driver: () => driver,
				gateway: () =>
					({
						routes: () => [],
						putRoute: async (input: { upstream: { path: string } }) => {
							localSocket = input.upstream.path;
							return { ...input, id: "abcdefghijkl" };
						},
						removeRoute: async () => {},
					}) as never,
				locate: (target) => {
					const machine = servers.machine(target);
					if (!machine) throw new Error("no such server");
					return machine;
				},
				locateOwner: (id) => servers.machine(id),
				clock: Date.now,
				idleMinutes: () => 30,
				audit: () => {},
				onError: (error) => errors.push(error),
				socketDir: short,
				tickMs: 0,
			});
			const running = async () => {
				await vscode().start(TARGET);
				await waitFor(
					async () =>
						!["installing", "starting"].includes(
							(await vscode().status(TARGET)).state,
						),
					() => "the start to be over",
					120_000,
				);
				const status = await vscode().status(TARGET);
				expect(status.state, `${status.message} ${String(errors)}`).toBe(
					"running",
				);
			};

			// Claude Code: it holds the shared connection, with a program of its own on it
			const claude = driver.holdServer?.(TARGET);
			const listen = async () => {
				await claude?.connect();
				const child = await driver.spawnServerScript?.({
					target: TARGET,
					script: "exec cat",
				});
				if (!child) throw new Error("no program over the connection");
				return child;
			};
			try {
				await driver.ensure({ id: ID, target: TARGET });
				const first = await listen();

				// on: the server is looked at, neod's key line gets the option, and the open connection ends for it
				expect((await servers.enable(TARGET, who)).on).toBe(true);
				expect(keyLine()).toBe(lineWith("restrict,pty,port-forwarding"));
				await first.exited;

				await install();
				const listener = await listen();
				await running();
				expect(serving()).toBe(true);
				expect(await health(localSocket)).toBe('{"status":"alive"}');

				// a reset while Claude Code holds it: the holder signs in again and VS Code's forward comes back by itself
				driver.resetServer?.(TARGET);
				await listener.exited;
				const again = await listen();
				await waitFor(
					async () => (await health(localSocket)) === '{"status":"alive"}',
					() => "the forward to be back",
					60_000,
				);

				// off: the line is narrowed, neod's folders and the program are gone, Claude Code's connection stays
				let ended = false;
				void again.exited.then(() => {
					ended = true;
				});
				expect(await servers.disable(TARGET, who)).toMatchObject({
					on: false,
					left: false,
					note: null,
				});
				expect(keyLine()).toBe(lineWith("restrict,pty"));
				for (const folder of [
					"code-server",
					"code-server-data",
					"code-server-run",
				])
					expect(there(`${neo}/${folder}`), folder).toBe(false);
				for (const path of theirs) expect(there(path), path).toBe(true);
				expect(serving()).toBe(false);
				expect(ended).toBe(false);
				again.kill();

				// the same account used by this computer's own VS Code as well: its folders stay, and it is said
				expect((await servers.enable(TARGET, who)).on).toBe(true);
				await install();
				await running();
				await claude?.connect();
				await driver.runScript?.({
					target: TARGET,
					script: PROBE_SCRIPT,
					args: ["host", "start"],
					savedServer: true,
				});
				const off = await servers.disable(TARGET, who);
				expect(off.note).toContain("so it stays there");
				expect(keyLine()).toBe(lineWith("restrict,pty"));
				expect(there(binary)).toBe(true);
				expect(
					runSecond(["ls", `${neo}/code-server-data/used-by`]).out.trim(),
				).toBe("host");
			} finally {
				vscode().end();
				claude?.release();
				db.$client.close();
				await driver.kill(ID, TARGET).catch(() => {});
				runSecond(["pkill", "-KILL", "-u", user]);
				runSecond(["userdel", "--remove", "--force", user]);
				rmSync(short, { recursive: true, force: true });
			}
		}, 600_000);

		it("nothing but the generated config is on the command line of a call", async () => {
			const files = await makeServerSshFiles(endpoint(), work);
			try {
				const args = serverSshArgs(files, { tty: false, remote: "'id' '-un'" });
				const result = await exec("ssh", args);
				expect(result.code).toBe(0);
				expect(result.stdout.trim()).toBe(LOGIN_USER);
			} finally {
				await files.dispose();
			}
		});

		it("a changed host key is refused with the sentence, and no key file is left", async () => {
			const { driver } = driverFor("tmux");
			runSecond([
				"sh",
				"-c",
				"rm -f /etc/ssh/ssh_host_ed25519_key /etc/ssh/ssh_host_ed25519_key.pub && ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key",
			]);
			runSecond(["systemctl", "restart", "ssh"]);
			const error = await driver
				.ensure({ id: "bbbbbbbbbb", target: TARGET })
				.catch((e: unknown) => e);
			// by name: `@neo/shared` does not resolve from tests/, and the driver throws the built class
			expect(error).toMatchObject({
				name: "NeoError",
				code: "CONFLICT",
				message: expect.stringMatching(
					/^web-02 answered with a different host key than the one you trusted/,
				),
			});
			expect(execFileSync("ls", [work]).toString()).not.toMatch(/neo-srv-/);
		});
	});
});

/** An attachment with what its terminal said: a wait that fails says what was there instead. */
function collect(attached: PtyAttachment) {
	let seen = "";
	let ended: { code: number | null } | undefined;
	attached.onData((chunk) => {
		seen += Buffer.from(chunk).toString();
	});
	attached.onExit((code) => {
		ended = { code };
	});
	return {
		until: (text: string) =>
			waitFor(
				() => seen.includes(text),
				() =>
					`${JSON.stringify(text)} on the terminal; ${ended ? `the attachment ended with ${ended.code}` : "the attachment is open"}; seen: ${JSON.stringify(seen.slice(-4000))}`,
			),
	};
}

/** `what` is read when the wait fails, so it can say what was there instead. */
async function waitFor(
	check: () => boolean | Promise<boolean>,
	what: () => string,
	timeoutMs = 30_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	throw new Error(`timed out waiting for ${what()}`);
}
