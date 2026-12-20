import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	install,
	ok,
	type Result,
	releaseTarball,
	removeNeo,
	root,
	run,
	sh,
	sha,
	skipRealHost,
} from "./helpers.js";

// Findings of the phase 0b review that need a real host: the login user's home is not trusted (I-3), a lost secret.key
// is never replaced (I-1), the marker line (M-5), sshd checks (M-7), the question for the login user (M-8), and a
// purge with a process of neo still running (M-16).

const remote = `/var/tmp/neo-hardening-test-${process.pid}`;
const HOME = "/home/user";
const AUTH = `${HOME}/.ssh/authorized_keys`;
const VICTIM_DIR = "/var/tmp/neo-victim-dir";
const VICTIM_FILE = "/var/tmp/neo-victim-file";
const UNINSTALL = "/opt/neo/uninstall.sh";
const RECOVERY = /([0-9a-f]{8}-){7}[0-9a-f]{8}/;
const NEO_LINE =
	/^from="127\.0\.0\.1,::1",restrict,pty,port-forwarding ssh-ed25519 [A-Za-z0-9+/]+=* neo-terminal$/;
const LOST =
	"secret.key is missing but sealed secrets exist: restore secret.key from backup, or run `sudo neo secrets recover`";

const neoLines = () =>
	sh(`cat ${AUTH}`)
		.split("\n")
		.filter((l) => l.endsWith(" neo-terminal"));
const otherLines = () =>
	sh(`cat ${AUTH}`)
		.split("\n")
		.filter((l) => l !== "" && !l.endsWith(" neo-terminal"));
const exists = (path: string) => run(["test", "-e", path]).status === 0;
const isLink = (path: string) => run(["test", "-L", path]).status === 0;

function runInput(args: string[], input: string): Result {
	const r = spawnSync("docker", ["exec", "-i", container, ...args], {
		encoding: "utf8",
		input,
		timeout: 240_000,
	});
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** Root-owned things the login user must never be able to change through its home directory. */
function plantVictims() {
	sh(
		`rm -rf ${VICTIM_DIR} ${VICTIM_FILE}; mkdir ${VICTIM_DIR}; ` +
			`printf '%s\\n' 'ssh-ed25519 AAAAvictim neo-terminal' > ${VICTIM_DIR}/authorized_keys; ` +
			`echo root-secret > ${VICTIM_DIR}/secret; echo root-owned > ${VICTIM_FILE}; ` +
			`chown -R root:root ${VICTIM_DIR} ${VICTIM_FILE}; chmod 0755 ${VICTIM_DIR}; ` +
			`chmod 0644 ${VICTIM_DIR}/authorized_keys ${VICTIM_DIR}/secret ${VICTIM_FILE}`,
	);
}
/** Owner, mode, size, mtime, content hash and the directory listing of the victims. */
const victims = () =>
	sh(
		`stat -c '%n %a %U:%G %s %Y' ${VICTIM_DIR} ${VICTIM_DIR}/* ${VICTIM_FILE}; ` +
			`sha256sum ${VICTIM_DIR}/* ${VICTIM_FILE}; ls -A ${VICTIM_DIR}`,
	);

const swapSshDir = () =>
	sh(`mv ${HOME}/.ssh ${HOME}/.ssh.real && ln -s ${VICTIM_DIR} ${HOME}/.ssh`);
const restoreSshDir = () =>
	sh(`rm -f ${HOME}/.ssh && mv ${HOME}/.ssh.real ${HOME}/.ssh`);
const swapAuthFile = () =>
	sh(`mv ${AUTH} ${AUTH}.real && ln -s ${VICTIM_FILE} ${AUTH}`);
const restoreAuthFile = () => sh(`rm -f ${AUTH} && mv ${AUTH}.real ${AUTH}`);

// The login user's script is in two places (the installer's stage and the uninstaller); they must stay the same text.
describe("the authorized_keys script", () => {
	const block = (file: string) => {
		const text = readFileSync(join(root, "install", file), "utf8");
		return /# BEGIN authkeys[^\n]*\n([\s\S]*?)# END authkeys/.exec(text)?.[1];
	};
	it("is the same in stage 60 and in uninstall.sh", () => {
		const stage = block("stages/60-terminal-host.sh");
		expect(stage).toContain("NEO_AUTHKEYS_SCRIPT=");
		expect(block("uninstall.sh")).toBe(stage);
	});
});

describe.skipIf(skipRealHost)("review fixes on a real host", () => {
	let work = "";
	let recoveryCode = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-hardening-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		for (const helper of ["decrypt-ssh-key.mjs", "retag-ssh-key.mjs"]) {
			execFileSync("docker", [
				"cp",
				join(root, "tests", "integration-real", helper),
				`${container}:/var/tmp/${helper}`,
			]);
		}
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		recoveryCode = RECOVERY.exec(r.out)?.[0] ?? "";
		expect(recoveryCode).not.toBe("");
	}, 60 * 60_000);

	afterAll(() => {
		// Whatever a test left behind: the dev target's own ssh access must be as it was.
		run([
			"bash",
			"-c",
			`[ -d ${HOME}/.ssh.real ] && { rm -rf ${HOME}/.ssh; mv ${HOME}/.ssh.real ${HOME}/.ssh; }; ` +
				`[ -e ${AUTH}.real ] && { rm -f ${AUTH}; mv ${AUTH}.real ${AUTH}; }; ` +
				`[ -e ${AUTH}.orig ] && { rm -f ${AUTH}; mv ${AUTH}.orig ${AUTH}; }; ` +
				`rm -f /etc/ssh/sshd_config.d/zz-neo-test.conf ${HOME}/.ssh/.authorized_keys.neo-new ${AUTH}.race; ` +
				`rm -rf ${VICTIM_DIR} ${VICTIM_FILE} /var/tmp/retag-ssh-key.mjs /var/tmp/decrypt-ssh-key.mjs /var/tmp/neo-race.sh /var/tmp/neo-race.done /var/tmp/neo-race.stop;` +
				"userdel -r bob 2>/dev/null; true",
		]);
		run([
			"bash",
			`${remote}/a/neo/install/uninstall.sh`,
			"--purge-data",
			"--yes",
		]);
		removeNeo();
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 120_000);

	describe("I-3: root never writes through the login user's home", () => {
		const installA = () => install(`${remote}/a`);

		it("install refuses a ~/.ssh that is a symlink to a root-owned directory and changes nothing there", () => {
			plantVictims();
			const before = victims();
			swapSshDir();
			try {
				const r = installA();
				expect(r.status).not.toBe(0);
				expect(r.err).toMatch(/symlink/);
				expect(victims()).toBe(before);
			} finally {
				restoreSshDir();
			}
			expect(installA().status).toBe(0);
		}, 300_000);

		it("N-1: verify.sh does not hang on an authorized_keys that is a named pipe, and reports the problem", () => {
			sh(
				`cp -a ${AUTH} ${AUTH}.orig && rm -f ${AUTH} && mkfifo ${AUTH} && chown user:user ${AUTH}`,
			);
			try {
				// run() kills and throws after 60 s: a hang would fail the test.
				const v = run(
					["bash", `${remote}/a/neo/install/verify.sh`],
					undefined,
					60_000,
				);
				expect(v.status).not.toBe(0);
				expect(v.out + v.err).toMatch(/authorized_keys has one neod key/);
			} finally {
				sh(`rm -f ${AUTH} && mv ${AUTH}.orig ${AUTH}`);
			}
			expect(run(["bash", `${remote}/a/neo/install/verify.sh`]).status).toBe(0);
		}, 180_000);

		it("N-2: every runuser call in the installer runs in its own session, except the interactive neo wrapper", () => {
			const files = [
				"install/verify.sh",
				"install/uninstall.sh",
				"install/stages/60-terminal-host.sh",
			];
			for (const file of files) {
				const calls = readFileSync(join(root, file), "utf8")
					.split("\n")
					// Lines that run it; comments and echo/log hints that only print the text are not calls.
					.filter(
						(l) =>
							/runuser -u/.test(l) && !/^\s*(#|echo|log|warn|die)\b/.test(l),
					);
				expect(calls.length, file).toBeGreaterThan(0);
				for (const call of calls)
					expect(call, `${file}: ${call.trim()}`).toMatch(
						/setsid --wait runuser -u/,
					);
			}
			// ...and it really is another session than the installer's.
			const ids = sh(
				"outer=$(ps -o sid= -p $$ | tr -d ' '); inner=$(setsid --wait runuser -u user -- sh -c 'ps -o sid= -p $$' | tr -d ' '); echo \"$outer $inner\"",
			)
				.trim()
				.split(" ");
			expect(ids).toHaveLength(2);
			expect(ids[0]).not.toBe(ids[1]);
		});

		it("install refuses an authorized_keys that is a symlink to a root-owned file and changes nothing there", () => {
			plantVictims();
			const before = victims();
			swapAuthFile();
			try {
				const r = installA();
				expect(r.status).not.toBe(0);
				expect(r.err).toMatch(/symlink/);
				expect(victims()).toBe(before);
			} finally {
				restoreAuthFile();
			}
			expect(installA().status).toBe(0);
		}, 300_000);

		it("a symlink planted where the temp file goes is replaced, not followed", () => {
			plantVictims();
			const before = victims();
			// A tampered neo line forces a rewrite, which goes through the temp file.
			sh(
				`printf '%s\\n' 'ssh-ed25519 AAAAEvilEvilEvilEvilEvil1 neo-terminal' >> ${AUTH}; ` +
					`runuser -u user -- ln -s ${VICTIM_FILE} ${HOME}/.ssh/.authorized_keys.neo-new`,
			);
			const r = installA();
			expect(r.status, r.err).toBe(0);
			expect(victims()).toBe(before);
			expect(isLink(`${HOME}/.ssh/.authorized_keys.neo-new`)).toBe(false);
			expect(neoLines()).toHaveLength(1);
			expect(neoLines()[0]).toMatch(NEO_LINE);
			expect(isLink(AUTH)).toBe(false);
		}, 300_000);

		it("what root writes ends up owned by the login user with the right modes", () => {
			expect(sh(`stat -c '%a %U:%G' ${HOME}/.ssh ${AUTH}`).trim()).toBe(
				"700 user:user\n600 user:user",
			);
			expect(exists(`${HOME}/.ssh/.authorized_keys.neo-new`)).toBe(false);
		});

		it("a login user who swaps ~/.ssh and authorized_keys while the installer runs cannot reach root-owned files", () => {
			plantVictims();
			const before = victims();
			const authOther = otherLines();
			sh(`cp -a ${AUTH} ${AUTH}.orig`);
			ok(["rm", "-f", "/var/tmp/neo-race.done", "/var/tmp/neo-race.stop"]);
			// The attacker is the login user: until told to stop it flips authorized_keys between the real file and a
			// symlink to a root-owned file, and keeps a symlink on the temp name. (Swapping the directory itself is the
			// static test above.) This is a probe, not a proof: the race is narrow. The proof is that root no longer
			// opens, chowns or chmods anything in the home directory.
			const script = [
				"while [ ! -e /var/tmp/neo-race.stop ]; do",
				`  ln -sf ${VICTIM_FILE} ${HOME}/.ssh/.authorized_keys.neo-new`,
				`  mv ${AUTH} ${AUTH}.race 2>/dev/null && { ln -s ${VICTIM_FILE} ${AUTH}; rm -f ${AUTH}; mv ${AUTH}.race ${AUTH}; }`,
				"done",
				`rm -f ${HOME}/.ssh/.authorized_keys.neo-new`,
				"touch /var/tmp/neo-race.done",
			].join("\n");
			sh(
				`cat > /var/tmp/neo-race.sh <<'EOF'\n${script}\nEOF\nchown user /var/tmp/neo-race.sh`,
			);
			execFileSync("docker", [
				"exec",
				"-d",
				"-u",
				"user",
				container,
				"sh",
				"/var/tmp/neo-race.sh",
			]);
			// The installer may fail or succeed under attack, either is fine. It may not touch the victims.
			for (let i = 0; i < 3; i++) installA();
			ok(["touch", "/var/tmp/neo-race.stop"]);
			for (let i = 0; i < 60 && !exists("/var/tmp/neo-race.done"); i++) {
				spawnSync("sleep", ["1"]);
			}
			expect(exists("/var/tmp/neo-race.done")).toBe(true);
			expect(victims()).toBe(before);
			// The attacker may have left its own authorized_keys as a symlink (its own file, so its own problem; the next
			// install would refuse it). Put the file back, and a clean run succeeds.
			sh(
				`rm -f ${AUTH} ${AUTH}.race ${HOME}/.ssh/.authorized_keys.neo-new && mv ${AUTH}.orig ${AUTH}`,
			);
			expect(isLink(`${HOME}/.ssh`)).toBe(false);
			expect(installA().status).toBe(0);
			expect(neoLines()).toHaveLength(1);
			expect(otherLines()).toEqual(authOther);
		}, 600_000);
	});

	describe("M-5: neo's line is found by the marker, whatever comment the key has", () => {
		it("a default key with another comment is written with the marker comment and replaces the old line", () => {
			const before = neoLines();
			expect(before).toHaveLength(1);
			sh(
				"runuser -u neo -- /opt/neo/node/bin/node /var/tmp/retag-ssh-key.mjs imported-by-hand",
			);
			try {
				expect(ok(["neo", "keygen", "--default"]).split("\n")[0]).toMatch(
					/ imported-by-hand$/,
				);
				const r = install(`${remote}/a`);
				expect(r.status, r.err).toBe(0);
				expect(neoLines()).toEqual(before);
				expect(sh(`cat ${AUTH}`)).not.toContain("imported-by-hand");
				const v = run(["bash", `${remote}/a/neo/install/verify.sh`]);
				expect(v.status, v.out).toBe(0);
			} finally {
				sh(
					"runuser -u neo -- /opt/neo/node/bin/node /var/tmp/retag-ssh-key.mjs neo-terminal",
				);
			}
		}, 300_000);
	});

	describe("M-7: sshd", () => {
		afterAll(() => {
			run(["rm", "-f", "/etc/ssh/sshd_config.d/zz-neo-test.conf"]);
		});

		it("says so when the installer has to enable sshd, and not when it was already on", () => {
			sh("systemctl disable --now ssh.service ssh.socket 2>/dev/null; true");
			const r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(r.out).toMatch(
				/sshd was not running or not enabled: the installer enabled and started it/,
			);
			expect(
				run(["systemctl", "is-active", "--quiet", "ssh.service"]).status,
			).toBe(0);
			expect(
				run(["systemctl", "is-enabled", "--quiet", "ssh.service"]).status,
			).toBe(0);
			// Already running and enabled: no such line.
			const again = install(`${remote}/a`);
			expect(again.status, again.err).toBe(0);
			expect(again.out).not.toMatch(/sshd was (not running|installed by)/);
		}, 300_000);

		it("warns, without failing, when sshd would not take the key", () => {
			sh(
				"printf '%s\\n' 'PubkeyAuthentication no' 'AuthorizedKeysFile /nonexistent/%u' 'AllowUsers nobody-else' > /etc/ssh/sshd_config.d/zz-neo-test.conf",
			);
			const r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(r.err).toMatch(/PubkeyAuthentication off/);
			expect(r.err).toMatch(/does not read ~\/\.ssh\/authorized_keys/);
			expect(r.err).toMatch(/limits who can log in/);
			sh("rm -f /etc/ssh/sshd_config.d/zz-neo-test.conf");
			const clean = install(`${remote}/a`);
			expect(clean.status, clean.err).toBe(0);
			expect(clean.err).not.toMatch(
				/PubkeyAuthentication|does not read|limits who/,
			);
		}, 300_000);
	});

	describe("M-8: the login user is confirmed on a terminal", () => {
		const prompt =
			/neod will log in over ssh as bob \(sudo-capable\)\. Continue\? \[Y\/n\]/;
		// script(1) gives the installer a pseudo terminal as stdin.
		const onTerminal = (answer: string, ...flags: string[]) =>
			runInput(
				[
					"script",
					"-qec",
					`bash ${remote}/a/neo/install/install.sh --allow-tcg --skip-bridge ${flags.join(" ")}`,
					"/dev/null",
				],
				answer,
			);
		const loginUser = () =>
			sh("grep '^NEO_LOGIN_USER=' /etc/neo/neo.env").trim();

		it("without --yes on a terminal it asks, and a no changes nothing", () => {
			sh(
				// A bob (and /home/bob) left by an earlier run on a reused container would make the no-.ssh check fail.
				"userdel -r bob >/dev/null 2>&1; rm -rf /home/bob; useradd --create-home --uid 1001 --shell /bin/bash bob",
			);
			const hash = sha(AUTH);
			const r = onTerminal("n\n", "--login-user", "bob");
			expect(r.out).toMatch(prompt);
			expect(r.status).not.toBe(0);
			expect(r.err + r.out).toMatch(/not confirmed/);
			expect(loginUser()).toBe("NEO_LOGIN_USER=user");
			expect(sha(AUTH)).toBe(hash);
			expect(exists("/home/bob/.ssh")).toBe(false);
		}, 300_000);

		it("a yes (or Enter) goes on", () => {
			const r = onTerminal("\n", "--login-user", "bob");
			expect(r.out).toMatch(prompt);
			expect(r.status, r.out + r.err).toBe(0);
			expect(loginUser()).toBe("NEO_LOGIN_USER=bob");
			expect(
				sh("grep -c ' neo-terminal$' /home/bob/.ssh/authorized_keys").trim(),
			).toBe("1");
		}, 300_000);

		it("the account that is already the login user is not asked again", () => {
			const r = onTerminal("", "--login-user", "bob");
			expect(r.out).not.toMatch(/Continue\?/);
			expect(r.status, r.out + r.err).toBe(0);
		}, 300_000);

		it("without a terminal and without --yes it does not ask", () => {
			const r = run([
				"bash",
				`${remote}/a/neo/install/install.sh`,
				"--allow-tcg",
				"--skip-bridge",
				"--login-user",
				"user",
			]);
			expect(r.status, r.err).toBe(0);
			expect(r.out + r.err).not.toMatch(/Continue\?/);
			expect(loginUser()).toBe("NEO_LOGIN_USER=user");
			expect(neoLines()).toHaveLength(1);
			expect(
				sh(
					"grep -c ' neo-terminal$' /home/bob/.ssh/authorized_keys || true",
				).trim(),
			).toBe("0");
		}, 300_000);
	});

	describe("I-1 and M-9: a lost secret.key is never replaced", () => {
		const KEY = "/var/lib/neo/secret.key";
		const BLOB = `${KEY}.recovery`;

		it("a re-run without secret.key stops, and neither the blob nor the database changes", () => {
			const key = sh(`cat ${KEY}`);
			const blob = sha(BLOB);
			const db = sh("stat -c %i /var/lib/neo/neo.db");
			sh(`cp -a ${KEY} /var/tmp/neo-key.bak; rm -f ${KEY}`);
			try {
				const r = install(`${remote}/a`);
				expect(r.status).not.toBe(0);
				expect(r.err).toContain(LOST);
				expect(r.out).not.toMatch(RECOVERY);
				expect(exists(KEY)).toBe(false);
				expect(exists(`${KEY}.new`)).toBe(false);
				expect(sha(BLOB)).toBe(blob);
				expect(sh("stat -c %i /var/lib/neo/neo.db")).toBe(db);

				// A wrong code writes nothing.
				const wrong = runInput(
					["neo", "secrets", "recover"],
					"00000000-00000000-00000000-00000000-00000000-00000000-00000000-00000000\n",
				);
				expect(wrong.status).not.toBe(0);
				expect(wrong.err).toMatch(/does not open/);
				expect(exists(KEY)).toBe(false);

				// The right code restores the same key.
				const good = runInput(
					["neo", "secrets", "recover"],
					`${recoveryCode}\n`,
				);
				expect(good.status, good.err).toBe(0);
				expect(sh(`cat ${KEY}`)).toBe(key);
				expect(sh(`stat -c '%a %U:%G' ${KEY}`).trim()).toBe("600 neo:neo");
				expect(sha(BLOB)).toBe(blob);

				// It does not run over a key that is there.
				const again = runInput(
					["neo", "secrets", "recover"],
					`${recoveryCode}\n`,
				);
				expect(again.status).not.toBe(0);
				expect(again.err).toMatch(/exists/);
				expect(sh(`cat ${KEY}`)).toBe(key);
			} finally {
				if (!exists(KEY)) sh(`cp -a /var/tmp/neo-key.bak ${KEY}`);
				sh("rm -f /var/tmp/neo-key.bak");
			}
		}, 300_000);

		it("the restored key decrypts the ssh key that was already in the database", () => {
			const pem = sh(
				"runuser -u neo -- /opt/neo/node/bin/node /var/tmp/decrypt-ssh-key.mjs",
			);
			expect(pem).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
			const r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(r.out).not.toMatch(RECOVERY);
		}, 300_000);

		it("a lost key and a lost blob, with a key in the database, also stop the installer", () => {
			sh(
				`cp -a ${KEY} /var/tmp/neo-key.bak; cp -a ${BLOB} /var/tmp/neo-blob.bak; rm -f ${KEY} ${BLOB}`,
			);
			try {
				const r = install(`${remote}/a`);
				expect(r.status).not.toBe(0);
				expect(r.err).toContain(LOST);
				expect(exists(KEY)).toBe(false);
				expect(exists(BLOB)).toBe(false);
			} finally {
				sh(
					`cp -a /var/tmp/neo-key.bak ${KEY}; cp -a /var/tmp/neo-blob.bak ${BLOB}; rm -f /var/tmp/neo-key.bak /var/tmp/neo-blob.bak`,
				);
			}
			expect(install(`${remote}/a`).status).toBe(0);
		}, 300_000);
	});

	describe("uninstall", () => {
		it("I-3: refuses a ~/.ssh or authorized_keys that is a symlink to a root-owned file, and changes nothing there", () => {
			plantVictims();
			const before = victims();
			swapAuthFile();
			try {
				const r = run(["bash", UNINSTALL]);
				expect(r.status).not.toBe(0);
				expect(r.err).toMatch(/symlink/);
				expect(victims()).toBe(before);
			} finally {
				restoreAuthFile();
			}
			swapSshDir();
			try {
				const r = run(["bash", UNINSTALL]);
				expect(r.status).not.toBe(0);
				expect(r.err).toMatch(/symlink/);
				expect(victims()).toBe(before);
			} finally {
				restoreSshDir();
			}
		}, 300_000);

		it("I-3: a symlink planted where the temp file goes is replaced, and neo's line is removed", () => {
			plantVictims();
			const before = victims();
			const others = otherLines();
			expect(neoLines()).toHaveLength(1);
			sh(
				`runuser -u user -- ln -s ${VICTIM_FILE} ${HOME}/.ssh/.authorized_keys.neo-new`,
			);
			const r = run(["bash", UNINSTALL]);
			expect(r.status, r.err).toBe(0);
			expect(victims()).toBe(before);
			expect(isLink(`${HOME}/.ssh/.authorized_keys.neo-new`)).toBe(false);
			expect(neoLines()).toEqual([]);
			expect(otherLines()).toEqual(others);
			expect(sh(`stat -c '%a %U:%G' ${AUTH}`).trim()).toBe("600 user:user");
		}, 300_000);

		it("M-16: --purge-data works while a process of neo still runs", () => {
			const r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			execFileSync("docker", [
				"exec",
				"-d",
				"-u",
				"neo",
				container,
				"sleep",
				"6001",
			]);
			expect(run(["pgrep", "-u", "neo", "-f", "sleep 6001"]).status).toBe(0);
			const p = run(["bash", UNINSTALL, "--purge-data", "--yes"]);
			expect(p.status, p.err).toBe(0);
			expect(p.err).not.toMatch(/could not delete/);
			expect(run(["pgrep", "-f", "sleep 6001"]).status).not.toBe(0);
			expect(run(["id", "neo"]).status).not.toBe(0);
			for (const path of ["/opt/neo", "/var/lib/neo", "/etc/neo"]) {
				expect(exists(path), path).toBe(false);
			}
			expect(neoLines()).toEqual([]);
		}, 300_000);
	});
});
