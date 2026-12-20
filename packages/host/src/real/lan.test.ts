import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createRealLan, lanInterfaces } from "./lan.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});

const ARP = `IP address       HW type     Flags       HW address            Mask     Device
192.168.1.1        0x1         0x2         f0:9f:c2:00:00:1a     *        br0
`;
const ROUTE = `Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
br0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0
`;

const info = (
	over: Partial<NetworkInterfaceInfo> & { address: string },
): NetworkInterfaceInfo =>
	({
		netmask: "255.255.255.0",
		family: "IPv4",
		mac: "a4:bb:6d:00:00:18",
		internal: false,
		cidr: `${over.address}/24`,
		...over,
	}) as NetworkInterfaceInfo;

describe("the tables", () => {
	test("read /proc/net/arp and /proc/net/route under the root", async () => {
		const root = await mkdtemp(join(tmpdir(), "neo-lan-"));
		dirs.push(root);
		await mkdir(join(root, "proc/net"), { recursive: true });
		await writeFile(join(root, "proc/net/arp"), ARP);
		await writeFile(join(root, "proc/net/route"), ROUTE);
		const lan = createRealLan({ root });
		expect(await lan.readArp()).toBe(ARP);
		expect(await lan.readRoutes()).toBe(ROUTE);
	});

	test("a missing table rejects", async () => {
		const root = await mkdtemp(join(tmpdir(), "neo-lan-"));
		dirs.push(root);
		await expect(createRealLan({ root }).readArp()).rejects.toThrow();
	});
});

describe("interfaces", () => {
	test("IPv4 only, loopback out, prefix from the cidr or the netmask", () => {
		const got = lanInterfaces({
			lo: [info({ address: "127.0.0.1", internal: true })],
			br0: [
				info({ address: "192.168.1.10", cidr: "192.168.1.10/22" }),
				{
					...info({ address: "fe80::1" }),
					family: "IPv6",
				} as NetworkInterfaceInfo,
			],
			eth1: [
				info({
					address: "192.168.1.5",
					netmask: "255.255.255.128",
					cidr: null,
				}),
			],
			none: undefined,
		});
		expect(got).toEqual([
			{
				name: "br0",
				address: "192.168.1.10",
				prefix: 22,
				mac: "a4:bb:6d:00:00:18",
			},
			{
				name: "eth1",
				address: "192.168.1.5",
				prefix: 25,
				mac: "a4:bb:6d:00:00:18",
			},
		]);
	});

	test("the driver lists them through its seam", () => {
		const lan = createRealLan({
			interfaces: () => ({ br0: [info({ address: "192.168.1.10" })] }),
		});
		expect(lan.interfaces()).toHaveLength(1);
	});
});

describe("UDP on the loopback", () => {
	function listen(
		onMessage: (msg: Buffer, reply: (b: Uint8Array) => void) => void,
	) {
		return new Promise<{ port: number; close: () => void; got: Buffer[] }>(
			(resolve) => {
				const server = createSocket("udp4");
				const got: Buffer[] = [];
				server.on("message", (msg, from) => {
					got.push(msg);
					onMessage(msg, (b) => server.send(b, from.port, from.address));
				});
				server.bind(0, "127.0.0.1", () =>
					resolve({
						port: server.address().port,
						close: () => server.close(),
						got,
					}),
				);
			},
		);
	}

	test("sendUdp delivers the payload from the given address and closes", async () => {
		const server = await listen(() => {});
		try {
			const lan = createRealLan();
			await lan.sendUdp({
				from: "127.0.0.1",
				to: "127.0.0.1",
				port: server.port,
				payload: Uint8Array.from([1, 2, 3]),
				broadcast: false,
			});
			await new Promise((r) => setTimeout(r, 50));
			expect(server.got.map((b) => [...b])).toEqual([[1, 2, 3]]);
		} finally {
			server.close();
		}
	});

	test("sendUdp refuses a non-IPv4 address and rejects when it cannot bind", async () => {
		const lan = createRealLan();
		await expect(
			lan.sendUdp({
				from: "::1",
				to: "127.0.0.1",
				port: 9,
				payload: new Uint8Array(),
				broadcast: false,
			}),
		).rejects.toThrow();
		await expect(
			lan.sendUdp({
				from: "203.0.113.9",
				to: "127.0.0.1",
				port: 9,
				payload: new Uint8Array(),
				broadcast: false,
			}),
		).rejects.toThrow();
	});

	test("query resolves on the first answer", async () => {
		const server = await listen((msg, reply) =>
			reply(Uint8Array.from([...msg, 9])),
		);
		try {
			const answer = await createRealLan().query({
				to: "127.0.0.1",
				port: server.port,
				payload: Uint8Array.from([7]),
				timeoutMs: 1000,
			});
			expect([...(answer ?? [])]).toEqual([7, 9]);
		} finally {
			server.close();
		}
	});

	test("query gives null at the timeout and for a non-IPv4 target", async () => {
		const server = await listen(() => {});
		try {
			const lan = createRealLan();
			const t0 = Date.now();
			expect(
				await lan.query({
					to: "127.0.0.1",
					port: server.port,
					payload: Uint8Array.from([1]),
					timeoutMs: 100,
				}),
			).toBeNull();
			expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
			expect(
				await lan.query({
					to: "not-an-ip",
					port: 5353,
					payload: new Uint8Array(),
					timeoutMs: 100,
				}),
			).toBeNull();
		} finally {
			server.close();
		}
	});
});
