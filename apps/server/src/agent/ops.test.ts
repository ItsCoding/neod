import type { NetworkInterfaceInfo } from "node:os";
import { createMockOpsFacts } from "@neo/host";
import { AGENT_OPS, BoxInfo, NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	type AgentDeps,
	type BoxInfoSources,
	createAgentOps,
	defaultInterface,
	hashMachineId,
	parseOsRelease,
	readBoxInfo,
} from "./ops.js";

const ROUTES = [
	"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
	"wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0",
	"enp1s0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
	"enp1s0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0",
	"",
].join("\n");

const iface = (
	address: string,
	mac: string,
	family: "IPv4" | "IPv6" = "IPv4",
	internal = false,
): NetworkInterfaceInfo =>
	({
		address,
		netmask: "255.255.255.0",
		family,
		mac,
		internal,
		cidr: `${address}/24`,
	}) as NetworkInterfaceInfo;

const sources = (over: Partial<BoxInfoSources> = {}): BoxInfoSources => ({
	readFile: async (path) => {
		if (path === "/proc/net/route") return ROUTES;
		if (path === "/etc/os-release")
			return 'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nID=debian\n';
		throw new Error(`no ${path}`);
	},
	hostName: () => "box-2",
	kernel: () => "6.12.0-1-amd64",
	uptime: () => 1234.9,
	threads: () => 4,
	totalMemory: () => 8_000_000_000,
	diskFree: async () => 120_000_000_000,
	interfaces: () => ({
		lo: [iface("127.0.0.1", "00:00:00:00:00:00", "IPv4", true)],
		wlan0: [iface("192.168.1.99", "02:00:00:00:00:99")],
		enp1s0: [
			iface("fe80::1", "02:00:00:00:00:01", "IPv6"),
			iface("192.168.1.20", "02:00:00:00:00:01"),
		],
	}),
	...over,
});

describe("parsing", () => {
	test("the pretty name of os-release, quoted or not", () => {
		expect(
			parseOsRelease('NAME=Debian\nPRETTY_NAME="Debian GNU/Linux 13"\n'),
		).toBe("Debian GNU/Linux 13");
		expect(parseOsRelease("PRETTY_NAME=Plain\n")).toBe("Plain");
		expect(parseOsRelease("ID=x\n")).toBeNull();
	});

	test("the default route with the lowest metric names the interface", () => {
		expect(defaultInterface(ROUTES)).toBe("enp1s0");
		expect(defaultInterface("Iface\tDestination\n")).toBeNull();
		expect(defaultInterface("")).toBeNull();
	});

	test("the machine id is only ever sent as a hash", () => {
		const hash = hashMachineId("0123456789abcdef0123456789abcdef");
		expect(hash).toMatch(/^[0-9a-f]{32}$/);
		expect(hash).not.toContain("0123456789abcdef0123456789abcdef");
		expect(hashMachineId("0123456789abcdef0123456789abcdef")).toBe(hash);
		expect(hashMachineId("fedcba9876543210fedcba9876543210")).not.toBe(hash);
	});
});

describe("box.info", () => {
	test("reads the host, the default interface and what is free", async () => {
		const info = await readBoxInfo(sources());
		expect(BoxInfo.safeParse(info).success).toBe(true);
		expect(info).toEqual({
			hostName: "box-2",
			os: "Debian GNU/Linux 13 (trixie)",
			kernel: "6.12.0-1-amd64",
			uptimeSeconds: 1234,
			threads: 4,
			memoryBytes: 8_000_000_000,
			diskFreeBytes: 120_000_000_000,
			mac: "02:00:00:00:00:01",
			address: "192.168.1.20",
			docker: null,
		});
	});

	test("tells the versions of Docker, and null when they cannot be read", async () => {
		const docker = { version: "28.5.1", compose: "2.40.0" };
		const there = await readBoxInfo(sources({ docker: async () => docker }));
		expect(there.docker).toEqual(docker);
		const broken = await readBoxInfo(
			sources({
				docker: async () => {
					throw new Error("no docker");
				},
			}),
		);
		expect(broken.docker).toBeNull();
		expect(BoxInfo.safeParse(broken).success).toBe(true);
	});

	test("no default route, no os-release and a zero mac are nulls and fallbacks, not failures", async () => {
		const info = await readBoxInfo(
			sources({
				readFile: async () => {
					throw new Error("nothing");
				},
				interfaces: () => ({}),
			}),
		);
		expect(BoxInfo.safeParse(info).success).toBe(true);
		expect(info.mac).toBeNull();
		expect(info.address).toBeNull();
		expect(info.os).toBe("Linux 6.12.0-1-amd64");
		const zero = await readBoxInfo(
			sources({
				interfaces: () => ({
					enp1s0: [iface("192.168.1.20", "00:00:00:00:00:00")],
				}),
			}),
		);
		expect(zero.mac).toBeNull();
		expect(zero.address).toBe("192.168.1.20");
	});

	test("an odd host name or a failing disk reading does not break the answer", async () => {
		const info = await readBoxInfo(
			sources({
				hostName: () => "",
				diskFree: async () => {
					throw new Error("no statfs");
				},
			}),
		);
		expect(BoxInfo.safeParse(info).success).toBe(true);
		expect(info.hostName).toBe("unknown");
		expect(info.diskFreeBytes).toBe(0);
	});
});

describe("the operations", () => {
	const make = (over: Partial<AgentDeps> = {}) =>
		createAgentOps({
			info: async () => readBoxInfo(sources()),
			now: () => 1_700_000_000_000,
			...over,
		});
	const ctx = (signal = new AbortController().signal) => ({
		signal,
		progress: () => {},
		event: () => {},
	});

	test("a handler for every operation of the table and none besides", () => {
		const ops = make();
		expect(Object.keys(ops.defs).sort()).toEqual(Object.keys(AGENT_OPS).sort());
		expect(Object.keys(ops.handlers).sort()).toEqual(
			Object.keys(AGENT_OPS).sort(),
		);
		expect(ops.defs).toBe(AGENT_OPS);
	});

	test("ping and info", async () => {
		const ops = make();
		expect(await ops.handlers["box.ping"]({}, ctx())).toEqual({
			t: 1_700_000_000_000,
		});
		expect(await ops.handlers["box.info"]({}, ctx())).toMatchObject({
			hostName: "box-2",
		});
	});

	test("disk.counters answers this box's counters, and says it cannot where there is no reader", async () => {
		const counters = {
			bootId: "boot-1",
			uptimeMs: 1,
			disks: [],
			groups: [],
			truncated: false,
		};
		const ops = make({ diskCounters: async () => counters });
		expect(await ops.handlers["disk.counters"]({}, ctx())).toBe(counters);
		await expect(
			make().handlers["disk.counters"]({}, ctx()),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("ops.facts answers for this box, and says it cannot where there is no reader", async () => {
		const read = createMockOpsFacts({ role: "worker" });
		const ops = make({ opsFacts: read });
		expect(await ops.handlers["ops.facts"]({}, ctx())).toMatchObject({
			bootId: "00000000-0000-4000-8000-000000000002",
		});
		await expect(make().handlers["ops.facts"]({}, ctx())).rejects.toMatchObject(
			{ code: "UNAVAILABLE" },
		);
	});

	test("helper.call refuses an operation that is not on the allow-list", async () => {
		let called = 0;
		const ops = make({
			helper: {
				call: async () => {
					called += 1;
					return null;
				},
			},
		});
		const error = await ops.handlers["helper.call"](
			{ op: "power.read", args: {} },
			ctx(),
		).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error).toMatchObject({ code: "FORBIDDEN" });
		expect(called).toBe(0);
	});

	test("terminal.info says the login user the terminal key opens, and nothing else", async () => {
		const ops = make({ loginUser: async () => "user" });
		expect(await ops.handlers["terminal.info"]({}, ctx())).toEqual({
			loginUser: "user",
		});
	});

	test("terminal.info is unavailable when the box does not know its login user, and never passes a odd name on", async () => {
		for (const name of [
			null,
			"",
			"-oProxyCommand=x",
			"a b",
			"Root",
			"x".repeat(40),
		])
			await expect(
				make({ loginUser: async () => name }).handlers["terminal.info"](
					{},
					ctx(),
				),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			make().handlers["terminal.info"]({}, ctx()),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("the default allow-list is reboot, switch-off, release and the terminal switch, and nothing else", async () => {
		const seen: string[] = [];
		const ops = make({
			helper: {
				call: async (op) => {
					seen.push(op);
					return { ok: true };
				},
			},
		});
		for (const op of [
			"system.reboot",
			"system.poweroff",
			"box.release",
			"box.terminal.set",
		])
			await ops.handlers["helper.call"]({ op, args: {} }, ctx());
		expect(seen).toEqual([
			"system.reboot",
			"system.poweroff",
			"box.release",
			"box.terminal.set",
		]);
		for (const op of [
			"mount.start",
			"neo.update.apply",
			"drive.format",
			"apt.upgrade",
		])
			await expect(
				ops.handlers["helper.call"]({ op, args: {} }, ctx()),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(seen).toHaveLength(4);
	});

	test("helper.call passes an allowed operation on, with the abort signal and progress", async () => {
		const seen: unknown[] = [];
		const controller = new AbortController();
		const ops = make({
			helperAllow: ["power.read"],
			helper: {
				call: async (op, args, opts) => {
					opts.onProgress?.({ step: 1 });
					seen.push(op, args, opts.signal === controller.signal);
					return { watts: 3 };
				},
			},
		});
		const progress: unknown[] = [];
		const result = await ops.handlers["helper.call"](
			{ op: "power.read", args: { a: 1 } },
			{ ...ctx(controller.signal), progress: (p: unknown) => progress.push(p) },
		);
		expect(result).toEqual({ watts: 3 });
		expect(seen).toEqual(["power.read", { a: 1 }, true]);
		expect(progress).toEqual([{ step: 1 }]);
	});

	test("an allowed operation without a helper is unavailable", async () => {
		const ops = make({ helperAllow: ["power.read"] });
		await expect(
			ops.handlers["helper.call"]({ op: "power.read", args: {} }, ctx()),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
