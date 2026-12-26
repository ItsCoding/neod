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
	removeGateway,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// Stage 75 (install/stages/75-gateway.sh) on the dev target: Caddy as neo-caddy on a unix admin socket, the directories,
// the accounts and the polkit rule. First the cases that need no gateway (--skip-gateway, a taken port), then one real
// install and everything it must have left.
const remote = `/var/tmp/neo-gateway-stage-test-${process.pid}`;
const INSTALL = `${remote}/neo/install`;
const SOCKET = "/run/neo-caddy/admin.sock";
const TOKEN_DIR = "/var/lib/neo-gateway/caddy";

const asNeo = (...args: string[]) =>
	run(["runuser", "-u", "neo", "--", ...args]);
const adminGet = (user: string) =>
	run(
		[
			"curl",
			"-sS",
			"--max-time",
			"8",
			"--unix-socket",
			SOCKET,
			"http://localhost/config/",
		],
		user,
	);
const mainPid = (unit: string) =>
	sh(`systemctl show ${unit} --property MainPID --value`).trim();

/** Runs the stage the way install.sh sources it. */
const stage = (skip: boolean) =>
	run([
		"bash",
		"-c",
		`set -euo pipefail; HERE=${INSTALL}; RELEASE_SRC=${remote}/neo; SKIP_GATEWAY=${skip ? 1 : 0}; NEO_RESTART=0; . $HERE/lib.sh; . $HERE/stages/75-gateway.sh`,
	]);

describe.skipIf(skipRealHost)("gateway stage (Caddy, accounts, polkit)", () => {
	let work = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-gateway-stage-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		removeGateway();
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
	}, 15 * 60_000);

	afterAll(() => {
		run([
			"bash",
			`${remote}/neo/install/uninstall.sh`,
			"--purge-data",
			"--yes",
		]);
		removeNeo();
		removeGateway();
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 300_000);

	it("the stage refuses when port 443 is already taken, before it changes anything", () => {
		// The stage needs the accounts of stage 20 only for the group; the check comes first.
		sh(
			"systemctl stop ct-port-holder.service 2>/dev/null; systemctl reset-failed ct-port-holder.service 2>/dev/null; true",
		);
		sh(
			"systemd-run --quiet --collect --unit=ct-port-holder --property=Type=simple socat TCP-LISTEN:443,reuseaddr,fork /dev/null",
		);
		try {
			sh(
				"for i in 1 2 3 4 5 6 7 8 9 10; do ss -H -ltn | grep -q ':443 ' && break; sleep 0.5; done",
			);
			const r = stage(false);
			expect(r.status).not.toBe(0);
			expect(r.err).toContain("port 80 or 443 is already in use");
			expect(
				run(["test", "-e", "/etc/systemd/system/neo-caddy.service"]).status,
			).not.toBe(0);
			expect(run(["getent", "passwd", "neo-caddy"]).status).not.toBe(0);
		} finally {
			sh("systemctl stop ct-port-holder.service || true");
		}
	});

	it(
		"--skip-gateway installs no unit, directory or rule (only the account Drop needs), and the neo service still starts",
		() => {
			// stage 77 installs the same polkit rule for cloudflared's unit (a host without the gateway needs it), so it is left out too
			const r = install(remote, "--skip-gateway", "--no-cloudflared");
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("gateway: skipped (--skip-gateway)");
			for (const path of [
				"/etc/systemd/system/neo-caddy.service",
				"/opt/neo/caddy",
				"/var/lib/neo-gateway",
				"/var/lib/neo-caddy",
				"/etc/polkit-1/rules.d/51-neo-gateway.rules",
			])
				expect(run(["test", "-e", path]).status, path).not.toBe(0);
			// The account neo-caddy owns Drop's public socket: stage 74 makes it when it is missing, with or without the gateway
			// (install/stages/74-drop.sh), so it is there; what the gateway adds (the unit, binary and folders above) is not.
			expect(run(["getent", "passwd", "neo-caddy"]).status).toBe(0);
			// ReadWritePaths names a directory that does not exist here; the "-" keeps the unit startable.
			expect(
				sh(
					"systemctl show neo.service --property ReadWritePaths --value",
				).trim(),
			).toBe(
				"/var/lib/neo -/var/lib/neo-gateway -/var/lib/neonotesnas -/var/lib/neomemorynas -/run/neo-drop -/run/neo-signin /srv/stacks",
			);
			expect(sh("systemctl is-active neo.service").trim()).toBe("active");
		},
		15 * 60_000,
	);

	it(
		"the installer sets up Caddy, and verify.sh passes",
		() => {
			const r = install(remote);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("installed neo-caddy.service");
			expect(r.out).toMatch(/PASS {2}neo-caddy\.service is active/);
			expect(r.out).toMatch(/verify: \d+ passed, 0 failed/);
		},
		15 * 60_000,
	);

	it("caddy runs as neo-caddy and listens on no TCP port after install", () => {
		const pid = mainPid("neo-caddy.service");
		expect(Number(pid)).toBeGreaterThan(0);
		expect(sh(`ps -o user= -p ${pid}`).trim()).toBe("neo-caddy");
		expect(sh(`ps -o args= -p ${pid}`)).toContain(
			"/opt/neo/caddy/caddy run --resume --config /usr/share/neo/caddy-bootstrap.json",
		);
		// Only sshd's and neo's own ports may be there; nothing of Caddy's (80, 443, 2019).
		const listening = sh("ss -H -ltnp");
		expect(listening).not.toMatch(/"caddy"/);
		expect(listening).not.toMatch(/:(80|443|2019)\s/);
	});

	it("the admin socket is neo-caddy:neo-caddy 0660 in a 0750 directory", () => {
		expect(sh(`stat -c '%a %U:%G' ${SOCKET}`).trim()).toBe(
			"660 neo-caddy:neo-caddy",
		);
		expect(sh("stat -c '%a %U:%G' /run/neo-caddy").trim()).toBe(
			"750 neo-caddy:neo-caddy",
		);
	});

	it("neo can GET /config/ over the socket, user and nobody cannot connect", () => {
		const viaNeo = adminGet("neo");
		expect(viaNeo.status, viaNeo.err).toBe(0);
		expect(viaNeo.out).toContain("unix//run/neo-caddy/admin.sock|0660");
		// curl exit 7: could not connect (permission denied on the socket or its directory).
		expect(adminGet("user").status).toBe(7);
		expect(adminGet("nobody").status).toBe(7);
	});

	it("neo.service runs with the group neo-caddy, so its own process reaches the socket", () => {
		const gid = sh("getent group neo-caddy | cut -d: -f3").trim();
		const pid = mainPid("neo.service");
		const groups = sh(`awk '/^Groups:/ { print }' /proc/${pid}/status`);
		expect(groups.split(/\s+/)).toContain(gid);
	});

	it("the token directory is 2750 neo:neo-caddy and the dns directory 2750 neo:neo-dns", () => {
		expect(sh(`stat -c '%a %U:%G' ${TOKEN_DIR}`).trim()).toBe(
			"2750 neo:neo-caddy",
		);
		expect(sh("stat -c '%a %U:%G' /var/lib/neo-gateway/dns").trim()).toBe(
			"2750 neo:neo-dns",
		);
		expect(sh("stat -c '%a %U:%G' /var/lib/neo-gateway").trim()).toBe(
			"755 root:root",
		);
		expect(sh("stat -c '%a %U:%G' /var/lib/neo-caddy").trim()).toBe(
			"700 neo-caddy:neo-caddy",
		);
	});

	it("neo-caddy cannot read neo's state, and the unit scores well in systemd-analyze security", () => {
		const r = run([
			"runuser",
			"-u",
			"neo-caddy",
			"--",
			"cat",
			"/var/lib/neo/neo.db",
		]);
		expect(r.status).not.toBe(0);
		const score = run(["systemd-analyze", "security", "neo-caddy.service"]);
		const match =
			/Overall exposure level for neo-caddy\.service: ([\d.]+)/.exec(score.out);
		expect(match, score.out).not.toBeNull();
		console.log(`systemd-analyze security neo-caddy.service: ${match?.[1]}`);
		expect(Number(match?.[1])).toBeLessThan(4.0);
	});

	it("polkit lets neo restart neo-caddy but not ssh.service nor start neo-caddy-x.service", () => {
		const before = mainPid("neo-caddy.service");
		const restart = asNeo(
			"systemctl",
			"--no-ask-password",
			"restart",
			"neo-caddy.service",
		);
		expect(restart.status, restart.err).toBe(0);
		const after = mainPid("neo-caddy.service");
		expect(after).not.toBe(before);
		expect(sh("systemctl is-active neo-caddy.service").trim()).toBe("active");
		// The socket is back (RuntimeDirectory is kept across a restart of the unit).
		expect(run(["test", "-S", SOCKET]).status).toBe(0);

		const ssh = asNeo(
			"systemctl",
			"--no-ask-password",
			"restart",
			"ssh.service",
		);
		expect(ssh.status).not.toBe(0);
		expect(ssh.err).toMatch(/authentication|denied|not authorized/i);

		// A decoy whose name only starts like the allowed one: the rule is an exact list, not a prefix.
		sh(
			"printf '[Service]\\nExecStart=/bin/sleep 600\\n' > /etc/systemd/system/neo-caddy-x.service && systemctl daemon-reload",
		);
		const decoy = asNeo(
			"systemctl",
			"--no-ask-password",
			"start",
			"neo-caddy-x.service",
		);
		expect(decoy.status).not.toBe(0);
		expect(decoy.err).toMatch(/authentication|denied|not authorized/i);
		expect(
			sh("systemctl is-active neo-caddy-x.service || true").trim(),
		).not.toBe("active");
		// Other verbs on the allowed unit are not granted either.
		const kill = asNeo(
			"systemctl",
			"--no-ask-password",
			"kill",
			"neo-caddy.service",
		);
		expect(kill.status).not.toBe(0);
		const helper = asNeo(
			"systemctl",
			"--no-ask-password",
			"restart",
			"neo-helper.service",
		);
		expect(helper.status).not.toBe(0);
		sh(
			"rm -f /etc/systemd/system/neo-caddy-x.service && systemctl daemon-reload",
		);
	});

	it(
		"a re-run of the installer changes nothing about the gateway",
		() => {
			const pid = mainPid("neo-caddy.service");
			const r = install(remote);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("gateway: no change");
			expect(mainPid("neo-caddy.service")).toBe(pid);
		},
		15 * 60_000,
	);

	it("a new binary is installed and restarts caddy; the same one does not", () => {
		const pid = mainPid("neo-caddy.service");
		// Same bytes: nothing happens. Different bytes: replaced and restarted.
		sh(
			`cp ${remote}/neo/caddy/caddy ${remote}/neo/caddy/caddy.orig && printf 'x' >> ${remote}/neo/caddy/caddy`,
		);
		try {
			const r = stage(false);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("installed Caddy");
		} finally {
			sh(`mv -f ${remote}/neo/caddy/caddy.orig ${remote}/neo/caddy/caddy`);
		}
		expect(mainPid("neo-caddy.service")).not.toBe(pid);
		const back = stage(false);
		expect(back.status, back.err + back.out).toBe(0);
		expect(sh("systemctl is-active neo-caddy.service").trim()).toBe("active");
	}, 120_000);

	it("the uninstaller leaves neo-caddy running, takes neo out of its group and drops the panel's route, and it survives a restart without /opt/neo", () => {
		// What neo's gateway would have loaded: a route with the panel's @id (the others stay).
		const panelRoute = (id: string | null, host: string) => ({
			...(id ? { "@id": id } : {}),
			match: [{ host: [host] }],
			handle: [{ handler: "static_response", body: host }],
			terminal: true,
		});
		const config = {
			admin: {
				listen: "unix//run/neo-caddy/admin.sock|0660",
				config: { persist: true },
			},
			apps: {
				http: {
					servers: {
						internal: {
							listen: ["127.0.0.1:18443"],
							automatic_https: { disable: true },
							routes: [
								panelRoute("neo-panel", "neo.lab.example.test"),
								panelRoute(null, "app.lab.example.test"),
							],
						},
					},
				},
			},
		};
		const loaded = run([
			"curl",
			"-fsS",
			"--unix-socket",
			SOCKET,
			"-X",
			"POST",
			"-H",
			"Content-Type: application/json",
			"-d",
			JSON.stringify(config),
			"http://localhost/load",
		]);
		expect(loaded.status, loaded.err + loaded.out).toBe(0);
		expect(sh("id -nG neo").split(/\s+/)).toContain("neo-caddy");
		const r = run(["bash", "/opt/neo/uninstall.sh", "--yes"]);
		expect(r.status, r.err + r.out).toBe(0);
		expect(r.out + r.err).toContain("removed the panel's route");
		expect(sh("id -nG neo").split(/\s+/)).not.toContain("neo-caddy");
		const routes = run([
			"curl",
			"-fsS",
			"--unix-socket",
			SOCKET,
			"http://localhost/config/apps/http/servers/internal/routes",
		]);
		expect(routes.out).toContain("app.lab.example.test");
		expect(routes.out).not.toContain("neo.lab.example.test");
		expect(r.out).toContain("neo-caddy (the gateway): still running");
		expect(sh("systemctl is-active neo-caddy.service").trim()).toBe("active");
		expect(run(["test", "-e", "/opt/neo"]).status).not.toBe(0);
		// neo's rule for the gateway's units is gone with neo.
		expect(
			run(["test", "-e", "/etc/polkit-1/rules.d/51-neo-gateway.rules"]).status,
		).not.toBe(0);
		// The unit now starts the binary that was moved out of /opt/neo.
		sh("systemctl restart neo-caddy.service");
		expect(sh("systemctl is-active neo-caddy.service").trim()).toBe("active");
		expect(sh(`ps -o args= -p ${mainPid("neo-caddy.service")}`)).toContain(
			"/usr/local/lib/neo-caddy/caddy run --resume",
		);
		expect(run(["test", "-S", SOCKET]).status).toBe(0);
	}, 120_000);

	it("a second uninstall with the route already gone is quiet about it (404), and says so when Caddy is down (n-4)", () => {
		const uninstall = () => run(["bash", `${INSTALL}/uninstall.sh`, "--yes"]);
		// Caddy runs, the panel's route was removed by the first run: DELETE answers 404, nothing to warn about.
		const quiet = uninstall();
		expect(quiet.status, quiet.err + quiet.out).toBe(0);
		expect(quiet.err).not.toContain("could not remove the panel's route");
		expect(quiet.out).not.toContain("NOT DONE");
		// Caddy stopped: its saved configuration may still hold the route, so the uninstaller names the command to run.
		sh("systemctl stop neo-caddy.service");
		try {
			expect(run(["test", "-S", SOCKET]).status).not.toBe(0);
			const loud = uninstall();
			expect(loud.status, loud.err + loud.out).toBe(0);
			expect(loud.err).toContain("admin socket is missing");
			expect(loud.err).toContain(
				"curl --unix-socket /run/neo-caddy/admin.sock -X DELETE http://localhost/id/neo-panel",
			);
			expect(loud.out).toContain("NOT DONE: the panel's route is still");
		} finally {
			sh("systemctl start neo-caddy.service");
		}
	}, 120_000);

	it("--purge-data hands the kept gateway directories to root and keeps their groups (n-4)", () => {
		expect(sh("stat -c '%U:%G' /var/lib/neo-gateway/caddy").trim()).toBe(
			"neo:neo-caddy",
		);
		const r = run(["bash", `${INSTALL}/uninstall.sh`, "--purge-data", "--yes"]);
		expect(r.status, r.err + r.out).toBe(0);
		expect(run(["getent", "passwd", "neo"]).status).not.toBe(0);
		expect(sh("stat -c '%U:%G' /var/lib/neo-gateway/caddy").trim()).toBe(
			"root:neo-caddy",
		);
		expect(sh("stat -c '%U:%G' /var/lib/neo-gateway/dns").trim()).toBe(
			"root:neo-dns",
		);
	}, 120_000);
});
