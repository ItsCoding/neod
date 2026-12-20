import { describe, expect, test } from "vitest";
import { createMockLan, MOCK_LAN, magicTarget } from "./lan.js";

function magic(mac: string): Uint8Array {
	const bytes = mac.split(":").map((h) => Number.parseInt(h, 16));
	return Uint8Array.from([
		...new Array<number>(6).fill(0xff),
		...Array.from({ length: 16 }, () => bytes).flat(),
	]);
}

const rowOf = (arp: string, ip: string) =>
	arp
		.split("\n")
		.find((l) => l.startsWith(`${ip} `))
		?.trim()
		.split(/\s+/);

describe("the scripted LAN", () => {
	test("br0 is 192.168.1.10/24 with the gateway at .1", async () => {
		const lan = createMockLan();
		expect(lan.interfaces()).toContainEqual(
			expect.objectContaining({
				name: "br0",
				address: "192.168.1.10",
				prefix: 24,
			}),
		);
		expect(await lan.readRoutes()).toContain("0101A8C0");
	});

	test("awake devices have complete entries, the sleeping PC an incomplete one, other interfaces are listed too", async () => {
		const arp = await createMockLan().readArp();
		expect(rowOf(arp, "192.168.1.1")).toEqual([
			"192.168.1.1",
			"0x1",
			"0x2",
			"f0:9f:c2:00:00:1a",
			"*",
			"br0",
		]);
		expect(rowOf(arp, MOCK_LAN.pcIp)?.slice(2, 4)).toEqual([
			"0x0",
			"00:00:00:00:00:00",
		]);
		expect(arp).toContain("docker0");
		expect(arp).toContain("virbr0");
	});

	test("a magic packet brings the PC up 3 s later", async () => {
		let now = 1_000_000;
		const lan = createMockLan({ clock: () => now });
		await lan.sendUdp({
			from: MOCK_LAN.address,
			to: MOCK_LAN.broadcast,
			port: 9,
			payload: magic(MOCK_LAN.pcMac),
			broadcast: true,
		});
		now += 2_999;
		expect(rowOf(await lan.readArp(), MOCK_LAN.pcIp)?.[2]).toBe("0x0");
		now += 1;
		expect(rowOf(await lan.readArp(), MOCK_LAN.pcIp)).toContain(MOCK_LAN.pcMac);
		expect(lan.sent()).toHaveLength(1);
		expect(lan.sent()[0]).toMatchObject({
			to: "192.168.1.255",
			port: 9,
			broadcast: true,
		});
	});

	test("other datagrams and magic packets for other MACs change nothing; setAwake sleeps a device", async () => {
		const lan = createMockLan();
		await lan.sendUdp({
			from: MOCK_LAN.address,
			to: "192.168.1.31",
			port: 9,
			payload: new Uint8Array(),
			broadcast: false,
		});
		await lan.sendUdp({
			from: MOCK_LAN.address,
			to: MOCK_LAN.broadcast,
			port: 9,
			payload: magic("de:ad:be:ef:00:01"),
			broadcast: true,
		});
		expect(rowOf(await lan.readArp(), MOCK_LAN.pcIp)?.[2]).toBe("0x0");
		lan.setAwake("3c:22:fb:00:00:13", false);
		expect(rowOf(await lan.readArp(), "192.168.1.20")?.[2]).toBe("0x0");
	});

	test("query answers mDNS for the Mac and NetBIOS for the PC, others time out", async () => {
		let now = 0;
		const lan = createMockLan({ clock: () => now });
		const ask = [0x12, 0x34, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 20, 0];
		const mdns = await lan.query({
			to: "192.168.1.20",
			port: 5353,
			payload: Uint8Array.from(ask),
			timeoutMs: 1000,
		});
		expect(mdns).not.toBeNull();
		expect(Buffer.from(mdns ?? []).toString("latin1")).toContain("macbook");
		// The PC sleeps: no answer until it is awake.
		const nb = {
			to: MOCK_LAN.pcIp,
			port: 137,
			payload: Uint8Array.from(ask),
			timeoutMs: 1000,
		};
		expect(await lan.query(nb)).toBeNull();
		await lan.sendUdp({
			from: MOCK_LAN.address,
			to: MOCK_LAN.broadcast,
			port: 9,
			payload: magic(MOCK_LAN.pcMac),
			broadcast: true,
		});
		now += 3000;
		expect(
			Buffer.from((await lan.query(nb)) ?? []).toString("latin1"),
		).toContain("GAMING-PC");
		expect(
			await lan.query({
				to: "192.168.1.60",
				port: 5353,
				payload: Uint8Array.from(ask),
				timeoutMs: 10,
			}),
		).toBeNull();
		expect(
			await lan.query({
				to: "192.168.1.99",
				port: 137,
				payload: Uint8Array.from(ask),
				timeoutMs: 10,
			}),
		).toBeNull();
	});
});

describe("magicTarget", () => {
	test("reads the MAC of a magic packet", () => {
		expect(magicTarget(magic("00:11:22:00:00:01"))).toBe("00:11:22:00:00:01");
	});
	test("refuses anything else", () => {
		const bad = magic("00:11:22:00:00:01");
		bad[101] = 0;
		expect(magicTarget(bad)).toBeNull();
		expect(magicTarget(new Uint8Array(102))).toBeNull();
		expect(magicTarget(new Uint8Array(101))).toBeNull();
	});
});
