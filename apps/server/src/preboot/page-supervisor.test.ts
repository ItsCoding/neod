import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, test, vi } from "vitest";
import { type ChildHandle, createPageSupervisor } from "./page-supervisor.js";

const ROUTE =
	"Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n" +
	"enp0s2\t00000000\t0102A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n";

const v4 = (address: string): NetworkInterfaceInfo =>
	({ address, family: "IPv4", internal: false }) as NetworkInterfaceInfo;

function rig() {
	const ifaces: Record<string, NetworkInterfaceInfo[]> = {
		lo: [
			{
				address: "127.0.0.1",
				family: "IPv4",
				internal: true,
			} as NetworkInterfaceInfo,
		],
		enp0s2: [v4("192.168.1.2")],
	};
	const spawned: {
		address: string;
		killed: boolean;
		exit: () => void;
		attached: boolean;
	}[] = [];
	const clock = { t: 0 };
	const logs: string[] = [];
	const sup = createPageSupervisor({
		interfaces: () => ifaces,
		routeText: () => ROUTE,
		mode: "unlock",
		spawnChild: (address): ChildHandle => {
			let onExit: () => void = () => {};
			const rec = {
				address,
				killed: false,
				attached: false,
				exit: () => onExit(),
			};
			spawned.push(rec);
			return {
				stream: {} as never,
				kill: () => {
					rec.killed = true;
				},
				onExit: (cb) => {
					onExit = cb;
				},
			};
		},
		attach: () => {
			const last = spawned.at(-1);
			if (last) last.attached = true;
		},
		now: () => clock.t,
		log: (l) => logs.push(l),
	});
	return { ifaces, spawned, clock, logs, sup };
}

describe("the page supervisor", () => {
	test("starts one child per LAN or Tailscale address, never loopback or a wildcard", () => {
		const r = rig();
		r.ifaces.tailscale0 = [v4("100.64.0.3")];
		r.ifaces.enp0s2 = [v4("192.168.1.2"), v4("0.0.0.0")];
		r.sup.tick();
		expect(r.spawned.map((s) => s.address).sort()).toEqual([
			"100.64.0.3",
			"192.168.1.2",
		]);
		expect(r.spawned.every((s) => s.attached)).toBe(true);
	});

	test("an address that comes late (tailscale0) gets its own child, the first one is left alone", () => {
		const r = rig();
		r.sup.tick();
		expect(r.spawned).toHaveLength(1);
		r.sup.tick();
		expect(r.spawned).toHaveLength(1);
		r.ifaces.tailscale0 = [v4("100.64.0.3")];
		r.sup.tick();
		expect(r.spawned.map((s) => s.address)).toEqual([
			"192.168.1.2",
			"100.64.0.3",
		]);
		expect(r.spawned[0]?.killed).toBe(false);
	});

	test("an address that goes away stops its child", () => {
		const r = rig();
		r.ifaces.tailscale0 = [v4("100.64.0.3")];
		r.sup.tick();
		r.ifaces.tailscale0 = [];
		r.sup.tick();
		expect(r.spawned.find((s) => s.address === "100.64.0.3")?.killed).toBe(
			true,
		);
		expect(r.spawned.find((s) => s.address === "192.168.1.2")?.killed).toBe(
			false,
		);
		expect(r.sup.addresses()).toEqual(["192.168.1.2"]);
	});

	test("a child that dies is started again, not faster than every 5 seconds", () => {
		const r = rig();
		r.sup.tick();
		r.spawned[0]?.exit();
		r.clock.t += 1000;
		r.sup.tick();
		expect(r.spawned).toHaveLength(1);
		r.clock.t += 5000;
		r.sup.tick();
		expect(r.spawned).toHaveLength(2);
		expect(r.sup.addresses()).toEqual(["192.168.1.2"]);
	});

	test("close stops every child and the timer", () => {
		vi.useFakeTimers();
		try {
			const r = rig();
			r.sup.start();
			r.ifaces.tailscale0 = [v4("100.64.0.3")];
			vi.advanceTimersByTime(2100);
			expect(r.spawned).toHaveLength(2);
			r.sup.close();
			expect(r.spawned.every((s) => s.killed)).toBe(true);
			vi.advanceTimersByTime(10_000);
			expect(r.spawned).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
