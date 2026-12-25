import { execFileSync } from "node:child_process";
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
	run,
	sh,
	sha,
	skipRealHost,
} from "./helpers.js";

const remote = `/var/tmp/neo-uninstall-test-${process.pid}`;
const UNINSTALL = "/opt/neo/uninstall.sh";
const AUTH = "/home/user/.ssh/authorized_keys";
const OTHER_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderPlaceholderUninst1 neo-uninstall-test";

// Stage 74: the services of Drop and of the sign-in from outside, with the sockets Caddy dials.
const PUBLIC_UNITS = [
	"neo-drop-files.service",
	"neo-drop-public.service",
	"neo-drop-public.socket",
	"neo-signin-public.service",
	"neo-signin-public.socket",
].map((unit) => `/etc/systemd/system/${unit}`);

const neoLines = () =>
	sh(`cat ${AUTH}`)
		.split("\n")
		.filter((l) => l.endsWith(" neo-terminal"));
const otherLines = () =>
	sh(`cat ${AUTH}`)
		.split("\n")
		.filter((l) => l !== "" && !l.endsWith(" neo-terminal"));
const tmuxSessions = () => run(["tmux", "-L", "neo", "ls"], "user").out;
const exists = (path: string) => run(["test", "-e", path]).status === 0;

describe.skipIf(skipRealHost)("uninstall.sh", () => {
	let work = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-uninstall-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);

		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
	}, 60 * 60_000);

	afterAll(() => {
		run(["tmux", "-L", "neo", "kill-server"], "user");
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

	it("a fresh install ships the uninstaller and starts a tmux session on neo's socket", () => {
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(exists(UNINSTALL)).toBe(true);
		// there before the uninstall, so their absence after it says something
		for (const path of PUBLIC_UNITS) expect(exists(path), path).toBe(true);
		expect(
			run(
				[
					"bash",
					"-c",
					"tmux -L neo -f /usr/share/neo/tmux.conf new-session -d -s u1 'sleep 600'",
				],
				"user",
			).status,
		).toBe(0);
		expect(tmuxSessions()).toMatch(/^u1:/m);
		// A key that is not neo's sits next to the dev target's own key.
		sh(`printf '%s\\n' '${OTHER_KEY}' >> ${AUTH}`);
		expect(neoLines()).toHaveLength(1);
	}, 300_000);

	it("uninstall stops neo, removes its files and its key, leaves tmux, sshd, the data, caddy, the dns units and the mounts running, and prints how to remove them", () => {
		const others = otherLines();
		const key = sha("/var/lib/neo/secret.key");
		// A share neo-helper would have written: the uninstaller must neither unmount nor delete it, only list it.
		sh(
			"printf '# written by neo-helper\\n[Mount]\\nWhat=192.0.2.9:/volume1/neo\\nWhere=/mnt/neo/demo\\nType=nfs\\n' > /etc/systemd/system/mnt-neo-demo.mount",
		);
		const r = run(["bash", UNINSTALL]);
		expect(r.status, r.err).toBe(0);
		// Left running or installed, each with the way to remove it.
		expect(r.out).toContain("neo-caddy (the gateway): still running");
		expect(r.out).toContain("Remove it: systemctl disable --now neo-caddy");
		expect(r.out).toContain("neo-dns-ts and neo-dns-lan (the private DNS)");
		expect(r.out).toContain("systemctl disable --now neo-dns-ts neo-dns-lan");
		expect(r.out).toContain("tailscale (package, tailscaled and the login)");
		expect(r.out).toContain("mnt-neo-demo.mount");
		expect(r.out).toContain("To remove one by hand");
		expect(r.out).toContain("VM backups already written to a share stay there");
		expect(
			run(["systemctl", "is-active", "--quiet", "neo-caddy.service"]).status,
		).toBe(0);
		expect(exists("/etc/systemd/system/mnt-neo-demo.mount")).toBe(true);
		sh("rm -f /etc/systemd/system/mnt-neo-demo.mount");
		// The helper and the polkit rules of neo go with it.
		for (const path of [
			"/etc/systemd/system/neo-helper.socket",
			"/etc/systemd/system/neo-helper.service",
			// the file services of the file browser (stage 73), with the drop-in that names the login user
			"/etc/systemd/system/neo-files-host.socket",
			"/etc/systemd/system/neo-files-host@.service",
			"/etc/systemd/system/neo-files-host@.service.d",
			"/etc/systemd/system/neo-files-roots.socket",
			"/etc/systemd/system/neo-files-roots@.service",
			"/etc/polkit-1/rules.d/51-neo-gateway.rules",
			...PUBLIC_UNITS,
		])
			expect(exists(path), path).toBe(false);
		expect(r.out).toMatch(/tmux sessions on the neo socket/);
		expect(r.out).toMatch(/u1:/);

		// Gone: the service, its unit, /opt/neo (with the uninstaller itself), the command, neo's tmux config.
		expect(
			run(["systemctl", "is-active", "--quiet", "neo.service"]).status,
		).not.toBe(0);
		expect(
			run(["systemctl", "is-enabled", "--quiet", "neo.service"]).status,
		).not.toBe(0);
		for (const path of [
			"/etc/systemd/system/neo.service",
			// The grant "neo may start neo-job-* units" goes with neo.
			"/etc/polkit-1/rules.d/50-neo-jobs.rules",
			"/opt/neo",
			"/usr/local/bin/neo",
			"/usr/share/neo/tmux.conf",
			"/usr/share/neo",
		]) {
			expect(exists(path), path).toBe(false);
		}

		// Kept: the data, the user, neo.env.
		for (const path of [
			"/var/lib/neo/neo.db",
			"/var/lib/neo/secret.key",
			"/etc/neo/neo.env",
		]) {
			expect(exists(path), path).toBe(true);
		}
		expect(sha("/var/lib/neo/secret.key")).toBe(key);
		expect(run(["id", "neo"]).status).toBe(0);

		// Only neo's line is gone; the other keys and the modes stay.
		expect(neoLines()).toEqual([]);
		expect(otherLines()).toEqual(others);
		expect(sh(`stat -c '%a %U:%G' ${AUTH}`).trim()).toBe("600 user:user");

		// Not touched: the tmux session, sshd, the packages.
		expect(tmuxSessions()).toMatch(/^u1:/m);
		expect(
			run(["systemctl", "is-active", "--quiet", "ssh.service"]).status,
		).toBe(0);
		expect(run(["dpkg", "-s", "tmux"]).status).toBe(0);
		expect(run(["dpkg", "-s", "openssh-server"]).status).toBe(0);
	}, 120_000);

	it("a second run exits 0 and changes nothing", () => {
		const others = otherLines();
		const r = run(["bash", `${remote}/a/neo/install/uninstall.sh`]);
		expect(r.status, r.err).toBe(0);
		expect(otherLines()).toEqual(others);
		expect(exists("/var/lib/neo/neo.db")).toBe(true);
		expect(tmuxSessions()).toMatch(/^u1:/m);
	});

	it("without --yes, --purge-data removes nothing unless DELETE is typed", () => {
		// /opt/neo is gone after the uninstall above, so the copy in the release is the one that runs.
		const refused = run([
			"bash",
			"-c",
			`echo nope | bash ${remote}/a/neo/install/uninstall.sh --purge-data`,
		]);
		expect(refused.status).not.toBe(0);
		expect(refused.err).toMatch(/not confirmed/);
		expect(exists("/var/lib/neo/secret.key")).toBe(true);
		expect(exists("/etc/neo/neo.env")).toBe(true);
		expect(run(["id", "neo"]).status).toBe(0);
	});

	it("install works again after an uninstall that kept the data", () => {
		const key = sha("/var/lib/neo/secret.key");
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(sha("/var/lib/neo/secret.key")).toBe(key);
		// No owner was set up in this test, so a fresh setup link is right; the secret key is kept (checked above).
		expect(r.out).toMatch(/setup\?token=/);
		expect(r.out).not.toMatch(/RECOVERY CODE/);
		expect(r.out).toMatch(/verify: \d+ passed, 0 failed/);
		expect(neoLines()).toHaveLength(1);
		expect(otherLines().length).toBeGreaterThan(0);
		expect(
			run(["systemctl", "is-active", "--quiet", "neo.service"]).status,
		).toBe(0);
	}, 300_000);

	it("--purge-data --yes removes the data, the user and neo's key line", () => {
		const r = run(["bash", UNINSTALL, "--purge-data", "--yes"]);
		expect(r.status, r.err).toBe(0);
		expect(exists("/var/lib/neo")).toBe(false);
		expect(exists("/etc/neo")).toBe(false);
		expect(exists("/opt/neo")).toBe(false);
		expect(run(["id", "neo"]).status).not.toBe(0);
		expect(run(["getent", "group", "neo"]).status).not.toBe(0);
		expect(neoLines()).toEqual([]);
		expect(otherLines().length).toBeGreaterThan(0);
		// The service that ran in between (terminal feature on) adopts a session found on neo's socket by renaming it
		// to neo-<id>; it is the same session, still running.
		expect(tmuxSessions()).toMatch(/^(u1|neo-[a-z0-9]{10}):/m);
	});

	it("a run on a host without neo exits 0 with a message", () => {
		const r = run([
			"bash",
			`${remote}/a/neo/install/uninstall.sh`,
			"--purge-data",
			"--yes",
		]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toMatch(/not installed/);
	});

	it("install works again after a purge", () => {
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toMatch(/setup\?token=/);
		expect(r.out).toMatch(/verify: \d+ passed, 0 failed/);
		expect(run(["bash", `${remote}/a/neo/install/verify.sh`]).status).toBe(0);
	}, 300_000);
});
