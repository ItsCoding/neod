import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	releaseTarball,
	releaseVersion,
	root,
	skipRealHost,
} from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	startSecond,
	stopSecond,
} from "./second-target.js";

// Docker on a second box (install stage 72 on a worker), on real hosts: the main dev-target container plays box 1, the second one is
// the box. The main thing held here is that a box that runs machines keeps its network while Docker arrives. A machine on the bridge is
// stood in for by a network namespace on br0 that pings another one (its gateway) the whole time: during the update that brings Docker
// to a box of today, during a later update, and during a fresh install with Docker. Also: a running container keeps its process through
// an update, `box.info` tells the versions, and the uninstaller leaves what the owner made.

const work = "/var/tmp/neo-worker-docker";
const STAGED = "/var/lib/neo-update/staged";
const VM_NS = "neo-test-vm";
const GW_NS = "neo-test-gw";
const GATEWAY = "10.99.0.2";
const PING_LOG = "/var/tmp/neo-test-ping.log";
const MINUTES = 60_000;
const SSH = [
	"-o",
	"StrictHostKeyChecking=no",
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"BatchMode=yes",
	"-o",
	"IdentitiesOnly=yes",
	"-o",
	"ConnectTimeout=10",
	"-o",
	"LogLevel=ERROR",
];

/** A command in box 1 (the main container). */
function box1(args: string[], timeoutMs = 60_000) {
	const r = spawnSync("docker", ["exec", "-i", container, ...args], {
		encoding: "utf8",
		timeout: timeoutMs,
	});
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** A shell script on the box that has to work; its stdout. */
function onBox(script: string, timeoutMs = 120_000): string {
	const r = runSecond(["bash", "-c", script], { timeoutMs });
	expect(r.status, `${script}\n${r.out}${r.err}`).toBe(0);
	return r.out.trim();
}

const reachesGateway = () =>
	runSecond([
		"ip",
		"netns",
		"exec",
		VM_NS,
		"ping",
		"-c",
		"3",
		"-W",
		"1",
		GATEWAY,
	]).status === 0;

/** The machine stand-in pings its gateway five times a second until `stopPing`. */
function startPing(): void {
	onBox(
		`rm -f ${PING_LOG}; systemd-run --quiet --collect --unit=neo-test-ping -p KillSignal=SIGINT -p StandardOutput=file:${PING_LOG} ip netns exec ${VM_NS} ping -i 0.2 -W 1 ${GATEWAY}`,
	);
}

/** Stops the ping and gives how many it sent and how many came back. */
function stopPing(): { sent: number; lost: number } {
	onBox("systemctl stop neo-test-ping.service");
	const log = onBox(`tail -n 4 ${PING_LOG}`);
	const m = /(\d+) packets transmitted, (\d+) received/.exec(log);
	expect(m, log).not.toBeNull();
	const sent = Number(m?.[1]);
	const lost = sent - Number(m?.[2]);
	console.log(`ping from the machine stand-in: ${sent} sent, ${lost} lost`);
	return { sent, lost };
}

/** At most one second's worth of pings may be missing over a whole installer run. */
function expectNetworkKept(): void {
	const { sent, lost } = stopPing();
	expect(sent).toBeGreaterThan(25);
	expect(lost).toBeLessThanOrEqual(5);
}

/** Docker turned forwarding on itself and dropped everything it has no rule for. */
const expectForwardDropped = () =>
	expect(onBox("iptables -S FORWARD | head -n 1")).toBe("-P FORWARD DROP");

/** The state of the worker's neo.env for one key. */
const boxEnv = (key: string) =>
	onBox(`sed -n 's/^${key}=//p' /etc/neo/neo.env`);
const verified = (out: string) => /verify: \d+ passed, 0 failed/.test(out);

describe.skipIf(skipRealHost)("Docker on a worker box", () => {
	let tmp = "";
	let workerAddress = "";
	const versions: string[] = [];

	const install = (path: string, flags: string[]) =>
		runSecond(["bash", `${path}/install/install.sh`, ...flags], {
			timeoutMs: 30 * MINUTES,
		});
	const adoptFlags = (...more: string[]) => [
		"--yes",
		"--allow-tcg",
		"--skip-bridge",
		"--no-tailscale",
		"--role",
		"worker",
		"--agent-keys",
		`${work}/keys`,
		"--login-user",
		"user",
		...more,
	];
	/** As the updater does it: the release is unpacked where it stages one, and its installer runs from there. */
	const update = (build: string, flags: string[]) => {
		onBox(
			`rm -rf ${STAGED} && mkdir -p ${STAGED} && cp -a ${work}/${build}/neo ${STAGED}/neo`,
		);
		return install(`${STAGED}/neo`, flags);
	};
	/** What `box.info` answers box 1 over the agent's own key. */
	const boxInfo = () => {
		const r = box1(
			[
				"bash",
				"-c",
				`{ printf '%s\\n' '{"kind":"control"}' '{"id":1,"op":"box.info","args":{}}'; sleep 15; } | ssh ${SSH.join(" ")} -i ${work}/agent neo@${workerAddress} | head -n 2`,
			],
			90_000,
		);
		const reply = r.out.split("\n")[1] ?? "";
		return JSON.parse(reply).result as {
			docker: { version: string; compose: string } | "off" | null;
		};
	};

	beforeAll(() => {
		const version = releaseVersion();
		versions.push(version, `${version}-docker1`, `${version}-docker2`);
		tmp = mkdtempSync(join(tmpdir(), "neo-worker-docker-"));
		mkdirSync(join(tmp, "a"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", join(tmp, "a")]);
		// two more releases: the same build under other versions
		for (const [dir, name] of [
			["b", versions[1]],
			["c", versions[2]],
		] as const) {
			cpSync(join(tmp, "a"), join(tmp, dir), {
				recursive: true,
				verbatimSymlinks: true,
			});
			writeFileSync(join(tmp, dir, "neo/VERSION"), `${name}\n`);
			const pkg = join(tmp, dir, "neo/app/package.json");
			const json = JSON.parse(readFileSync(pkg, "utf8"));
			json.version = name;
			writeFileSync(pkg, JSON.stringify(json));
		}

		stopSecond();
		startSecond();
		for (const dir of ["a", "b", "c"]) {
			runSecond(["mkdir", "-p", `${work}/${dir}`]);
			execFileSync("docker", [
				"cp",
				`${tmp}/${dir}/.`,
				`${SECOND_NAME}:${work}/${dir}/`,
			]);
		}
		onBox(`chown -R root:root ${work}`);
		workerAddress = addressOf(SECOND_NAME);
		box1(["rm", "-rf", work]);
		box1(["mkdir", "-p", work]);
		const made = box1([
			"ssh-keygen",
			"-q",
			"-t",
			"ed25519",
			"-N",
			"",
			"-f",
			`${work}/agent`,
		]);
		expect(made.status, made.err).toBe(0);
		const pub = box1(["cat", `${work}/agent.pub`])
			.out.trim()
			.split(" ")
			.slice(0, 2)
			.join(" ");
		runSecond(["bash", "-c", `cat > ${work}/keys`], {
			input: `from ${addressOf(container)}\nagent ${pub}\n`,
		});

		// the bridge with a machine and its gateway on it, both stand-ins
		onBox(
			[
				"set -e",
				"ip link add br0 type bridge",
				"ip link set br0 up",
				"ip addr add 10.99.0.3/24 dev br0",
				...[
					[VM_NS, "vm", "1"],
					[GW_NS, "gw", "2"],
				].flatMap(([ns, short, host]) => [
					`ip netns add ${ns}`,
					`ip link add neo-${short}0 type veth peer name neo-${short}1`,
					`ip link set neo-${short}0 master br0 up`,
					`ip link set neo-${short}1 netns ${ns}`,
					`ip -n ${ns} addr add 10.99.0.${host}/24 dev neo-${short}1`,
					`ip -n ${ns} link set neo-${short}1 up`,
					`ip -n ${ns} link set lo up`,
				]),
			].join("\n"),
		);
	}, 30 * MINUTES);

	afterAll(() => {
		rmSync(tmp, { recursive: true, force: true });
		box1(["rm", "-rf", work]);
		stopSecond();
	});

	it(
		"starts as a box of today: a worker with no Docker and no word of it in neo.env",
		() => {
			const r = install(`${work}/a/neo`, adoptFlags("--no-docker"));
			expect(r.status, r.out + r.err).toBe(0);
			expect(verified(r.out), r.out).toBe(true);
			expect(boxEnv("NEO_DOCKER")).toBe("0");
			expect(boxInfo().docker).toBe("off");
			// a box from before phase 3 has no line at all, and its bridge is the one neod made
			onBox("sed -i '/^NEO_DOCKER=/d' /etc/neo/neo.env");
			onBox("echo NEO_BRIDGE=br0 >>/etc/neo/neo.env");
			expect(runSecond(["which", "docker"]).status).not.toBe(0);
			expect(onBox("id -nG neo").split(" ")).not.toContain("docker");
			expect(boxInfo().docker).toBeNull();
			expect(reachesGateway()).toBe(true);
		},
		30 * MINUTES,
	);

	it(
		"gets Docker with an update run by the previous updater, and the machine keeps its network throughout",
		() => {
			// Forwarding off, so that Docker turns it on itself and sets the FORWARD policy to DROP: the worst it does to a bridge.
			onBox(
				"sysctl -qw net.ipv4.ip_forward=0; sysctl -qw net.bridge.bridge-nf-call-iptables=1 || true",
			);
			startPing();
			// what update_flags of the release before this one prints on a worker without Docker
			const r = update("b", [
				"--yes",
				"--skip-bridge",
				"--no-virtio-win",
				"--role",
				"worker",
				"--no-docker",
				"--skip-gateway",
				"--no-cloudflared",
				"--no-nas",
				"--no-tailscale",
				"--allow-tcg",
			]);
			expect(r.status, r.out + r.err).toBe(0);
			expect(verified(r.out), r.out).toBe(true);
			expectNetworkKept();
			expect(boxEnv("NEO_DOCKER")).toBe("1");
			expect(onBox("id -nG neo").split(" ")).toContain("docker");
			expect(onBox("readlink /opt/neo/current")).toBe(
				`releases/${versions[1]}`,
			);
			// without the policy the ping above would say nothing about neod's rule
			expectForwardDropped();
		},
		40 * MINUTES,
	);

	it(
		"lets the machine through only by neod's rule when the FORWARD policy is DROP",
		() => {
			onBox(
				"sysctl -qw net.bridge.bridge-nf-call-iptables=1; iptables -P FORWARD DROP",
			);
			expect(reachesGateway()).toBe(true);
			// without the jump the same ping is dropped: the check above does test the rule
			onBox("iptables -D DOCKER-USER -j NEO-DOCKER");
			expect(reachesGateway()).toBe(false);
			onBox("systemctl restart neo-docker-firewall.service");
			expect(reachesGateway()).toBe(true);
		},
		5 * MINUTES,
	);

	it(
		"has Docker as verify wants it, nothing of the panel, and tells box 1 the versions",
		() => {
			expect(boxInfo().docker).toEqual({
				version: onBox("docker version --format '{{.Server.Version}}'"),
				compose: onBox("docker compose version --short").replace(/^v/, ""),
			});
			expect(
				onBox(
					"docker network inspect neo-proxy --format '{{.Internal}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'",
				),
			).toBe("true 172.30.0.0/16");
			expect(onBox("stat -c '%a %U:%G' /srv/stacks")).toBe(
				"2775 root:neo-stacks",
			);
			expect(onBox("docker image ls -q")).toBe("");
			expect(
				runSecond(["test", "-e", "/etc/systemd/system/neo.service.d"]).status,
			).not.toBe(0);
			expect(boxEnv("NEO_RESTIC_IMAGE")).toBe("");
		},
		5 * MINUTES,
	);

	it(
		"keeps a running container's process, the daemon and daemon.json through the next update",
		() => {
			execFileSync(
				"bash",
				[
					join(root, "install/dev-target/seed-images.sh"),
					SECOND_NAME,
					"busybox",
				],
				{ stdio: "inherit", timeout: 10 * MINUTES },
			);
			onBox(
				"docker run -d --name neo-keeper --restart unless-stopped -v neo-keeper-data:/data busybox:1.37 sleep 100000",
			);
			onBox("echo mine >/srv/stacks/owner-file");
			const state = () =>
				onBox(
					[
						"docker inspect -f '{{.State.Pid}} {{.State.StartedAt}}' neo-keeper",
						"systemctl show -p MainPID --value docker.service",
						"stat -c '%Y %s' /etc/docker/daemon.json",
					].join("; "),
				);
			const before = state();
			const flags = onBox(
				". /usr/local/lib/neo/update/lib.sh; update_flags",
			).split("\n");
			expect(flags).not.toContain("--no-docker");
			startPing();
			const r = update("c", flags);
			expect(r.status, r.out + r.err).toBe(0);
			expect(verified(r.out), r.out).toBe(true);
			expect(r.out).toContain("docker: no change");
			expectNetworkKept();
			expect(state()).toBe(before);
		},
		40 * MINUTES,
	);

	it(
		"uninstalls without touching the containers, the volumes, the stacks folder or the bridge's way out",
		() => {
			const r = runSecond(["bash", "/opt/neo/uninstall.sh"], {
				timeoutMs: 5 * MINUTES,
			});
			expect(r.status, r.out + r.err).toBe(0);
			expect(onBox("docker inspect -f '{{.State.Running}}' neo-keeper")).toBe(
				"true",
			);
			expect(onBox("docker volume ls -q")).toContain("neo-keeper-data");
			expect(onBox("cat /srv/stacks/owner-file")).toBe("mine");
			onBox("docker network inspect neo-proxy >/dev/null");
			expect(onBox("id -nG neo").split(" ")).not.toContain("docker");
			expect(
				runSecond([
					"systemctl",
					"is-active",
					"--quiet",
					"neo-docker-firewall.service",
				]).status,
			).toBe(0);
			expect(reachesGateway()).toBe(true);
		},
		10 * MINUTES,
	);

	it(
		"installs a new box with Docker and box 1's ranges, verifies with 0 failed and keeps the machine's network",
		() => {
			const purge = runSecond(
				["bash", `${work}/a/neo/install/uninstall.sh`, "--purge-data", "--yes"],
				{ timeoutMs: 5 * MINUTES },
			);
			expect(purge.status, purge.out + purge.err).toBe(0);
			// a host that never had Docker (the same steps as purgeDocker for the main container)
			onBox(
				[
					"systemctl disable --now neo-docker-firewall.service docker.service docker.socket containerd.service >/dev/null 2>&1",
					"apt-get purge -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras >/dev/null 2>&1",
					"rm -rf /etc/apt/sources.list.d/docker.sources /etc/apt/keyrings/docker.asc /etc/docker /usr/local/lib/neo/docker /etc/systemd/system/neo-docker-firewall.service /srv/stacks",
					"find /var/lib/docker /var/lib/containerd -mindepth 1 -maxdepth 1 -exec rm -rf {} +",
					"systemctl daemon-reload",
					"iptables -F; iptables -t nat -F; iptables -X; iptables -t nat -X; iptables -P FORWARD ACCEPT",
					"sysctl -qw net.ipv4.ip_forward=0",
					"true",
				].join("; "),
				5 * MINUTES,
			);
			startPing();
			const r = install(
				`${work}/a/neo`,
				adoptFlags(
					"--docker-pool",
					"10.210.0.0/16",
					"--docker-proxy-subnet",
					"10.211.0.0/16",
					"--docker-lan-subnet",
					"10.212.0.0/16",
				),
			);
			expect(r.status, r.out + r.err).toBe(0);
			expect(verified(r.out), r.out).toBe(true);
			expectNetworkKept();
			expectForwardDropped();
			expect(boxEnv("NEO_DOCKER")).toBe("1");
			expect(
				onBox(
					"docker network inspect neo-proxy --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'",
				),
			).toBe("10.211.0.0/16");
			expect(onBox("cat /etc/docker/daemon.json")).toContain("10.210.0.0/16");
			expect(boxInfo().docker).not.toBeNull();
		},
		40 * MINUTES,
	);
});
