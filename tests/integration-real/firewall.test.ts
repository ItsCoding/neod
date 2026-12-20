import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	dockerIsInstalled,
	installWith,
	seedImages,
	stageRelease,
} from "./docker-install.js";
import { container, run, sh, skipRealHost } from "./helpers.js";

// The NEO-DOCKER chain (spec 4.8, D12) on a real kernel. The target gets a "LAN" of its own: bridge br0 (192.168.231.0/24)
// with two network namespaces on it, neo-t-vm (a bridged VM) and neo-t-lan (another machine of the LAN). A third
// namespace sits on libvirt's NAT bridge virbr0. Containers (busybox, ping) then try to reach the LAN machine.
// Everything is a ping, so no server has to run in the namespaces.

const MINUTES = 60_000;
const remote = `/var/tmp/neo-firewall-${process.pid}`;
const LAN_IP = "192.168.231.20";
const VM_IP = "192.168.231.10";
const NAT_IP = "192.168.122.50";
const BUSYBOX = "busybox:1.37";
const ENV = "/usr/local/lib/neo/docker/firewall.env";
const NETS = [
	"neo-t-fw-default",
	"neo-t-fw-lan",
	"neo-t-fw-same",
	"neo-t-fw-custom",
	"neo-t-fw-six",
];

const ns = (name: string, cmd: string) =>
	run(["bash", "-c", `ip netns exec ${name} ${cmd}`]);
const pingFrom = (name: string) =>
	ns(name, `ping -c 2 -W 2 ${LAN_IP}`).status === 0;
// A probe container per network, started once and reused: a ping from a fresh container would carry the same ICMP id
// and source address as the one before, and conntrack would let it through as part of the flow that was allowed
// earlier (the chain returns established flows on purpose).
const probe = (network: string) => `neo-t-fw-probe-${network.split("-").pop()}`;
function ensureProbe(network: string) {
	const name = probe(network);
	const state = run([
		"docker",
		"inspect",
		"--format",
		"{{.State.Running}}",
		name,
	]);
	if (state.out.trim() === "true") return name;
	run(["docker", "rm", "-f", name]);
	sh(
		`docker run -d --name ${name} --network ${network} --label neo.test=1 ${BUSYBOX} sleep 3600 >/dev/null`,
	);
	return name;
}
const ctrPing = (network: string, target: string) =>
	run([
		"docker",
		"exec",
		ensureProbe(network),
		"ping",
		"-c",
		"2",
		"-W",
		"3",
		target,
	]).status === 0;
const fwUnit = (verb: "start" | "stop" | "restart") =>
	sh(`systemctl ${verb} neo-docker-firewall.service`);
// The unit has no ExecStop (the rules stay when Docker stops), so the negative controls take the rules away with the
// script itself and put them back with it.
const SCRIPT = "/usr/local/lib/neo/docker/neo-docker-firewall.sh";
const fwOff = () => sh(`${SCRIPT} remove`);
const fwOn = () => sh(`${SCRIPT} apply`);
const LAN6 = "fd00:231::20";
const waitUntil = (check: () => boolean, seconds: number) => {
	for (let i = 0; i < seconds; i++) {
		if (check()) return true;
		spawnSync("sleep", ["1"]);
	}
	return check();
};
const dockerUserFirstIsNeo = () =>
	run(["bash", "-c", "iptables -S DOCKER-USER | sed -n 2p"]).out.trim() ===
	"-A DOCKER-USER -j NEO-DOCKER";

// br0 with the two namespaces; safe to call again (tears down first).
function buildLan() {
	teardownLan();
	sh(
		[
			"set -e",
			"ip link add br0 type bridge",
			"ip addr add 192.168.231.1/24 dev br0",
			"ip link set br0 up",
			"ip netns add neo-t-vm",
			"ip link add vm-h type veth peer name vm-n netns neo-t-vm",
			"ip link set vm-h master br0",
			"ip link set vm-h up",
			`ip netns exec neo-t-vm ip addr add ${VM_IP}/24 dev vm-n`,
			"ip netns exec neo-t-vm ip link set vm-n up",
			"ip netns exec neo-t-vm ip link set lo up",
			"ip netns add neo-t-lan",
			"ip link add lan-h type veth peer name lan-n netns neo-t-lan",
			"ip link set lan-h master br0",
			"ip link set lan-h up",
			`ip netns exec neo-t-lan ip addr add ${LAN_IP}/24 dev lan-n`,
			"ip netns exec neo-t-lan ip link set lan-n up",
			"ip netns exec neo-t-lan ip link set lo up",
			// IPv6 on the LAN: ULA addresses, and a route back to the IPv6 network of the test container
			"sysctl -q -w net.ipv6.conf.all.forwarding=1",
			"ip addr add fd00:231::1/64 dev br0 nodad",
			`ip netns exec neo-t-lan ip -6 addr add ${LAN6}/64 dev lan-n nodad`,
			"ip netns exec neo-t-lan ip -6 route add fd00:dead:beef::/64 via fd00:231::1",
			// the LAN machine answers the NAT network's VM directly, whether libvirt masquerades or not
			"ip netns exec neo-t-lan ip route add 192.168.122.0/24 via 192.168.231.1",
		].join("; "),
	);
}

function teardownLan() {
	run([
		"bash",
		"-c",
		"ip netns del neo-t-vm; ip netns del neo-t-lan; ip netns del neo-t-nat; ip link del br0; true",
	]);
}

// A VM on libvirt's NAT network; false when libvirt's default network cannot be started here.
function buildNat(): boolean {
	run(["bash", "-c", "virsh net-start default >/dev/null 2>&1; true"]);
	const addr = run(["bash", "-c", "ip -4 -o addr show dev virbr0"]).out;
	if (!addr.includes("192.168.122.1/24")) return false;
	sh(
		[
			"set -e",
			"ip netns add neo-t-nat",
			"ip link add nat-h type veth peer name nat-n netns neo-t-nat",
			"ip link set nat-h master virbr0",
			"ip link set nat-h up",
			"ip netns exec neo-t-nat ip addr add 192.168.122.50/24 dev nat-n",
			"ip netns exec neo-t-nat ip link set nat-n up",
			"ip netns exec neo-t-nat ip link set lo up",
			"ip netns exec neo-t-nat ip route add default via 192.168.122.1",
		].join("; "),
	);
	return true;
}

function removeContainersAndNets() {
	run([
		"bash",
		"-c",
		`docker rm -f $(docker ps -aq --filter name=neo-t-fw-) >/dev/null 2>&1; docker network rm ${NETS.join(" ")} >/dev/null 2>&1; true`,
	]);
}

let skipReason = "";
let forwardPolicy = "";
let natReady = false;

// Bridged traffic goes through iptables only when br_netfilter is loaded (Docker loads it). The FORWARD policy is
// DROP on a host where Docker switched IP forwarding on itself; here forwarding is already on (libvirt), so Docker
// leaves the policy at ACCEPT. The test sets DROP, the state the rules are for, and puts the old policy back.
function bridgeFiltering(): boolean {
	const r = run(["cat", "/proc/sys/net/bridge/bridge-nf-call-iptables"]);
	if (r.status !== 0) return false;
	sh("echo 1 > /proc/sys/net/bridge/bridge-nf-call-iptables");
	const policy = /^-P FORWARD (\w+)/m.exec(sh("iptables -S FORWARD"))?.[1];
	if (policy && !forwardPolicy) forwardPolicy = policy;
	sh("iptables -P FORWARD DROP");
	return true;
}

describe.skipIf(skipRealHost)("NEO-DOCKER firewall", () => {
	beforeAll(() => {
		if (!dockerIsInstalled()) {
			const scripts = stageRelease(remote);
			const r = installWith(scripts, ["--no-virtio-win"]);
			if (r.status !== 0) throw new Error(`install failed: ${r.err}${r.out}`);
		}
		seedImages();
		// the target's image has no ping; the namespaces are probed with it
		if (run(["which", "ping"]).status !== 0)
			sh("apt-get install -y -qq iputils-ping >/dev/null");
		if (!bridgeFiltering())
			skipReason = "the kernel of this host has no br_netfilter";
		removeContainersAndNets();
		buildLan();
		natReady = buildNat();
		// the settings of a host with the bridge: LAN_IF is br0 (the installer wrote the default-route device)
		sh(
			`cp -p ${ENV} ${ENV}.neo-test && sed -i 's/^LAN_IF=.*/LAN_IF=br0/' ${ENV}`,
		);
		fwUnit("restart");
		sh(
			"docker network create neo-t-fw-default >/dev/null; docker network create --subnet 172.29.250.0/24 neo-t-fw-lan >/dev/null; docker network create neo-t-fw-same >/dev/null; docker network create --subnet 10.99.77.0/24 neo-t-fw-custom >/dev/null; docker network create --ipv6 --subnet fd00:dead:beef::/64 neo-t-fw-six >/dev/null",
		);
	}, 45 * MINUTES);

	afterAll(() => {
		removeContainersAndNets();
		teardownLan();
		run(["bash", "-c", `[ -f ${ENV}.neo-test ] && mv ${ENV}.neo-test ${ENV}`]);
		run(["systemctl", "restart", "neo-docker-firewall.service"]);
		if (forwardPolicy) run(["iptables", "-P", "FORWARD", forwardPolicy]);
		run(["rm", "-rf", remote]);
	}, 10 * MINUTES);

	const need = (name: string, body: () => void, timeoutMs = 3 * MINUTES) =>
		it(
			name,
			(ctx) => {
				if (skipReason) return ctx.skip(skipReason);
				body();
			},
			timeoutMs,
		);

	need("the chain is the first rule of DOCKER-USER, once", () => {
		expect(dockerUserFirstIsNeo()).toBe(true);
		const count = sh("iptables -S DOCKER-USER | grep -c -- '-j NEO-DOCKER$'");
		expect(count.trim()).toBe("1");
		expect(sh("iptables -S NEO-DOCKER")).toContain(
			"-A NEO-DOCKER -i br0 -o br0 -j ACCEPT",
		);
	});

	need(
		"a bridged VM reaches the LAN, and does not once the rule is gone",
		() => {
			expect(pingFrom("neo-t-vm")).toBe(true);
			// negative control: without the chain Docker's FORWARD policy DROP eats br0 to br0 traffic
			fwOff();
			try {
				expect(pingFrom("neo-t-vm")).toBe(false);
			} finally {
				fwOn();
			}
			expect(pingFrom("neo-t-vm")).toBe(true);
		},
	);

	it(
		"a VM on libvirt's NAT network reaches the LAN",
		(ctx) => {
			if (skipReason) return ctx.skip(skipReason);
			if (!natReady)
				return ctx.skip("libvirt's default network could not be started here");
			expect(pingFrom("neo-t-nat")).toBe(true);
			// No negative control here: libvirt's own FORWARD chains (LIBVIRT_FWO) already accept this traffic, so it passes
			// with and without NEO-DOCKER; the rule is a second line for libvirt setups that keep theirs elsewhere.
			// What the chain adds is the other direction: a container may not reach a machine on the NAT network.
			expect(ctrPing("neo-t-fw-default", NAT_IP)).toBe(false);
			fwOff();
			try {
				expect(ctrPing("neo-t-fw-default", NAT_IP)).toBe(true);
			} finally {
				fwOn();
			}
			expect(ctrPing("neo-t-fw-default", NAT_IP)).toBe(false);
		},
		3 * MINUTES,
	);

	need(
		"a container on a network of the default pool cannot reach the LAN",
		() => {
			expect(
				sh(
					"docker network inspect neo-t-fw-default -f '{{(index .IPAM.Config 0).Subnet}}'",
				),
			).toMatch(/^172\.2[0-3]\./);
			expect(ctrPing("neo-t-fw-default", LAN_IP)).toBe(false);
			expect(ctrPing("neo-t-fw-default", VM_IP)).toBe(false);
			// negative control: it is the chain that stops it, not the routing
			fwOff();
			try {
				expect(ctrPing("neo-t-fw-default", LAN_IP)).toBe(true);
			} finally {
				fwOn();
			}
			expect(ctrPing("neo-t-fw-default", LAN_IP)).toBe(false);
		},
	);

	need("a container on the LAN pool (172.29.250.0/24) reaches the LAN", () => {
		expect(ctrPing("neo-t-fw-lan", LAN_IP)).toBe(true);
	});

	need("containers on one network still talk to each other", () => {
		sh(
			`docker run -d --name neo-t-fw-peer --network neo-t-fw-same ${BUSYBOX} sleep 600 >/dev/null`,
		);
		expect(ctrPing("neo-t-fw-same", "neo-t-fw-peer")).toBe(true);
	});

	need(
		"the rules and the VM's way to the LAN survive a restart of docker",
		() => {
			sh("systemctl restart docker");
			expect(waitUntil(dockerUserFirstIsNeo, 60)).toBe(true);
			expect(
				waitUntil(
					() =>
						run([
							"systemctl",
							"is-active",
							"--quiet",
							"neo-docker-firewall.service",
						]).status === 0,
					30,
				),
			).toBe(true);
			expect(pingFrom("neo-t-vm")).toBe(true);
			expect(ctrPing("neo-t-fw-default", LAN_IP)).toBe(false);
			expect(ctrPing("neo-t-fw-lan", LAN_IP)).toBe(true);
		},
	);

	need(
		"the rules come back after the whole target restarts",
		() => {
			// the namespaces and br0 do not survive a restart: the chain does (the unit is enabled), and so does the VM path
			const r = spawnSync("docker", ["restart", container], {
				encoding: "utf8",
				timeout: 300_000,
			});
			expect(r.status, r.stderr).toBe(0);
			expect(
				waitUntil(
					() =>
						/running|degraded/.test(
							run(["systemctl", "is-system-running"]).out,
						) && dockerUserFirstIsNeo(),
					240,
				),
			).toBe(true);
			expect(bridgeFiltering()).toBe(true);
			buildLan();
			expect(pingFrom("neo-t-vm")).toBe(true);
			expect(ctrPing("neo-t-fw-default", LAN_IP)).toBe(false);
		},
		10 * MINUTES,
	);

	need("remove takes the chain away and apply brings it back", () => {
		fwOff();
		expect(run(["iptables", "-S", "NEO-DOCKER"]).status).not.toBe(0);
		expect(sh("iptables -S DOCKER-USER")).not.toContain("NEO-DOCKER");
		fwOn();
		expect(dockerUserFirstIsNeo()).toBe(true);
	});

	// ---- the rules are keyed on the Docker bridges, not on address ranges (review I-1) ----

	need(
		"a container on a network with a subnet outside every pool cannot reach the LAN",
		() => {
			// what a compose file's `ipam: subnet: 10.99.77.0/24` or an owner's own default-address-pools gives
			expect(
				sh(
					"docker network inspect neo-t-fw-custom -f '{{(index .IPAM.Config 0).Subnet}}'",
				).trim(),
			).toBe("10.99.77.0/24");
			expect(ctrPing("neo-t-fw-custom", LAN_IP)).toBe(false);
			expect(ctrPing("neo-t-fw-custom", VM_IP)).toBe(false);
			fwOff();
			try {
				expect(ctrPing("neo-t-fw-custom", LAN_IP)).toBe(true);
			} finally {
				fwOn();
			}
			expect(ctrPing("neo-t-fw-custom", LAN_IP)).toBe(false);
		},
	);

	need("a container on docker0 cannot reach the LAN either", () => {
		sh(
			`docker run -d --name neo-t-fw-probe-bridge --label neo.test=1 ${BUSYBOX} sleep 3600 >/dev/null`,
		);
		expect(
			run([
				"docker",
				"exec",
				"neo-t-fw-probe-bridge",
				"ping",
				"-c",
				"2",
				"-W",
				"3",
				LAN_IP,
			]).status === 0,
		).toBe(false);
	});

	need("a container on an IPv6 network cannot reach the IPv6 LAN", () => {
		const v6 = (name: string) =>
			run(["docker", "exec", name, "ping6", "-c", "2", "-W", "3", LAN6])
				.status === 0;
		const name = "neo-t-fw-probe-six";
		if (run(["docker", "inspect", name]).status !== 0)
			sh(
				`docker run -d --name ${name} --network neo-t-fw-six --label neo.test=1 ${BUSYBOX} sleep 3600 >/dev/null`,
			);
		// the control first: without the chain the container must get through, or this host cannot route IPv6 for Docker
		fwOff();
		let reachable = false;
		try {
			reachable = v6(name);
		} finally {
			fwOn();
		}
		if (!reachable)
			return console.warn(
				"IPv6 from a container does not route on this target; control failed",
			);
		expect(v6(name)).toBe(false);
		expect(sh("ip6tables -S NEO-DOCKER")).toContain("-A NEO-DOCKER -i br-+");
	});

	need("the rules name the Docker bridges and no address pool", () => {
		const rules = sh("iptables -S NEO-DOCKER");
		for (const iface of ["docker0", "br-+", "neo-proxy"])
			expect(rules).toContain(`-A NEO-DOCKER -i ${iface} `);
		expect(rules).not.toMatch(/-A NEO-DOCKER -s 172\.(17|20|30)\./);
	});

	need("a VM on the NAT network cannot reach a container's address", () => {
		if (!natReady) return;
		const ip = sh(
			"docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' neo-t-fw-probe-same",
		).trim();
		if (!ip) return;
		expect(ns("neo-t-nat", `ping -c 2 -W 2 ${ip}`).status === 0).toBe(false);
	});

	need(
		"stopping Docker leaves the rules in place, and the unit runs before docker.service",
		() => {
			expect(
				sh("systemctl show -p Before --value neo-docker-firewall.service"),
			).toContain("docker.service");
			sh("systemctl stop docker.socket docker");
			try {
				expect(dockerUserFirstIsNeo()).toBe(true);
				expect(pingFrom("neo-t-vm")).toBe(true);
			} finally {
				sh("systemctl start docker");
			}
			expect(waitUntil(dockerUserFirstIsNeo, 60)).toBe(true);
		},
	);
});
