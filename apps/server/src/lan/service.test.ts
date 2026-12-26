import {
	createMockLan,
	type LanDriver,
	MOCK_LAN,
	type MockLan,
	magicTarget,
} from "@neo/host";
import { MAX_LAN_DEVICES, type Machine, type MachineDetail } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	ARP_SETTLE_MS,
	LanError,
	LanService,
	type LanServiceDeps,
	WAKE_MIN_GAP_MS,
} from "./service.js";
import {
	readLearningUntil,
	writeLanSettings,
	writeLearningUntil,
} from "./settings.js";
import { addManual, applyChanges, getDevice, upsertSeen } from "./store.js";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const NAS = "00:11:32:00:00:03";
const MAC = "3c:22:fb:00:00:13";
const TV = "a8:23:fe:00:00:19";
const PHONE = "da:a1:19:00:00:70";
const GATEWAY = "f0:9f:c2:00:00:1a";

const dbs: ReturnType<typeof openDb>[] = [];
const services: LanService[] = [];

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(T0);
});
afterEach(() => {
	for (const s of services.splice(0)) s.stop();
	for (const db of dbs.splice(0)) db.$client.close();
	vi.useRealTimers();
});

function fakeMachine(name: string): Machine {
	return { name, title: name } as Machine;
}

function setup(
	over: Omit<Partial<LanServiceDeps>, "machines" | "host"> & {
		sweepMinutes?: number;
		mutePrivate?: boolean;
		learningUntil?: number;
		machines?: { name: string; mac: string }[];
		host?: LanDriver;
	} = {},
) {
	const {
		sweepMinutes,
		mutePrivate,
		learningUntil,
		machines: machineList,
		host,
		...deps
	} = over;
	const db = over.db ?? openDb(":memory:");
	if (!over.db) {
		dbs.push(db);
		runMigrations(db);
	}
	writeLanSettings(
		db,
		{
			sweepMinutes: sweepMinutes ?? 0,
			mutePrivate: mutePrivate ?? false,
		},
		T0,
	);
	if (learningUntil !== undefined) writeLearningUntil(db, learningUntil, T0);
	const lan: MockLan = createMockLan();
	const errors: [string, unknown][] = [];
	const machines = machineList ?? [];
	const ping = vi.fn(async (_ip: string, _ms: number) => ({ ok: false }));
	const service = new LanService({
		db,
		host: host ?? lan,
		clock: () => Date.now(),
		reverse: async () => [],
		machines: {
			list: () => machines.map((m) => fakeMachine(m.name)),
			get: async (name) => {
				const m = machines.find((x) => x.name === name);
				if (!m) throw new Error("no such machine");
				return {
					name,
					nics: [
						{
							mac: m.mac,
							model: "virtio",
							source: { kind: "bridge", bridge: "br0" },
							hostDevice: null,
						},
					],
				} as unknown as MachineDetail;
			},
		},
		ping,
		onError: (what, e) => errors.push([what, e]),
		...deps,
	});
	services.push(service);
	return { db, lan, service, errors, ping };
}

const settle = async (ms = 0) => {
	await vi.advanceTimersByTimeAsync(ms);
	await vi.advanceTimersByTimeAsync(0);
};

describe("first start", () => {
	test("learns the devices, sets learningUntil and marks what it found known", async () => {
		const { db, service, errors } = setup();
		service.start();
		await settle();
		await service.settle();
		expect(readLearningUntil(db)).toBe(T0 + 24 * 3_600_000);
		const devices = service.devices();
		expect(devices.map((d) => d.mac).sort()).toEqual(
			[GATEWAY, NAS, MAC, TV, PHONE].sort(),
		);
		expect(devices.every((d) => d.known && d.online)).toBe(true);
		expect(devices.find((d) => d.mac === GATEWAY)).toMatchObject({
			isGateway: true,
			ipv4: "192.168.1.1",
			maker: expect.stringMatching(/Ubiquiti/),
		});
		expect(devices.find((d) => d.mac === PHONE)).toMatchObject({
			privateMac: true,
			maker: null,
		});
		// no attention during learning, and no error
		expect(service.attention()).toEqual([]);
		expect(errors).toEqual([]);
		// other interfaces' ARP rows are not LAN devices
		expect(
			devices.some(
				(d) => d.ipv4 === "172.17.0.2" || d.ipv4 === "192.168.122.50",
			),
		).toBe(false);
	});

	test("a second start keeps learningUntil and closes what the last run left open at its heartbeat", async () => {
		const first = setup();
		first.service.start();
		await settle();
		first.service.stop();
		const until = readLearningUntil(first.db);
		const heartbeat = Date.now();
		vi.setSystemTime(T0 + 3 * 3_600_000);
		const second = setup({ db: first.db });
		second.service.start();
		await settle();
		expect(readLearningUntil(first.db)).toBe(until);
		const rows = first.db.$client
			.prepare("select `from`, `to` from lan_presence order by id")
			.all() as { from: number; to: number | null }[];
		const closed = rows.filter((r) => r.to !== null);
		expect(closed.length).toBeGreaterThan(0);
		expect(closed.every((r) => r.to === heartbeat)).toBe(true);
		// the second run opened its own
		expect(rows.some((r) => r.to === null)).toBe(true);
	});

	test("names found on the network are kept (NetBIOS for the NAS, mDNS for the Mac, DNS first)", async () => {
		const { service } = setup({
			reverse: async (ip: string) =>
				ip === "192.168.1.60" ? ["Living-Room-TV.lan."] : [],
		});
		service.start();
		await settle();
		await service.settle();
		const byMac = (mac: string) => service.device(mac);
		expect(byMac(NAS)).toMatchObject({
			autoName: "NAS",
			autoSource: "netbios",
			displayName: "NAS",
		});
		expect(byMac(MAC)).toMatchObject({
			autoName: "macbook",
			autoSource: "mdns",
		});
		expect(byMac(TV)).toMatchObject({
			autoName: "Living-Room-TV.lan",
			autoSource: "dns",
		});
		expect(byMac(GATEWAY)).toMatchObject({
			autoName: null,
			displayName: expect.stringContaining("device"),
		});
	});
});

describe("the sweep", () => {
	test("sends one datagram per address at 50 per second, then reads the table", async () => {
		const { lan, service } = setup({ sweepMinutes: 5 });
		service.start();
		await settle();
		const datagrams = () =>
			lan.sent().filter((s) => !s.broadcast && s.port === 9);
		// the sweep started at once; the first datagram goes immediately, one more every 20 ms
		expect(datagrams().length).toBeGreaterThanOrEqual(1);
		await settle(1000);
		expect(datagrams().length).toBeGreaterThanOrEqual(50);
		expect(datagrams().length).toBeLessThanOrEqual(52);
		await settle(4300);
		expect(datagrams()).toHaveLength(253);
		const to = datagrams().map((s) => s.to);
		expect(new Set(to).size).toBe(253);
		expect(to).not.toContain("192.168.1.0");
		expect(to).not.toContain("192.168.1.255");
		expect(to).not.toContain(MOCK_LAN.address);
		expect(
			datagrams().every(
				(s) => s.from === MOCK_LAN.address && s.payload.length === 0,
			),
		).toBe(true);
		// nothing more until the interval
		await settle(ARP_SETTLE_MS);
		expect(datagrams()).toHaveLength(253);
		await settle(5 * MIN);
		expect(datagrams()).toHaveLength(506);
	});

	test("a device that stops answering is offline after two sweeps, not one", async () => {
		const { lan, service } = setup({ sweepMinutes: 5 });
		lan.setAwake(MOCK_LAN.pcMac, true);
		service.start();
		await settle(30_000);
		expect(service.device(MOCK_LAN.pcMac)?.online).toBe(true);
		lan.setAwake(MOCK_LAN.pcMac, false);
		// sweep 2 at 5 min: one miss
		await settle(5 * MIN);
		expect(service.device(MOCK_LAN.pcMac)?.online).toBe(true);
		// sweep 3 at 10 min: gone
		await settle(5 * MIN);
		expect(service.device(MOCK_LAN.pcMac)?.online).toBe(false);
		const presence = service.presenceOf(MOCK_LAN.pcMac);
		expect(presence.intervals).toHaveLength(1);
		expect(presence.intervals[0]?.to).not.toBeNull();
		// the others stayed online
		expect(service.device(NAS)?.online).toBe(true);
	});

	test("with the sweep off a device needs 10 minutes without a sighting", async () => {
		const { lan, service } = setup({ sweepMinutes: 0 });
		service.start();
		await settle(1000);
		expect(lan.sent().filter((s) => s.port === 9)).toHaveLength(0);
		expect(service.device(TV)?.online).toBe(true);
		lan.setAwake(TV, false);
		await settle(9 * MIN);
		expect(service.device(TV)?.online).toBe(true);
		await settle(2 * MIN);
		expect(service.device(TV)?.online).toBe(false);
	});

	test("a LAN larger than /22 is refused and not swept, devices are still learned", async () => {
		const real = createMockLan();
		const host: LanDriver = {
			...real,
			interfaces: () => [
				{
					name: "br0",
					address: "192.168.1.10",
					prefix: 21,
					mac: "a4:bb:6d:00:00:18",
				},
			],
		};
		const { service } = setup({ sweepMinutes: 5, host });
		service.start();
		await settle(30_000);
		expect(service.lanInfo()).toMatchObject({
			iface: "br0",
			prefix: 21,
			sweep: "refused",
		});
		expect(service.lanInfo().refusal).toMatch(/larger than \/22/);
		expect(real.sent()).toHaveLength(0);
		expect(service.devices().length).toBeGreaterThan(0);
	});

	test("a public LAN address is refused", async () => {
		const real = createMockLan();
		const host: LanDriver = {
			...real,
			interfaces: () => [
				{
					name: "br0",
					address: "8.8.8.10",
					prefix: 24,
					mac: "a4:bb:6d:00:00:18",
				},
			],
		};
		const { service } = setup({ sweepMinutes: 5, host });
		service.start();
		await settle(1000);
		expect(service.lanInfo().sweep).toBe("refused");
		expect(service.lanInfo().refusal).toMatch(/not a private range/);
		expect(real.sent()).toHaveLength(0);
	});

	test("lanInfo says on, off, and the interface", async () => {
		const { service } = setup({ sweepMinutes: 5 });
		service.start();
		await settle(10);
		expect(service.lanInfo()).toEqual({
			iface: "br0",
			address: "192.168.1.10",
			prefix: 24,
			sweep: "on",
			refusal: null,
		});
		service.setSettings({ sweepMinutes: 0, mutePrivate: false });
		expect(service.lanInfo().sweep).toBe("off");
		expect(service.gateway()).toEqual({ ip: "192.168.1.1", mac: GATEWAY });
	});

	test("setSettings re-arms the timer; turning the sweep on sweeps at once", async () => {
		const { lan, service } = setup({ sweepMinutes: 0 });
		service.start();
		await settle(1000);
		expect(lan.sent()).toHaveLength(0);
		service.setSettings({ sweepMinutes: 10, mutePrivate: true });
		await settle(6000);
		expect(lan.sent().filter((s) => s.port === 9).length).toBe(253);
		expect(service.settings()).toEqual({ sweepMinutes: 10, mutePrivate: true });
		// a sweep every 10 minutes now
		await settle(10 * MIN);
		expect(lan.sent().filter((s) => s.port === 9).length).toBe(506);
		expect(() =>
			service.setSettings({ sweepMinutes: 61, mutePrivate: false }),
		).toThrow();
	});

	test("sweeps at once also where the caller stored the new value itself and says what was before", async () => {
		const { lan, db, service } = setup({ sweepMinutes: 0 });
		service.start();
		await settle(1000);
		const before = service.settings();
		const next = { sweepMinutes: 10, mutePrivate: false };
		writeLanSettings(db, next, 1);
		service.setSettings(next, before);
		await settle(6000);
		expect(lan.sent().filter((s) => s.port === 9).length).toBe(253);
	});

	test("a network that refuses every datagram stops the sweep and marks nobody offline", async () => {
		const real = createMockLan();
		const host: LanDriver = {
			...real,
			sendUdp: async () => {
				throw new Error("ENETUNREACH");
			},
		};
		const { service, errors } = setup({ sweepMinutes: 5, host });
		service.start();
		await settle(15_000);
		expect(
			errors.some(
				([what]) => what === "lan first round" || what === "lan sweep",
			),
		).toBe(true);
		expect(service.devices().every((d) => d.online)).toBe(true);
	});
});

describe("Traffic", () => {
	test("MACs that Traffic saw count as seen; addresses outside the LAN and neod's own MAC do not", async () => {
		const traffic = [
			{ ip: "192.168.1.99", mac: "3c:aa:bb:00:00:14", at: T0 },
			{ ip: "fd00::9", mac: "3c:aa:bb:00:00:15", at: T0 },
			{ ip: "172.17.0.7", mac: "02:42:ac:11:00:07", at: T0 },
			{ ip: "192.168.1.98", mac: MOCK_LAN.mac, at: T0 },
			{ ip: "192.168.1.255", mac: "3c:aa:bb:00:00:16", at: T0 },
		];
		const recentMacs = vi.fn((_since: number) => traffic);
		const { service } = setup({ netflows: { recentMacs } });
		service.start();
		await settle(10);
		expect(recentMacs).toHaveBeenCalledWith(T0 - 5 * MIN);
		const macs = service.devices().map((d) => d.mac);
		expect(macs).toContain("3c:aa:bb:00:00:14");
		expect(macs).toContain("3c:aa:bb:00:00:15");
		expect(macs).not.toContain("02:42:ac:11:00:07");
		expect(macs).not.toContain(MOCK_LAN.mac);
		expect(macs).not.toContain("3c:aa:bb:00:00:16");
		expect(service.device("3c:aa:bb:00:00:14")).toMatchObject({
			ipv4: "192.168.1.99",
			online: true,
		});
		expect(service.device("3c:aa:bb:00:00:15")).toMatchObject({
			ipv4: null,
			ipv6: ["fd00::9"],
		});
	});
});

describe("alerts", () => {
	/** A host whose ARP table the test writes. */
	function tableHost(rows: () => [string, string][]) {
		const real = createMockLan();
		const host: LanDriver = {
			...real,
			readArp: async () =>
				[
					"IP address       HW type     Flags       HW address            Mask     Device",
					...rows().map(([ip, mac]) => `${ip}  0x1  0x2  ${mac}  *  br0`),
				].join("\n"),
		};
		return host;
	}

	test("a device that appears after the learning period raises one attention item", async () => {
		const table: [string, string][] = [["192.168.1.1", GATEWAY]];
		const { service } = setup({
			host: tableHost(() => table),
			learningUntil: T0 + 2 * MIN,
		});
		service.start();
		await settle(10);
		expect(service.attention()).toEqual([]);
		await settle(3 * MIN);
		table.push(["192.168.1.50", "3c:00:00:00:00:0b"]);
		await settle(MIN);
		await service.settle();
		const items = service.attention();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: "lan-new:3c:00:00:00:00:0b",
			level: "warn",
			title: "New device on the LAN",
			href: "/network/devices/3c%3A00%3A00%3A00%3A00%3A0b",
		});
		// no maker is known for that prefix: the detail is the name alone
		expect(items[0]?.detail).toBe("3c:00:00:00:00:0b");
		// dismissing = known
		service.update({ mac: "3c:00:00:00:00:0b", known: true });
		expect(service.attention()).toEqual([]);
	});

	test("six new devices become one summary", async () => {
		const table: [string, string][] = [["192.168.1.1", GATEWAY]];
		const { service } = setup({
			host: tableHost(() => table),
			learningUntil: T0 + MIN,
		});
		service.start();
		await settle(2 * MIN);
		for (let i = 0; i < 5; i++)
			table.push([`192.168.1.${50 + i}`, `3c:00:00:00:00:${50 + i}`]);
		await settle(MIN);
		expect(service.attention()).toHaveLength(5);
		table.push(["192.168.1.60", "3c:00:00:00:00:0c"]);
		await settle(MIN);
		expect(service.attention()).toEqual([
			expect.objectContaining({
				id: "lan-new",
				title: "6 new devices on the LAN",
				href: "/network/devices?filter=new",
			}),
		]);
	});

	test("mutePrivate hides a private address; manual devices and neod machines raise nothing", async () => {
		const table: [string, string][] = [];
		const { service } = setup({
			host: tableHost(() => table),
			learningUntil: T0 + MIN,
			mutePrivate: true,
			machines: [{ name: "win11", mac: "3c:00:00:00:00:0d" }],
		});
		service.start();
		await settle(2 * MIN);
		table.push(
			["192.168.1.70", PHONE],
			["192.168.1.71", "3c:00:00:00:00:0d"],
			["192.168.1.72", "3c:00:00:00:00:0e"],
		);
		service.add({ name: "Printer", mac: "3c:00:00:00:00:0f" });
		await settle(MIN);
		const ids = service.attention().map((i) => i.id);
		expect(ids).toEqual(["lan-new:3c:00:00:00:00:0e"]);
		// the one predicate: the list and the Overview count what the alert counts
		expect(
			service
				.devices()
				.filter((d) => d.isNew)
				.map((d) => d.mac),
		).toEqual(["3c:00:00:00:00:0e"]);
		service.setSettings({ sweepMinutes: 0, mutePrivate: false });
		expect(service.device(PHONE)?.isNew).toBe(true);
		expect(service.attention().map((i) => i.id)).toContain(`lan-new:${PHONE}`);
	});
});

describe("Wake-on-LAN", () => {
	/** The PC was seen once (so it has an address) and is offline now. */
	async function offlinePc() {
		const ctx = setup();
		ctx.lan.setAwake(MOCK_LAN.pcMac, true);
		ctx.service.start();
		await settle(10);
		expect(ctx.service.device(MOCK_LAN.pcMac)).toMatchObject({
			online: true,
			ipv4: MOCK_LAN.pcIp,
		});
		ctx.lan.setAwake(MOCK_LAN.pcMac, false);
		await settle(11 * MIN);
		expect(ctx.service.device(MOCK_LAN.pcMac)?.online).toBe(false);
		return ctx;
	}

	test("a sleeping device is woken: the packet goes to the broadcast address, the state is waiting, then awake", async () => {
		const { lan, service } = await offlinePc();
		const before = lan.sent().length;
		const result = await service.wake(MOCK_LAN.pcMac);
		expect(result).toEqual({ status: "sent" });
		const magic = lan
			.sent()
			.slice(before)
			.filter((s) => s.broadcast);
		expect(magic).toHaveLength(1);
		expect(magic[0]).toMatchObject({
			to: "192.168.1.255",
			port: 9,
			from: MOCK_LAN.address,
			broadcast: true,
		});
		expect(magic[0]?.payload).toHaveLength(102);
		expect(magicTarget(magic[0]?.payload ?? new Uint8Array())).toBe(
			MOCK_LAN.pcMac,
		);
		expect(service.wakeState(MOCK_LAN.pcMac)).toMatchObject({
			state: "waiting",
			answeredAfterMs: null,
		});
		// the mock brings it up after 3 s; the check at 4 s sees the table entry
		await settle(2000);
		expect(service.wakeState(MOCK_LAN.pcMac).state).toBe("waiting");
		await settle(2100);
		expect(service.wakeState(MOCK_LAN.pcMac)).toMatchObject({
			state: "awake",
			answeredAfterMs: 4000,
		});
		expect(service.device(MOCK_LAN.pcMac)?.online).toBe(true);
		// it poked the address while waiting
		expect(
			lan
				.sent()
				.slice(before)
				.some(
					(s) =>
						s.to === MOCK_LAN.pcIp && !s.broadcast && s.payload.length === 0,
				),
		).toBe(true);
	});

	test("the wait pings the address to prompt the kernel; the table with the device's MAC ends it", async () => {
		const { lan, service, ping } = await offlinePc();
		await service.wake(MOCK_LAN.pcMac);
		// the device answers at once (the ping made the kernel learn it)
		lan.setAwake(MOCK_LAN.pcMac, true);
		await settle(2100);
		expect(ping).toHaveBeenCalledWith(MOCK_LAN.pcIp, 1500);
		expect(service.wakeState(MOCK_LAN.pcMac)).toMatchObject({
			state: "awake",
			answeredAfterMs: 2000,
		});
	});

	test("a ping answer from another device that took the address does not wake the sleeper, and no sighting is made up", async () => {
		const { lan, service, ping } = await offlinePc();
		// the lease moved: somebody else answers the ping at the sleeper's old address
		ping.mockResolvedValue({ ok: true });
		await service.wake(MOCK_LAN.pcMac);
		await settle(2100);
		expect(ping).toHaveBeenCalledWith(MOCK_LAN.pcIp, 1500);
		expect(service.wakeState(MOCK_LAN.pcMac).state).toBe("waiting");
		expect(service.device(MOCK_LAN.pcMac)?.online).toBe(false);
		expect(lan.sent().some((s) => s.broadcast)).toBe(true);
	});

	test("no answer within 2 minutes is noAnswer; the state is forgotten after 10 minutes", async () => {
		const { lan, service } = await offlinePc();
		// a magic packet that the device ignores: put it back to sleep after the mock wakes it
		const wake = service.wake(MOCK_LAN.pcMac);
		await wake;
		const original = lan.readArp;
		lan.readArp = async () =>
			(await original()).replace(MOCK_LAN.pcMac, "00:00:00:00:00:00");
		await settle(2 * MIN + 4000);
		expect(service.wakeState(MOCK_LAN.pcMac)).toMatchObject({
			state: "noAnswer",
			answeredAfterMs: null,
		});
		await settle(11 * MIN);
		expect(service.wakeState(MOCK_LAN.pcMac).state).toBe("idle");
	});

	test("a device that is online is not sent anything", async () => {
		const { lan, service } = setup();
		service.start();
		await settle(10);
		const before = lan.sent().length;
		expect(await service.wake(NAS)).toEqual({ status: "alreadyOnline" });
		expect(lan.sent()).toHaveLength(before);
		expect(service.wakeState(NAS).state).toBe("idle");
	});

	test("a second wake within 5 seconds is refused, after 5 it goes", async () => {
		const { service } = await offlinePc();
		await service.wake(MOCK_LAN.pcMac);
		await expect(service.wake(MOCK_LAN.pcMac)).rejects.toThrow(
			/Wait a few seconds/,
		);
		await settle(WAKE_MIN_GAP_MS);
		// it came up meanwhile (the mock flips after 3 s): the second is a no-op
		expect(await service.wake(MOCK_LAN.pcMac)).toEqual({
			status: "alreadyOnline",
		});
	});

	test("two wakes started together: one packet goes, the other is refused", async () => {
		const { lan, service } = await offlinePc();
		const before = lan.sent().filter((s) => s.broadcast).length;
		const results = await Promise.allSettled([
			service.wake(MOCK_LAN.pcMac),
			service.wake(MOCK_LAN.pcMac),
			service.wake(MOCK_LAN.pcMac),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const refused = results.filter((r) => r.status === "rejected");
		expect(refused).toHaveLength(2);
		for (const r of refused)
			expect((r as PromiseRejectedResult).reason).toMatchObject({
				code: "CONFLICT",
			});
		expect(lan.sent().filter((s) => s.broadcast)).toHaveLength(before + 1);
	});

	test("a wake that ends without a packet gives the slot back (a failed send does not block the retry)", async () => {
		const real = createMockLan();
		let fail = true;
		const host: LanDriver = {
			...real,
			sendUdp: async (o) => {
				if (fail) throw new Error("EACCES");
				return real.sendUdp(o);
			},
		};
		const { db, service } = setup({ host });
		upsertSeen(db, [{ mac: "00:aa:bb:00:00:04", at: T0 }], true);
		await expect(service.wake("00:aa:bb:00:00:04")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		fail = false;
		expect(await service.wake("00:aa:bb:00:00:04")).toEqual({ status: "sent" });
		await expect(service.wake("00:aa:bb:00:00:04")).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("a device whose stored address is outside the LAN is woken by the broadcast only: no probe, no ping to that address", async () => {
		const { db, lan, service, ping } = setup();
		upsertSeen(
			db,
			[{ mac: "00:aa:bb:00:00:04", ipv4: "203.0.113.9", at: T0 }],
			true,
		);
		service.start();
		await settle(10);
		const before = lan.sent().length;
		expect(await service.wake("00:aa:bb:00:00:04")).toEqual({ status: "sent" });
		await settle(10_000);
		const sent = lan.sent().slice(before);
		expect(sent.filter((s) => s.broadcast)).toHaveLength(1);
		expect(sent.some((s) => s.to === "203.0.113.9")).toBe(false);
		expect(ping).not.toHaveBeenCalled();
	});

	test("a neod machine is refused", async () => {
		const { lan, service } = setup({ machines: [{ name: "win11", mac: NAS }] });
		service.start();
		await settle(10);
		const before = lan.sent().length;
		await expect(service.wake(NAS)).rejects.toThrow(
			"This is a neod machine. Start it in Machines.",
		);
		expect(lan.sent()).toHaveLength(before);
		expect(service.device(NAS)).toMatchObject({
			vm: { name: "win11" },
			displayName: "win11",
		});
	});

	test("an unknown MAC is refused, with a LanError the router can map", async () => {
		const { service } = setup();
		service.start();
		const error = await service
			.wake("3c:00:00:00:00:10")
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(LanError);
		expect((error as LanError).code).toBe("NOT_FOUND");
	});

	test("a manual device without an address is sent the packet and the state is sent, no waiting", async () => {
		const { lan, service } = setup();
		service.start();
		await settle(10);
		service.add({ name: "Old PC", mac: "00:aa:bb:00:00:04" });
		const result = await service.wake("00:aa:bb:00:00:04");
		expect(result).toEqual({ status: "sent" });
		expect(service.wakeState("00:aa:bb:00:00:04")).toMatchObject({
			state: "sent",
			answeredAfterMs: null,
		});
		expect(lan.sent().filter((s) => s.broadcast)).toHaveLength(1);
		await settle(3 * MIN);
		expect(service.wakeState("00:aa:bb:00:00:04").state).toBe("sent");
	});

	test("without an IPv4 LAN there is no broadcast address", async () => {
		const real = createMockLan();
		const host: LanDriver = { ...real, interfaces: () => [] };
		const { db, service } = setup({ host });
		upsertSeen(db, [{ mac: "00:aa:bb:00:00:04", at: T0 }], true);
		await expect(service.wake("00:aa:bb:00:00:04")).rejects.toThrow(
			"The LAN has no IPv4 broadcast address.",
		);
	});

	test("a send that fails says so", async () => {
		const real = createMockLan();
		const host: LanDriver = {
			...real,
			sendUdp: async () => {
				throw new Error("EACCES");
			},
		};
		const { db, service } = setup({ host });
		upsertSeen(db, [{ mac: "00:aa:bb:00:00:04", at: T0 }], true);
		const error = await service
			.wake("00:aa:bb:00:00:04")
			.catch((e: unknown) => e);
		expect((error as LanError).code).toBe("UNAVAILABLE");
	});
});

describe("the owner's edits", () => {
	test("add, update and remove, with the refusals", async () => {
		const { service } = setup();
		service.start();
		await settle(10);
		const added = service.add({
			name: "Old PC",
			mac: "00:aa:bb:00:00:04",
			kind: "computer",
			note: "n",
		});
		expect(added).toMatchObject({
			manual: true,
			known: true,
			displayName: "Old PC",
			online: false,
			kind: "computer",
		});
		expect(() => service.add({ name: "x", mac: "00:aa:bb:00:00:04" })).toThrow(
			/already in the list/,
		);
		expect(
			service.update({ mac: NAS, name: "Storage", pinned: true }),
		).toMatchObject({ displayName: "Storage", pinned: true });
		expect(() =>
			service.update({ mac: "3c:00:00:00:00:10", name: "x" }),
		).toThrow(LanError);
		// an online auto device is refused, a manual one can go
		expect(() => service.remove(NAS)).toThrow(/online/);
		service.remove("00:aa:bb:00:00:04");
		expect(service.device("00:aa:bb:00:00:04")).toBeNull();
		expect(() => service.remove("00:aa:bb:00:00:04")).toThrow(
			/not in the list/,
		);
	});

	test("an offline auto device can be removed", async () => {
		const { lan, service } = setup();
		service.start();
		await settle(10);
		lan.setAwake(TV, false);
		await settle(11 * MIN);
		service.remove(TV);
		expect(service.device(TV)).toBeNull();
	});
});

describe("reads and writes", () => {
	test("reads never write", async () => {
		const { db, service } = setup();
		service.start();
		await settle(10);
		const before = db.$client
			.prepare("select total_changes() as n")
			.pluck()
			.get();
		service.devices();
		service.device(NAS);
		service.presenceOf(NAS);
		service.attention();
		service.lanInfo();
		service.gateway();
		service.wakeState(NAS);
		service.settings();
		expect(
			db.$client.prepare("select total_changes() as n").pluck().get(),
		).toBe(before);
	});

	test("a busy database keeps the round in memory and writes it with the next one", async () => {
		const { db, service, errors } = setup();
		service.start();
		// start() has pruned already; the first round is the next thing that writes
		const spy = vi.spyOn(db, "transaction").mockImplementationOnce(() => {
			throw new Error("SQLITE_BUSY: database is locked");
		});
		await settle(10);
		expect(spy).toHaveBeenCalled();
		expect(errors.map(([what]) => what)).toContain("lan write");
		expect(service.devices()).toEqual([]);
		await settle(MIN);
		expect(service.devices()).toHaveLength(5);
		expect(service.devices().every((d) => d.online)).toBe(true);
	});

	test("an interval open in the store for a device that is not online is closed at the heartbeat of the start", async () => {
		const { db, service } = setup();
		upsertSeen(db, [{ mac: NAS, at: T0 - 1000 }], true);
		applyChanges(db, [{ mac: NAS, online: true, at: T0 - 1000 }]);
		expect(getDevice(db, NAS)).not.toBeNull();
		service.start();
		await settle(10);
		expect(service.presenceOf(NAS).intervals.length).toBeGreaterThanOrEqual(1);
	});

	test("stop clears the timers and a sweep that is running", async () => {
		const { lan, service } = setup({ sweepMinutes: 5 });
		service.start();
		await settle(500);
		service.stop();
		const sent = lan.sent().length;
		await settle(10 * MIN);
		expect(lan.sent()).toHaveLength(sent);
		expect(vi.getTimerCount()).toBe(0);
		// idempotent
		service.stop();
	});

	test("start is idempotent", async () => {
		const { service } = setup();
		service.start();
		service.start();
		await settle(10);
		expect(vi.getTimerCount()).toBe(1);
	});
});

/** A host whose ARP table the test writes (all on br0, complete). */
function tableOf(rows: () => [string, string][]): LanDriver {
	const real = createMockLan();
	return {
		...real,
		readArp: async () =>
			[
				"IP address       HW type     Flags       HW address            Mask     Device",
				...rows().map(([ip, mac]) => `${ip}  0x1  0x2  ${mac}  *  br0`),
			].join("\n"),
	};
}

describe("addresses outside the LAN", () => {
	test("an ARP row for an Internet address is not stored and gets no name query or probe", async () => {
		const table: [string, string][] = [
			["192.168.1.20", MAC],
			["203.0.113.7", "3c:00:00:00:00:11"],
			["8.8.8.8", "3c:00:00:00:00:12"],
		];
		const real = createMockLan();
		const queries: string[] = [];
		const watched: LanDriver = {
			...tableOf(() => table),
			query: async (o) => {
				queries.push(o.to);
				return real.query(o);
			},
		};
		const { service, db } = setup({ host: watched });
		service.start();
		await settle(10);
		await service.settle();
		const macs = service.devices().map((d) => d.mac);
		expect(macs).toEqual([MAC]);
		expect(getDevice(db, "3c:00:00:00:00:11")).toBeNull();
		expect(getDevice(db, "3c:00:00:00:00:12")).toBeNull();
		expect(queries.length).toBeGreaterThan(0);
		expect(queries.every((to) => to.startsWith("192.168.1."))).toBe(true);
	});
});

describe("limits of the presence map", () => {
	function manyMacs(from: number, n: number): string[] {
		return Array.from({ length: n }, (_, i) => {
			const v = from + i;
			return `02:00:00:00:${(v >> 8).toString(16).padStart(2, "0")}:${(v & 255).toString(16).padStart(2, "0")}`;
		});
	}
	const presenceSize = (s: LanService) =>
		(s as unknown as { presence: Map<string, unknown> }).presence.size;

	test("at the device cap with every device protected, a flood of new MACs leaves the map and the presence rows as they are", async () => {
		const { db, service } = setup();
		for (const mac of manyMacs(0, MAX_LAN_DEVICES))
			addManual(db, { mac, name: "x" }, T0);
		const table: [string, string][] = [];
		const lan = tableOf(() => table);
		const { service: s2 } = setup({ db, host: lan });
		s2.start();
		await settle(10);
		const before = presenceSize(s2);
		expect(before).toBe(MAX_LAN_DEVICES);
		table.push(
			...manyMacs(5000, 100).map((mac, i): [string, string] => [
				`192.168.1.${100 + (i % 100)}`,
				mac,
			]),
		);
		await settle(MIN);
		expect(presenceSize(s2)).toBe(before);
		expect(
			db.$client.prepare("select count(*) from lan_presence").pluck().get(),
		).toBe(0);
		expect(
			db.$client.prepare("select count(*) from lan_device").pluck().get(),
		).toBe(MAX_LAN_DEVICES);
		service.stop();
	});

	test("devices that were evicted are forgotten, and the map never passes the cap while the database is busy", async () => {
		const table: [string, string][] = [];
		const { db, service } = setup({ host: tableOf(() => table) });
		service.start();
		await settle(10);
		// the database refuses every write: the sightings pile up in memory, the map must not
		vi.spyOn(db, "transaction").mockImplementation(() => {
			throw new Error("SQLITE_BUSY: database is locked");
		});
		for (let round = 0; round < 3; round++) {
			table.length = 0;
			table.push(
				...manyMacs(round * 1000, 1000).map((mac, i): [string, string] => [
					`192.168.1.${1 + (i % 250)}`,
					mac,
				]),
			);
			await settle(MIN);
		}
		expect(presenceSize(service)).toBeLessThanOrEqual(MAX_LAN_DEVICES);
		expect(presenceSize(service)).toBeGreaterThan(0);
	});
});
