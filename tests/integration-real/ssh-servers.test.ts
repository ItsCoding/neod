import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	ACCESS_SCRIPT,
	ENROL_SCRIPT,
} from "../../apps/server/src/vault/enrol.js";
import type { PtyAttachment } from "../../packages/host/src/ports.js";
import { spawnTextPty } from "../../packages/host/src/pty-text.js";
import {
	createRealTerminal,
	type ExecResult,
} from "../../packages/host/src/real/terminal.js";
import {
	installServerKey,
	KEY_INSTALL_SCRIPT,
	KEY_REMOVE_SCRIPT,
	removeServerKey,
	testServer,
} from "../../packages/host/src/remote/server-key-install.js";
import {
	makeServerSshFiles,
	probeServerHostKey,
	type ServerEndpoint,
	type ServerHop,
	serverSshArgs,
} from "../../packages/host/src/remote/server-ssh.js";
import { parseHostKey } from "../../packages/host/src/remote/ssh.js";
import { root, run, skipRealHost, sshPort } from "./helpers.js";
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

const exec = (file: string, args: string[]): Promise<ExecResult> =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{ timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error && typeof error.code !== "number") reject(error);
				else resolve({ code: Number(error?.code ?? 0), stdout, stderr });
			},
		);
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
				spawnPty: spawnTextPty,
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
			spawnPty: spawnTextPty,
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
			spawnPty: spawnTextPty,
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
				spawnPty: spawnTextPty,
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
				spawnPty: spawnTextPty,
			});
		await expect(attempt(22, { port: 1 })).rejects.toMatchObject({
			message: "The jump host bastion cannot be reached: connection refused.",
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

	describe("the terminal driver on the server", () => {
		// whatever a test left open is ended here: a failed one must not leave its key files for the next one to find
		const drivers: Array<ReturnType<typeof createRealTerminal>> = [];
		const attachments: PtyAttachment[] = [];
		afterEach(async () => {
			for (const attached of attachments.splice(0)) attached.close();
			for (const driver of drivers.splice(0)) await driver.drain?.();
		});

		/** An attachment with what its terminal said: a wait that fails says what was there instead. */
		const watch = (attached: PtyAttachment) => {
			attachments.push(attached);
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
