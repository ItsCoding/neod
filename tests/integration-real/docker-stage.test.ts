import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installWith, purgeDocker, stageRelease } from "./docker-install.js";
import {
	container,
	ok,
	removeNeo,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// Install stage 72 on the dev target: Docker from Docker's apt repository, neo's daemon settings, neo-proxy, the
// firewall unit, the stack folders. The tests run in order on one host: first the cases that need no Docker, then the
// real installation, then the cases that change it.

const remote = `/var/tmp/neo-docker-stage-${process.pid}`;
const FIXTURES = join(root, "tests/integration-real/fixtures/docker");
const MINUTES = 60_000;

let SCRIPTS = "";

const dockerVersion = () =>
	sh("docker version --format '{{.Server.Version}}'").trim();
const composeVersion = () => sh("docker compose version --short").trim();
const daemonMtime = () => sh("stat -c %Y /etc/docker/daemon.json").trim();
const neoEnv = (key: string) =>
	sh(`sed -n 's/^${key}=//p' /etc/neo/neo.env`).trim();
const putFile = (name: string, to: string) => {
	execFileSync("docker", ["cp", join(FIXTURES, name), `${container}:${to}`]);
};
const atLeast = (have: string, want: [number, number]) => {
	const [major = 0, minor = 0] = have.replace(/^v/, "").split(".").map(Number);
	return major > want[0] || (major === want[0] && minor >= want[1]);
};

describe.skipIf(skipRealHost)("docker stage", { timeout: 5 * MINUTES }, () => {
	beforeAll(() => {
		SCRIPTS = stageRelease(remote);
		removeNeo();
		purgeDocker();
	}, 30 * MINUTES);

	afterAll(() => {
		run(["bash", `${SCRIPTS}/uninstall.sh`, "--purge-data", "--yes"]);
		removeNeo();
		run(["rm", "-rf", remote, "/var/tmp/neo-shim"]);
	}, 5 * MINUTES);

	it(
		"--no-docker leaves docker out",
		() => {
			const r = installWith(SCRIPTS, ["--no-docker", "--no-virtio-win"]);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("docker skipped (--no-docker)");
			expect(run(["which", "docker"]).status).not.toBe(0);
			expect(neoEnv("NEO_DOCKER")).toBe("");
			expect(run(["test", "-e", "/srv/stacks"]).status).not.toBe(0);
			expect(
				run(["test", "-e", "/etc/systemd/system/neo-docker-firewall.service"])
					.status,
			).not.toBe(0);
			expect(
				run(["test", "-e", "/etc/systemd/system/neo.service.d/10-docker.conf"])
					.status,
			).not.toBe(0);
			const verify = run(["bash", `${SCRIPTS}/verify.sh`]);
			expect(verify.status, verify.out).toBe(0);
			expect(verify.out).toContain("docker: not installed by neod");
			expect(verify.out).not.toContain("docker is active");
		},
		30 * MINUTES,
	);

	it(
		"a pool that overlaps a network of the host stops the install and names the flag",
		() => {
			const net = sh(
				"ip -4 route show scope link | awk '$1 ~ /\\// && /dev eth0/ { print $1; exit }'",
			).trim();
			expect(net).toMatch(/^\d+\.\d+\.\d+\.\d+\/\d+$/);
			const r = installWith(SCRIPTS, ["--docker-pool", net]);
			expect(r.status).not.toBe(0);
			expect(r.err).toContain("--docker-pool");
			expect(r.err).toContain(net);
			expect(r.err).toContain("overlaps the network");
			expect(run(["which", "docker"]).status).not.toBe(0);
			// Flags are checked for their form before anything changes.
			const bad = run([
				"bash",
				`${SCRIPTS}/install.sh`,
				"--yes",
				"--docker-pool",
				"172.20.0.1/14",
			]);
			expect(bad.status).not.toBe(0);
			expect(bad.err).toContain("--docker-pool must be an IPv4 network");
		},
		30 * MINUTES,
	);

	it(
		"an old Docker is refused with both floors named",
		() => {
			ok(["mkdir", "-p", "/var/tmp/neo-shim"]);
			sh(
				"printf '#!/bin/sh\\ncase \"$1\" in version) echo 27.1.0 ;; *) exit 1 ;; esac\\n' > /var/tmp/neo-shim/docker; chmod 755 /var/tmp/neo-shim/docker",
			);
			const r = installWith(
				SCRIPTS,
				[],
				[
					"PATH=/var/tmp/neo-shim:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
				],
			);
			expect(r.status).not.toBe(0);
			expect(r.err).toContain(
				"Docker 27.1.0 is too old (need 28.0 and Compose 2.33). Upgrade it or remove it and re-run.",
			);
			run(["rm", "-rf", "/var/tmp/neo-shim"]);
		},
		30 * MINUTES,
	);

	it(
		"fresh install brings docker, compose and neo-proxy",
		() => {
			const r = installWith(SCRIPTS, ["--no-virtio-win"]);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain(
				"installing Docker Engine and Compose from Docker's apt repository",
			);
			// The firewall rules go in before the package starts dockerd for the first time.
			expect(
				r.out.indexOf("the NEO-DOCKER firewall rules are in place"),
			).toBeGreaterThan(-1);
			expect(
				r.out.indexOf("the NEO-DOCKER firewall rules are in place"),
			).toBeLessThan(r.out.indexOf("installing Docker Engine and Compose"));
			// ... and they are really there once the install is over, not only logged: the chain, with its rules, and the jump.
			expect(sh("iptables -S NEO-DOCKER").split("\n").length).toBeGreaterThan(
				5,
			);
			expect(sh("iptables -S DOCKER-USER").split("\n")[1]).toBe(
				"-A DOCKER-USER -j NEO-DOCKER",
			);
			// Without iptables the script fails instead of reporting rules that are not there.
			const missing = run([
				"sh",
				"-c",
				"mv /usr/sbin/iptables /usr/sbin/iptables.off; /usr/local/lib/neo/docker/neo-docker-firewall.sh apply; code=$?; mv /usr/sbin/iptables.off /usr/sbin/iptables; exit $code",
			]);
			expect(missing.status).not.toBe(0);
			expect(missing.err + missing.out).toContain("iptables is not installed");
			expect(atLeast(dockerVersion(), [28, 0])).toBe(true);
			expect(atLeast(composeVersion(), [2, 33])).toBe(true);
			expect(
				run(["systemctl", "is-active", "--quiet", "docker.service"]).status,
			).toBe(0);
			expect(
				run(["systemctl", "is-enabled", "--quiet", "docker.service"]).status,
			).toBe(0);
			// the key came from the pinned file and apt trusts exactly that one
			expect(sh("cat /etc/apt/sources.list.d/docker.sources")).toContain(
				"Signed-By: /etc/apt/keyrings/docker.asc",
			);
			// neo-proxy: internal, the subnet of neo.env, bridge name neo-proxy, our label
			const net = JSON.parse(sh("docker network inspect neo-proxy"))[0] as {
				Internal: boolean;
				IPAM: { Config: { Subnet: string; Gateway: string }[] };
				Options: Record<string, string>;
				Labels: Record<string, string>;
			};
			expect(net.Internal).toBe(true);
			expect(net.IPAM.Config[0]).toMatchObject({
				Subnet: "172.30.0.0/16",
				Gateway: "172.30.0.1",
			});
			expect(net.Options["com.docker.network.bridge.name"]).toBe("neo-proxy");
			expect(net.Labels["dev.neo.managed"]).toBe("1");
			// settings, groups, folders
			expect(neoEnv("NEO_DOCKER")).toBe("1");
			expect(neoEnv("NEO_DOCKER_PROXY_SUBNET")).toBe("172.30.0.0/16");
			expect(neoEnv("NEO_DOCKER_LAN_SUBNET")).toBe("172.29.0.0/16");
			expect(neoEnv("NEO_DOCKER_POOL")).toBe("172.20.0.0/14");
			expect(neoEnv("NEO_LAN_IP")).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
			expect(ok(["id", "-nG", "neo"]).trim().split(" ")).toContain("docker");
			expect(sh("stat -c '%a %U:%G' /srv/stacks").trim()).toBe(
				"2775 root:neo-stacks",
			);
			// the login user edits stacks through neo-stacks and is NOT in group neo (it owns the root helper's socket)
			const login = neoEnv("NEO_LOGIN_USER");
			expect(login).toBeTruthy();
			expect(ok(["id", "-nG", login]).trim().split(" ")).toContain(
				"neo-stacks",
			);
			expect(ok(["id", "-nG", login]).trim().split(" ")).not.toContain("neo");
			expect(ok(["id", "-nG", "neo"]).trim().split(" ")).toContain(
				"neo-stacks",
			);
			expect(
				sh("stat -c '%a %U:%G' /var/lib/neo/docker /var/lib/neo/stacks").trim(),
			).toBe("700 neo:neo\n700 neo:neo");
			const daemon = JSON.parse(sh("cat /etc/docker/daemon.json")) as Record<
				string,
				unknown
			>;
			expect(daemon["log-driver"]).toBe("local");
			expect(daemon["default-address-pools"]).toEqual([
				{ base: "172.20.0.0/14", size: 24 },
			]);
			// git came along for the stack sources
			expect(run(["which", "git"]).status).toBe(0);
			// the iptables backend, not nftables
			const info = sh("docker info --format '{{json .}}'");
			expect(info).not.toMatch(/"FirewallBackend":\{"Driver":"nftables/);
		},
		30 * MINUTES,
	);

	it("the firewall unit and its settings are in place", () => {
		expect(
			run(["systemctl", "is-active", "--quiet", "neo-docker-firewall.service"])
				.status,
		).toBe(0);
		expect(
			run(["systemctl", "is-enabled", "--quiet", "neo-docker-firewall.service"])
				.status,
		).toBe(0);
		const env = sh("cat /usr/local/lib/neo/docker/firewall.env");
		const lanIf = sh(
			"ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == \"dev\") { print $(i + 1); exit } }'",
		).trim();
		expect(env).toContain(`LAN_IF=${lanIf}`);
		expect(env).toContain("LAN_ALLOWED=172.29.0.0/16");
		expect(env).toMatch(
			/POOLS="\d+\.\d+\.\d+\.\d+\/\d+ 172\.20\.0\.0\/14 172\.30\.0\.0\/16"/,
		);
		// the shipped files, byte for byte
		for (const [shipped, installed] of [
			[
				"docker/neo-docker-firewall.sh",
				"/usr/local/lib/neo/docker/neo-docker-firewall.sh",
			],
			[
				"units/neo-docker-firewall.service",
				"/etc/systemd/system/neo-docker-firewall.service",
			],
		] as const) {
			expect(
				run(["cmp", `${SCRIPTS}/${shipped}`, installed]).status,
				shipped,
			).toBe(0);
		}
		expect(
			sh(
				"stat -c '%a %U' /usr/local/lib/neo/docker/neo-docker-firewall.sh",
			).trim(),
		).toBe("755 root");
		// the first rule of DOCKER-USER is the jump, once
		const rules = sh("iptables -S DOCKER-USER")
			.split("\n")
			.filter((l) => l.startsWith("-A"));
		expect(rules[0]).toBe("-A DOCKER-USER -j NEO-DOCKER");
		expect(rules.filter((l) => l.includes("NEO-DOCKER")).length).toBe(1);
	});

	it(
		"a second run changes nothing",
		() => {
			const before = daemonMtime();
			const firewallRules = sh("iptables -S NEO-DOCKER");
			const r = installWith(SCRIPTS, ["--no-virtio-win"]);
			expect(r.status, r.err + r.out).toBe(0);
			expect(daemonMtime()).toBe(before);
			expect(r.out).not.toContain("restarting docker");
			expect(r.out).not.toContain("installing Docker Engine");
			expect(r.out).toContain("docker: no change");
			expect(sh("iptables -S NEO-DOCKER")).toBe(firewallRules);
		},
		30 * MINUTES,
	);

	it(
		"a run puts the firewall rules back when the chains were emptied, though the files and the unit are unchanged",
		() => {
			sh(
				"iptables -D DOCKER-USER -j NEO-DOCKER; iptables -F NEO-DOCKER; iptables -X NEO-DOCKER",
			);
			const r = installWith(SCRIPTS, ["--no-virtio-win"]);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("the NEO-DOCKER firewall rules are in place");
			expect(sh("iptables -S NEO-DOCKER").split("\n").length).toBeGreaterThan(
				5,
			);
			expect(sh("iptables -S DOCKER-USER").split("\n")[1]).toBe(
				"-A DOCKER-USER -j NEO-DOCKER",
			);
		},
		30 * MINUTES,
	);

	it(
		"a login account that an earlier build put into group neo is taken out again, a system account is left",
		() => {
			sh("useradd -m neo-t-old && usermod -aG neo neo-t-old");
			try {
				const r = installWith(SCRIPTS, ["--no-virtio-win"]);
				expect(r.status, r.err + r.out).toBe(0);
				expect(r.out).toContain("removed neo-t-old from the group neo");
				expect(ok(["id", "-nG", "neo-t-old"]).trim().split(" ")).not.toContain(
					"neo",
				);
				// neo itself keeps its own group
				expect(ok(["id", "-nG", "neo"]).trim().split(" ")).toContain("neo");
			} finally {
				run(["bash", "-c", "userdel -r neo-t-old 2>/dev/null; true"]);
			}
		},
		30 * MINUTES,
	);

	it("verify passes", () => {
		const verify = run(["bash", `${SCRIPTS}/verify.sh`]);
		expect(verify.status, verify.out).toBe(0);
		for (const line of [
			"PASS  docker is active",
			"PASS  neo is in the group docker",
			"PASS  the first rule of DOCKER-USER is the jump to NEO-DOCKER, and only once",
			"PASS  neo-docker-firewall.service is active",
			"PASS  neo can run docker ps",
			"INFO  neo is in docker (root-equivalent, see spec 4.1)",
		])
			expect(verify.out, line).toContain(line);
		// neo is in the privileged-group check's allow list only because Docker is installed
		expect(verify.out).toContain(
			"PASS  neo is in no privileged group (sudo, docker, ...)",
		);
	});

	it("neo can run docker under a sandbox like neo.service", () => {
		const r = run([
			"systemd-run",
			"--wait",
			"--pipe",
			"--uid=neo",
			"--gid=neo",
			"-p",
			"ProtectSystem=strict",
			"-p",
			"ProtectHome=yes",
			"-p",
			"PrivateTmp=yes",
			"-p",
			"NoNewPrivileges=yes",
			"-p",
			"PrivateDevices=yes",
			"-p",
			"CapabilityBoundingSet=",
			"-p",
			"RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
			"-p",
			"SystemCallFilter=@system-service",
			"-p",
			"SystemCallFilter=~@privileged @resources",
			"-p",
			"SystemCallErrorNumber=EPERM",
			"-p",
			"ReadWritePaths=/var/lib/neo /srv/stacks",
			"-E",
			"HOME=/var/lib/neo",
			"-E",
			"DOCKER_CONFIG=/var/lib/neo/docker",
			"docker",
			"ps",
			"--format",
			"{{.ID}}",
		]);
		expect(r.status, r.err + r.out).toBe(0);
		// and compose, the other binary the server runs
		const c = run([
			"systemd-run",
			"--wait",
			"--pipe",
			"--uid=neo",
			"--gid=neo",
			"-p",
			"ProtectSystem=strict",
			"-p",
			"NoNewPrivileges=yes",
			"-p",
			"ReadWritePaths=/var/lib/neo",
			"-E",
			"HOME=/var/lib/neo",
			"-E",
			"DOCKER_CONFIG=/var/lib/neo/docker",
			"docker",
			"compose",
			"version",
			"--short",
		]);
		expect(c.status, c.err + c.out).toBe(0);
	});

	it("neo.service sees the stack folder and Docker's config directory", () => {
		const unit = sh(
			"systemctl show neo.service --property ReadWritePaths,Environment",
		);
		// 2c's gateway adds `-/var/lib/neo-gateway` between the two
		expect(unit).toMatch(/ReadWritePaths=\/var\/lib\/neo( \S+)* \/srv\/stacks/);
		expect(unit).toContain("DOCKER_CONFIG=/var/lib/neo/docker");
	});

	it(
		"an existing daemon.json keeps the owner's keys",
		() => {
			putFile("daemon-existing.json", "/etc/docker/daemon.json");
			const r = installWith(SCRIPTS, ["--no-virtio-win"]);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain(
				"daemon.json: added neod's settings; restarting docker",
			);
			const daemon = JSON.parse(sh("cat /etc/docker/daemon.json")) as Record<
				string,
				unknown
			>;
			expect(daemon.debug).toBe(true);
			expect(daemon["log-driver"]).toBe("json-file");
			expect(daemon["log-opts"]).toEqual({
				"max-size": "20m",
				"max-file": "5",
			});
			expect(daemon["default-address-pools"]).toEqual([
				{ base: "172.20.0.0/14", size: 24 },
			]);
			expect(
				run(["systemctl", "is-active", "--quiet", "docker.service"]).status,
			).toBe(0);
			expect(
				run([
					"systemctl",
					"is-active",
					"--quiet",
					"neo-docker-firewall.service",
				]).status,
			).toBe(0);
			expect(sh("iptables -S DOCKER-USER").split("\n")[1]).toBe(
				"-A DOCKER-USER -j NEO-DOCKER",
			);
		},
		30 * MINUTES,
	);

	it(
		"a conflicting daemon.json stops the install with the key named",
		() => {
			sh("cp /etc/docker/daemon.json /var/tmp/daemon.keep");
			putFile("daemon-conflict.json", "/etc/docker/daemon.json");
			const r = installWith(SCRIPTS, ["--no-virtio-win"]);
			expect(r.status).not.toBe(0);
			expect(r.err).toContain('"iptables": false');
			expect(r.err).toContain("/etc/docker/daemon.json");
			// the owner's file is as they left it, and docker was not touched
			expect(JSON.parse(sh("cat /etc/docker/daemon.json"))).toEqual({
				debug: true,
				iptables: false,
			});
			expect(
				run(["systemctl", "is-active", "--quiet", "docker.service"]).status,
			).toBe(0);
			sh("mv /var/tmp/daemon.keep /etc/docker/daemon.json");
		},
		30 * MINUTES,
	);

	it(
		"a Docker that uses the nftables firewall backend is refused",
		() => {
			sh("cp /etc/docker/daemon.json /var/tmp/daemon.keep");
			sh(
				'printf \'{ "firewall-backend": "nftables" }\' > /etc/docker/daemon.json',
			);
			const r = installWith(SCRIPTS, ["--no-virtio-win"]);
			expect(r.status).not.toBe(0);
			expect(r.err).toContain('"firewall-backend": "nftables"');
			sh("mv /var/tmp/daemon.keep /etc/docker/daemon.json");
		},
		30 * MINUTES,
	);

	it(
		"the owner's daemon.json is restored and the install is clean again",
		() => {
			const r = installWith(SCRIPTS, ["--no-virtio-win"]);
			expect(r.status, r.err + r.out).toBe(0);
		},
		30 * MINUTES,
	);

	it("uninstall keeps docker, neo-proxy and the firewall unit", () => {
		const r = run(["bash", `${SCRIPTS}/uninstall.sh`]);
		expect(r.status, r.err + r.out).toBe(0);
		expect(r.out).toContain("neo-docker-firewall.service");
		expect(r.out).toContain("they stay");
		// The account stays (the data is kept) but not as a root-equivalent one.
		expect(sh("id -nG neo").split(/\s+/)).not.toContain("docker");
		expect(
			run(["systemctl", "is-active", "--quiet", "docker.service"]).status,
		).toBe(0);
		expect(
			run(["systemctl", "is-enabled", "--quiet", "neo-docker-firewall.service"])
				.status,
		).toBe(0);
		expect(run(["docker", "network", "inspect", "neo-proxy"]).status).toBe(0);
		expect(run(["test", "-d", "/srv/stacks"]).status).toBe(0);
		expect(sh("iptables -S DOCKER-USER").split("\n")[1]).toBe(
			"-A DOCKER-USER -j NEO-DOCKER",
		);
		// the drop-in belonged to neo.service, which is gone
		expect(
			run(["test", "-e", "/etc/systemd/system/neo.service.d/10-docker.conf"])
				.status,
		).not.toBe(0);
		expect(
			run(["test", "-f", "/usr/local/lib/neo/docker/firewall.env"]).status,
		).toBe(0);
	});
});
