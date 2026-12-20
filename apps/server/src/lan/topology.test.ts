import type {
	DockerNetwork,
	LanDevice,
	Machine,
	MachineDetail,
	TailscaleStatus,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	buildTopology,
	createSourceCache,
	type TopologyDeps,
} from "./topology.js";

const device = (mac: string, over: Partial<LanDevice> = {}): LanDevice => ({
	mac,
	name: null,
	autoName: null,
	autoSource: null,
	displayName: mac,
	maker: null,
	kind: null,
	note: null,
	pinned: false,
	manual: false,
	known: true,
	isNew: false,
	privateMac: false,
	online: true,
	firstSeen: 1,
	lastSeen: 2,
	ipv4: "192.168.1.20",
	ipv6: [],
	vm: null,
	isGateway: false,
	graphX: null,
	graphY: null,
	...over,
});

const machine = (name: string, over: Partial<Machine> = {}): Machine =>
	({
		name,
		title: null,
		state: "running",
		ip: "192.168.1.90",
		...over,
	}) as Machine;
const detail = (
	name: string,
	nics: { mac: string; kind: "bridge" | "nat" | "other" }[],
) =>
	({
		name,
		nics: nics.map((n) => ({
			mac: n.mac,
			model: "virtio",
			source:
				n.kind === "bridge"
					? { kind: "bridge", bridge: "br0" }
					: { kind: n.kind },
			hostDevice: null,
		})),
	}) as unknown as MachineDetail;

const net = (
	name: string,
	over: Partial<DockerNetwork> = {},
): DockerNetwork => ({
	id: name,
	name,
	driver: "bridge",
	subnet: null,
	gateway: null,
	internal: false,
	stack: null,
	containers: 2,
	system: false,
	neoManaged: false,
	...over,
});

function base(over: Partial<TopologyDeps> = {}): TopologyDeps {
	return {
		lan: {
			devices: () => [device("3c:22:fb:00:00:13")],
			lanInfo: () => ({
				iface: "br0",
				address: "192.168.1.10",
				prefix: 24,
				sweep: "on",
				refusal: null,
			}),
			gateway: () => ({ ip: "192.168.1.1", mac: "f0:9f:c2:00:00:1a" }),
		},
		interfaces: () => [
			{
				name: "docker0",
				address: "172.17.0.1",
				prefix: 16,
				mac: "02:42:00:00:00:01",
			},
			{
				name: "br0",
				address: "192.168.1.10",
				prefix: 24,
				mac: "a4:bb:6d:00:00:18",
			},
		],
		hostname: () => "neo-host",
		...over,
	};
}

describe("buildTopology", () => {
	test("neod, the LAN, the gateway and the devices come from the service", async () => {
		const t = await buildTopology(base());
		expect(t.neo).toEqual({
			name: "neo-host",
			ip: "192.168.1.10",
			mac: "a4:bb:6d:00:00:18",
		});
		expect(t.lan.sweep).toBe("on");
		expect(t.gateway).toEqual({ ip: "192.168.1.1", mac: "f0:9f:c2:00:00:1a" });
		expect(t.devices).toHaveLength(1);
		expect(t.inside).toEqual({ bridgedVms: [], natVms: [], docker: [] });
		expect(t.tailnet).toEqual([]);
	});

	test("machines are sorted into bridged and NAT by their network interfaces", async () => {
		const machines = {
			list: () => [
				machine("win11", { title: "Windows 11" }),
				machine("ha", { state: "stopped", ip: null }),
				machine("both"),
				machine("foreign"),
			],
			get: async (name: string) =>
				name === "win11"
					? detail(name, [{ mac: "52:54:00:AA:00:01", kind: "bridge" }])
					: name === "ha"
						? detail(name, [{ mac: "52:54:00:aa:00:02", kind: "nat" }])
						: name === "both"
							? detail(name, [
									{ mac: "52:54:00:aa:00:03", kind: "bridge" },
									{ mac: "52:54:00:aa:00:04", kind: "nat" },
								])
							: detail(name, [{ mac: "52:54:00:aa:00:05", kind: "other" }]),
		};
		const t = await buildTopology(base({ machines }));
		expect(t.inside.bridgedVms).toEqual([
			{
				name: "win11",
				title: "Windows 11",
				mac: "52:54:00:aa:00:01",
				ip: "192.168.1.90",
				running: true,
			},
			{
				name: "both",
				title: "both",
				mac: "52:54:00:aa:00:03",
				ip: "192.168.1.90",
				running: true,
			},
		]);
		expect(t.inside.natVms).toEqual([
			{
				name: "ha",
				title: "ha",
				mac: "52:54:00:aa:00:02",
				ip: null,
				running: false,
			},
			{
				name: "both",
				title: "both",
				mac: "52:54:00:aa:00:04",
				ip: "192.168.1.90",
				running: true,
			},
		]);
	});

	test("a machine that cannot be read is left out, the others stay", async () => {
		const machines = {
			list: () => [machine("a"), machine("b")],
			get: async (name: string) => {
				if (name === "a") throw new Error("libvirt");
				return detail(name, [{ mac: "52:54:00:aa:00:02", kind: "bridge" }]);
			},
		};
		const t = await buildTopology(base({ machines }));
		expect(t.inside.bridgedVms.map((v) => v.name)).toEqual(["b"]);
	});

	test("Docker networks: system ones out, a stack network without LAN access is blocked, one with it is not, no stack means blocked", async () => {
		const stacks = {
			get: async (name: string) =>
				name === "open"
					? { lanAccess: true }
					: name === "closed"
						? { lanAccess: false }
						: null,
		};
		const docker = {
			list: async () => [
				net("bridge", { system: true }),
				net("open_default", {
					stack: "open" as DockerNetwork["stack"],
					containers: 3,
				}),
				net("closed_default", { stack: "closed" as DockerNetwork["stack"] }),
				net("gone_default", { stack: "gone" as DockerNetwork["stack"] }),
				net("mine"),
			],
		};
		const t = await buildTopology(base({ docker, stacks }));
		expect(t.inside.docker).toEqual([
			{
				network: "open_default",
				stack: "open",
				containers: 3,
				lanBlocked: false,
			},
			{
				network: "closed_default",
				stack: "closed",
				containers: 2,
				lanBlocked: true,
			},
			{
				network: "gone_default",
				stack: "gone",
				containers: 2,
				lanBlocked: true,
			},
			{ network: "mine", stack: null, containers: 2, lanBlocked: true },
		]);
	});

	test("a failing Docker source gives an empty list and the rest of the picture stays", async () => {
		const docker = {
			list: async () => {
				throw new Error("docker is down");
			},
		};
		const stacks = {
			get: async () => {
				throw new Error("db");
			},
		};
		const t = await buildTopology(base({ docker, stacks }));
		expect(t.inside.docker).toEqual([]);
		expect(t.devices).toHaveLength(1);
	});

	test("a stack that cannot be read counts as blocked", async () => {
		const docker = {
			list: async () => [
				net("x_default", { stack: "x" as DockerNetwork["stack"] }),
			],
		};
		const stacks = {
			get: async () => {
				throw new Error("db");
			},
		};
		expect(
			(await buildTopology(base({ docker, stacks }))).inside.docker[0]
				?.lanBlocked,
		).toBe(true);
	});

	test("Tailscale peers while it runs; nothing when it is stopped or fails", async () => {
		const status = (backend: TailscaleStatus["backend"]) =>
			({
				backend,
				peers: [{ name: "laptop.example-tailnet.ts.net", ips: ["100.64.0.9"] }],
			}) as unknown as TailscaleStatus;
		expect(
			(await buildTopology(base({ tailscale: async () => status("running") })))
				.tailnet,
		).toEqual([{ name: "laptop.example-tailnet.ts.net", ips: ["100.64.0.9"] }]);
		expect(
			(await buildTopology(base({ tailscale: async () => status("stopped") })))
				.tailnet,
		).toEqual([]);
		expect(
			(
				await buildTopology(
					base({
						tailscale: async () => {
							throw new Error("no tailscale");
						},
					}),
				)
			).tailnet,
		).toEqual([]);
	});

	test("details of a hidden app are blanked: plain numbered nodes of the same kind, nothing of the real names, MACs or addresses", async () => {
		const machines = {
			list: () => [machine("secret-vm", { title: "Secret VM" }), machine("ha")],
			get: async (name: string) =>
				name === "secret-vm"
					? detail(name, [{ mac: "52:54:00:aa:00:01", kind: "bridge" }])
					: detail(name, [{ mac: "52:54:00:aa:00:02", kind: "nat" }]),
		};
		const docker = {
			list: async () => [
				net("secretstack_default", {
					stack: "secretstack" as DockerNetwork["stack"],
					containers: 4,
				}),
			],
		};
		const stacks = { get: async () => ({ lanAccess: true }) };
		const tailscale = async () =>
			({
				backend: "running",
				peers: [
					{ name: "secret-laptop.example-tailnet.ts.net", ips: ["100.64.0.9"] },
				],
			}) as unknown as TailscaleStatus;
		const deps = base({
			machines,
			docker,
			stacks,
			tailscale,
			lan: {
				...base().lan,
				devices: () => [
					device("3c:22:fb:00:00:13"),
					device("52:54:00:aa:00:01", {
						vm: { name: "secret-vm" },
						displayName: "secret-vm",
						ipv4: "192.168.1.90",
					}),
				],
			},
		});
		const shown = await buildTopology(deps);
		expect(shown.devices).toHaveLength(2);
		expect(shown.inside.bridgedVms[0]?.name).toBe("secret-vm");

		const hidden = await buildTopology(deps, {
			machines: true,
			docker: true,
			tailnet: true,
		});
		expect(hidden.inside.bridgedVms).toEqual([
			{ name: "VM 1", title: "VM 1", mac: "", ip: null, running: false },
		]);
		expect(hidden.inside.natVms).toEqual([
			{ name: "VM 2", title: "VM 2", mac: "", ip: null, running: false },
		]);
		expect(hidden.inside.docker).toEqual([
			{
				network: "Docker network 1",
				stack: null,
				containers: 0,
				lanBlocked: false,
			},
		]);
		expect(hidden.tailnet).toEqual([{ name: "Peer 1", ips: [] }]);
		expect(hidden.devices.map((x) => x.mac)).toEqual(["3c:22:fb:00:00:13"]);
		const text = JSON.stringify(hidden);
		for (const secret of [
			"secret",
			"Secret",
			"52:54:00",
			"192.168.1.90",
			"100.64.0.9",
		])
			expect(text).not.toContain(secret);

		// each part is hidden on its own
		const onlyDocker = await buildTopology(deps, { docker: true });
		expect(onlyDocker.inside.bridgedVms[0]?.name).toBe("secret-vm");
		expect(onlyDocker.tailnet[0]?.name).toBe(
			"secret-laptop.example-tailnet.ts.net",
		);
		expect(onlyDocker.inside.docker[0]?.network).toBe("Docker network 1");
	});

	describe("source cache", () => {
		test("a second build inside the TTL reuses the machines, Docker and Tailscale reads; the devices stay live", async () => {
			let now = 1_000;
			const calls = { machines: 0, details: 0, docker: 0, stacks: 0, ts: 0 };
			let pinned = false;
			const deps = base({
				cache: createSourceCache(() => now),
				machines: {
					list: () => {
						calls.machines += 1;
						return [machine("ha")];
					},
					get: async (name: string) => {
						calls.details += 1;
						return detail(name, [{ mac: "52:54:00:aa:00:02", kind: "nat" }]);
					},
				},
				docker: {
					list: async () => {
						calls.docker += 1;
						return [net("a_default", { stack: "a" as DockerNetwork["stack"] })];
					},
				},
				stacks: {
					get: async () => {
						calls.stacks += 1;
						return { lanAccess: true };
					},
				},
				tailscale: async () => {
					calls.ts += 1;
					return {
						backend: "running",
						peers: [{ name: "p", ips: ["100.64.0.1"] }],
					} as unknown as TailscaleStatus;
				},
				lan: {
					...base().lan,
					devices: () => [device("3c:22:fb:00:00:13", { pinned })],
				},
			});
			await buildTopology(deps);
			pinned = true;
			now += 4_000;
			const second = await buildTopology(deps);
			expect(calls).toEqual({
				machines: 1,
				details: 1,
				docker: 1,
				stacks: 1,
				ts: 1,
			});
			expect(second.devices[0]?.pinned).toBe(true);
			expect(second.inside.natVms).toHaveLength(1);

			// machines and Docker are read again after 5 s, Tailscale only after 30 s
			now += 2_000;
			await buildTopology(deps);
			expect(calls.machines).toBe(2);
			expect(calls.docker).toBe(2);
			expect(calls.ts).toBe(1);
			now += 25_000;
			await buildTopology(deps);
			expect(calls.ts).toBe(2);
		});

		test("calls that overlap share one read, and a failed Tailscale read is asked again", async () => {
			let ts = 0;
			let machines = 0;
			const deps = base({
				cache: createSourceCache(() => 0),
				machines: {
					list: () => {
						machines += 1;
						return [];
					},
					get: async (name: string) => detail(name, []),
				},
				tailscale: async () => {
					ts += 1;
					throw new Error("down");
				},
			});
			await Promise.all([buildTopology(deps), buildTopology(deps)]);
			expect(machines).toBe(1);
			await buildTopology(deps);
			expect(ts).toBeGreaterThan(1);
		});

		test("a hidden part is cut from the cached picture per caller", async () => {
			const deps = base({
				cache: createSourceCache(() => 0),
				machines: {
					list: () => [machine("secret-vm")],
					get: async (name: string) =>
						detail(name, [{ mac: "52:54:00:aa:00:01", kind: "bridge" }]),
				},
			});
			const hidden = await buildTopology(deps, { machines: true });
			const shown = await buildTopology(deps);
			expect(JSON.stringify(hidden)).not.toContain("secret-vm");
			expect(shown.inside.bridgedVms[0]?.name).toBe("secret-vm");
		});
	});

	test("a host without an IPv4 LAN still gives a picture", async () => {
		const t = await buildTopology(
			base({
				lan: {
					devices: () => [],
					lanInfo: () => ({
						iface: "",
						address: "",
						prefix: 0,
						sweep: "refused",
						refusal: "x",
					}),
					gateway: () => null,
				},
				interfaces: () => [],
			}),
		);
		expect(t.neo).toEqual({ name: "neo-host", ip: "", mac: "" });
		expect(t.gateway).toBeNull();
	});
});
