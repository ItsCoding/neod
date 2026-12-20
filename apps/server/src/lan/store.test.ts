import { MAX_LAN_DEVICES } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { lanDevice, lanPresence } from "../db/schema.js";
import { readGraph } from "./settings.js";
import {
	addManual,
	applyChanges,
	closeOpen,
	countDevices,
	getDevice,
	listDevices,
	MAX_GRAPH_POSITIONS,
	MAX_PRESENCE_ROWS,
	namesDue,
	openMacs,
	presenceOf,
	prune,
	removeDevice,
	resetPositions,
	setAutoName,
	setPosition,
	updateDevice,
	upsertSeen,
} from "./store.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.$client.close();
});
function fresh() {
	const db = openDb(":memory:");
	dbs.push(db);
	runMigrations(db);
	return db;
}
const mac = (n: number) =>
	`00:00:00:00:${(n >> 8).toString(16).padStart(2, "0")}:${(n & 255).toString(16).padStart(2, "0")}`.replace(
		/^00:/,
		"3c:",
	);
const PC = "00:11:22:00:00:01";
const APPLE = "3c:22:fb:00:00:13";
const PHONE = "da:a1:19:00:00:70";

describe("upsertSeen", () => {
	test("creates a device with its maker, private flag and addresses; a second sighting only moves what changed", () => {
		const db = fresh();
		expect(
			upsertSeen(
				db,
				[
					{ mac: APPLE, ipv4: "192.168.1.20", at: 100 },
					{ mac: PHONE, at: 100 },
				],
				true,
			).created,
		).toEqual([APPLE, PHONE]);
		const apple = getDevice(db, APPLE);
		expect(apple).toMatchObject({
			ipv4: "192.168.1.20",
			firstSeen: 100,
			lastSeen: 100,
			known: true,
			privateMac: false,
			manual: false,
		});
		expect(apple?.maker).toMatch(/^Apple/);
		expect(getDevice(db, PHONE)).toMatchObject({
			privateMac: true,
			maker: null,
		});

		const again = upsertSeen(
			db,
			[
				{ mac: APPLE, ipv4: "192.168.1.21", ipv6: ["fd00::1"], at: 200 },
				{ mac: PHONE, at: 50 },
			],
			false,
		);
		expect(again.created).toEqual([]);
		expect(getDevice(db, APPLE)).toMatchObject({
			ipv4: "192.168.1.21",
			ipv6: ["fd00::1"],
			firstSeen: 100,
			lastSeen: 200,
			known: true,
		});
		// an older sighting does not move lastSeen back, and no address keeps the last one
		expect(getDevice(db, PHONE)?.lastSeen).toBe(100);
	});

	test("a device first seen after learning is not known; bad MACs and addresses are ignored", () => {
		const db = fresh();
		upsertSeen(
			db,
			[
				{ mac: PC, ipv4: "not-an-ip", ipv6: ["nope", "fd00::9"], at: 5 },
				{ mac: "ff:ff:ff:ff:ff:ff", at: 5 },
				{ mac: "garbage", at: 5 },
			],
			false,
		);
		expect(listDevices(db)).toHaveLength(1);
		expect(getDevice(db, PC)).toMatchObject({
			known: false,
			ipv4: null,
			ipv6: ["fd00::9"],
		});
	});

	test("keeps the 4 newest IPv6 addresses", () => {
		const db = fresh();
		upsertSeen(
			db,
			[{ mac: PC, ipv6: ["fd00::1", "fd00::2", "fd00::3"], at: 1 }],
			false,
		);
		upsertSeen(db, [{ mac: PC, ipv6: ["fd00::4", "fd00::5"], at: 2 }], false);
		expect(getDevice(db, PC)?.ipv6).toEqual([
			"fd00::4",
			"fd00::5",
			"fd00::1",
			"fd00::2",
		]);
	});

	test("at the cap the oldest unprotected device makes room; with every device protected a new one is not stored", () => {
		const db = fresh();
		const rows = Array.from({ length: MAX_LAN_DEVICES }, (_, i) => ({
			mac: mac(i + 1),
			at: 1000 + i,
		}));
		upsertSeen(db, rows, false);
		expect(countDevices(db)).toBe(MAX_LAN_DEVICES);
		upsertSeen(db, [{ mac: PC, at: 9_999_999 }], false);
		expect(countDevices(db)).toBe(MAX_LAN_DEVICES);
		expect(getDevice(db, PC)).not.toBeNull();
		expect(getDevice(db, mac(1))).toBeNull();
		// protect everything, then try again
		db.update(lanDevice).set({ pinned: true }).run();
		upsertSeen(db, [{ mac: APPLE, at: 1 }], false);
		expect(getDevice(db, APPLE)).toBeNull();
		expect(countDevices(db)).toBe(MAX_LAN_DEVICES);
	});
});

describe("presence intervals", () => {
	test("online opens an interval, offline closes it; a repeat changes nothing", () => {
		const db = fresh();
		upsertSeen(db, [{ mac: PC, at: 1 }], true);
		applyChanges(db, [{ mac: PC, online: true, at: 10 }]);
		applyChanges(db, [{ mac: PC, online: true, at: 11 }]);
		expect(openMacs(db)).toEqual([PC]);
		expect(db.select().from(lanPresence).all()).toHaveLength(1);
		applyChanges(db, [{ mac: PC, online: false, at: 20 }]);
		applyChanges(db, [{ mac: PC, online: false, at: 25 }]);
		expect(db.select().from(lanPresence).all()).toEqual([
			{ id: 1, mac: PC, from: 10, to: 20 },
		]);
		applyChanges(db, [{ mac: PC, online: true, at: 30 }]);
		expect(openMacs(db)).toEqual([PC]);
	});

	test("a MAC that is not a stored device gets no interval", () => {
		const db = fresh();
		applyChanges(db, [{ mac: PC, online: true, at: 10 }]);
		expect(db.select().from(lanPresence).all()).toEqual([]);
		upsertSeen(db, [{ mac: PC, at: 1 }], true);
		applyChanges(db, [{ mac: PC, online: true, at: 10 }]);
		expect(openMacs(db)).toEqual([PC]);
	});

	test("closeOpen closes at the heartbeat, never before the start", () => {
		const db = fresh();
		addManual(db, { mac: PC, name: "PC" }, 1);
		addManual(db, { mac: APPLE, name: "Apple" }, 1);
		applyChanges(db, [
			{ mac: PC, online: true, at: 100 },
			{ mac: APPLE, online: true, at: 500 },
		]);
		closeOpen(db, 300);
		const rows = db.select().from(lanPresence).all();
		expect(rows.find((r) => r.mac === PC)?.to).toBe(300);
		expect(rows.find((r) => r.mac === APPLE)?.to).toBe(500);
		expect(openMacs(db)).toEqual([]);
	});

	test("uptime is the online share of the time observed since first seen, inside the window", () => {
		const db = fresh();
		const now = 100 * HOUR;
		upsertSeen(db, [{ mac: PC, at: 50 * HOUR }], true);
		applyChanges(db, [
			{ mac: PC, online: true, at: 50 * HOUR },
			{ mac: PC, online: false, at: 60 * HOUR },
			{ mac: PC, online: true, at: 90 * HOUR },
		]);
		applyChanges(db, [{ mac: PC, online: false, at: 95 * HOUR }]);
		applyChanges(db, [{ mac: PC, online: true, at: 98 * HOUR }]);
		const all = presenceOf(db, PC, 0, now);
		expect(all.intervals).toEqual([
			{ from: 50 * HOUR, to: 60 * HOUR },
			{ from: 90 * HOUR, to: 95 * HOUR },
			{ from: 98 * HOUR, to: null },
		]);
		// online 10 + 5 + 2 of 50 observed hours
		expect(all.uptime).toBeCloseTo(17 / 50, 5);
		// a window of the last 24 h: 5 + 2 online of 24
		const day = presenceOf(db, PC, now - 24 * HOUR, now);
		expect(day.intervals[0]).toEqual({ from: 90 * HOUR, to: 95 * HOUR });
		expect(day.uptime).toBeCloseTo(7 / 24, 5);
	});

	test("no uptime for an unknown device or before anything was observed", () => {
		const db = fresh();
		expect(presenceOf(db, PC, 0, 100)).toEqual({ intervals: [], uptime: null });
		upsertSeen(db, [{ mac: PC, at: 100 }], true);
		expect(presenceOf(db, PC, 0, 100).uptime).toBeNull();
	});
});

describe("owner edits", () => {
	test("addManual creates a known manual device once", () => {
		const db = fresh();
		const added = addManual(
			db,
			{ mac: PC, name: "Gaming PC", kind: "computer", note: "n" },
			7,
		);
		expect(added).toMatchObject({
			manual: true,
			known: true,
			name: "Gaming PC",
			firstSeen: 7,
			lastSeen: null,
			kind: "computer",
			note: "n",
		});
		expect(addManual(db, { mac: PC, name: "again" }, 8)).toBeNull();
	});

	test("updateDevice applies what is given; an empty name and null clear", () => {
		const db = fresh();
		upsertSeen(db, [{ mac: PC, at: 1 }], false);
		expect(
			updateDevice(db, {
				mac: PC,
				name: " Den PC ",
				kind: "console",
				note: "x",
				pinned: true,
				known: true,
			}),
		).toMatchObject({
			name: "Den PC",
			kind: "console",
			note: "x",
			pinned: true,
			known: true,
		});
		expect(updateDevice(db, { mac: PC, pinned: false })).toMatchObject({
			name: "Den PC",
			pinned: false,
		});
		expect(
			updateDevice(db, { mac: PC, name: "", kind: null, note: null }),
		).toMatchObject({ name: null, kind: null, note: null });
		expect(updateDevice(db, { mac: APPLE, name: "x" })).toBeNull();
	});

	test("remove: refused for an online auto device, fine for an offline one or a manual one, presence goes too", () => {
		const db = fresh();
		upsertSeen(
			db,
			[
				{ mac: PC, at: 1 },
				{ mac: APPLE, at: 1 },
			],
			false,
		);
		addManual(db, { mac: PHONE, name: "Phone" }, 1);
		applyChanges(db, [{ mac: PC, online: true, at: 1 }]);
		expect(removeDevice(db, PC, true)).toBe("online");
		expect(removeDevice(db, PHONE, true)).toBe("removed");
		expect(removeDevice(db, APPLE, false)).toBe("removed");
		expect(removeDevice(db, APPLE, false)).toBe("missing");
		applyChanges(db, [{ mac: PC, online: false, at: 5 }]);
		expect(removeDevice(db, PC, false)).toBe("removed");
		expect(listDevices(db)).toEqual([]);
		expect(db.select().from(lanPresence).all()).toEqual([]);
	});

	test("auto names: kept when a later lookup finds nothing; due again after a day", () => {
		const db = fresh();
		upsertSeen(
			db,
			[
				{ mac: PC, ipv4: "192.168.1.31", at: 1 },
				{ mac: APPLE, at: 1 },
			],
			false,
		);
		expect(namesDue(db, 1000, 10)).toEqual([{ mac: PC, ipv4: "192.168.1.31" }]);
		setAutoName(db, PC, { name: "gaming-pc", source: "netbios" }, 1000);
		expect(getDevice(db, PC)).toMatchObject({
			autoName: "gaming-pc",
			autoSource: "netbios",
			namesCheckedAt: 1000,
		});
		expect(namesDue(db, 1000 + DAY - 1, 10)).toEqual([]);
		expect(namesDue(db, 1001 + DAY, 10)).toHaveLength(1);
		setAutoName(db, PC, null, 2000 + DAY);
		expect(getDevice(db, PC)).toMatchObject({
			autoName: "gaming-pc",
			namesCheckedAt: 2000 + DAY,
		});
	});
});

describe("names due", () => {
	test("devices that cannot be looked up now do not take the slots of those that can", () => {
		const db = fresh();
		upsertSeen(
			db,
			[
				{ mac: mac(1), ipv4: "192.168.1.1", at: 1 },
				{ mac: mac(2), ipv4: "192.168.1.2", at: 1 },
				{ mac: mac(3), ipv4: "192.168.1.3", at: 1 },
			],
			false,
		);
		// the two oldest checks are of devices that are offline now
		setAutoName(db, mac(1), null, 10);
		setAutoName(db, mac(2), null, 20);
		setAutoName(db, mac(3), null, 30);
		const now = 40 + DAY;
		expect(namesDue(db, now, 1).map((x) => x.mac)).toEqual([mac(1)]);
		expect(
			namesDue(db, now, 1, (x) => x.mac === mac(3)).map((x) => x.mac),
		).toEqual([mac(3)]);
	});
});

describe("prune", () => {
	test("presence older than 30 days goes, an open interval stays", () => {
		const db = fresh();
		const now = 200 * DAY;
		addManual(db, { mac: PC, name: "PC" }, 1);
		addManual(db, { mac: APPLE, name: "Apple" }, 1);
		applyChanges(db, [
			{ mac: PC, online: true, at: 10 * DAY },
			{ mac: PC, online: false, at: 11 * DAY },
			{ mac: PC, online: true, at: 100 * DAY },
			{ mac: PC, online: false, at: 101 * DAY },
			{ mac: PC, online: true, at: 150 * DAY },
		]);
		applyChanges(db, [{ mac: APPLE, online: true, at: 5 * DAY }]);
		applyChanges(db, [{ mac: PC, online: false, at: 199 * DAY }]);
		applyChanges(db, [{ mac: PC, online: true, at: 199.5 * DAY }]);
		const result = prune(db, now);
		expect(result.presence).toBe(2);
		const rows = db.select().from(lanPresence).all();
		expect(rows.map((r) => [r.mac, r.from])).toEqual([
			[PC, 150 * DAY],
			[APPLE, 5 * DAY],
			[PC, 199.5 * DAY],
		]);
	});

	test("auto devices unseen for 90 days go with their presence; pinned, named and manual ones stay", () => {
		const db = fresh();
		const now = 500 * DAY;
		upsertSeen(
			db,
			[
				{ mac: "3c:00:00:00:00:06", at: 100 * DAY },
				{ mac: "3c:00:00:00:00:07", at: 100 * DAY },
				{ mac: "3c:00:00:00:00:08", at: 100 * DAY },
				{ mac: "3c:00:00:00:00:09", at: 100 * DAY },
				{ mac: "3c:00:00:00:00:0a", at: 450 * DAY },
			],
			false,
		);
		updateDevice(db, { mac: "3c:00:00:00:00:07", pinned: true });
		updateDevice(db, { mac: "3c:00:00:00:00:08", name: "Printer" });
		addManual(db, { mac: PC, name: "PC" }, 1);
		applyChanges(db, [
			{ mac: "3c:00:00:00:00:06", online: true, at: 100 * DAY },
		]);
		expect(prune(db, now).devices).toBe(2);
		expect(
			listDevices(db)
				.map((d) => d.mac)
				.sort(),
		).toEqual([
			"00:11:22:00:00:01",
			"3c:00:00:00:00:07",
			"3c:00:00:00:00:08",
			"3c:00:00:00:00:0a",
		]);
		expect(db.select().from(lanPresence).all()).toEqual([]);
	});

	test("the device cap removes the oldest unprotected ones first", () => {
		const db = fresh();
		const rows = Array.from({ length: 5 }, (_, i) => ({
			mac: mac(i + 1),
			firstSeen: 10 + i,
			lastSeen: 10 + i,
		}));
		for (let i = 0; i < MAX_LAN_DEVICES + 3; i++)
			db.insert(lanDevice)
				.values({ mac: mac(i + 100), firstSeen: 1000 + i, lastSeen: 1000 + i })
				.run();
		expect(rows).toHaveLength(5);
		expect(prune(db, 2000).devices).toBe(3);
		expect(countDevices(db)).toBe(MAX_LAN_DEVICES);
		expect(getDevice(db, mac(100))).toBeNull();
		expect(getDevice(db, mac(103))).not.toBeNull();
	});

	test("the presence cap removes the oldest closed rows, never an open one", () => {
		const db = fresh();
		const sql = db.$client;
		const insert = sql.prepare(
			"insert into lan_presence (mac, `from`, `to`) values (?, ?, ?)",
		);
		sql.transaction(() => {
			for (let i = 0; i < MAX_PRESENCE_ROWS + 10; i++)
				insert.run(PC, 1000 + i, 1001 + i);
			insert.run(APPLE, 1, null);
		})();
		const now = 1_001 + MAX_PRESENCE_ROWS + 20;
		const result = prune(db, now);
		expect(result.presence).toBe(11);
		expect(db.select().from(lanPresence).all()).toHaveLength(MAX_PRESENCE_ROWS);
		expect(openMacs(db)).toEqual([APPLE]);
	});
});

describe("graph positions", () => {
	test("a device's position lives on the device, other nodes in the setting; reset clears both", () => {
		const db = fresh();
		upsertSeen(db, [{ mac: PC, at: 1 }], false);
		expect(setPosition(db, `device:${PC}`, 10, 20, 5)).toBe(true);
		expect(setPosition(db, "device:fc:ff:ff:00:00:1b", 1, 1, 5)).toBe(false);
		expect(setPosition(db, "neo", 1, 2, 5)).toBe(true);
		expect(getDevice(db, PC)).toMatchObject({ graphX: 10, graphY: 20 });
		expect(readGraph(db)).toEqual({ neo: { x: 1, y: 2 } });
		resetPositions(db);
		expect(getDevice(db, PC)).toMatchObject({ graphX: null, graphY: null });
		expect(readGraph(db)).toEqual({});
	});

	test("the number of non-device positions is capped", () => {
		const db = fresh();
		for (let i = 0; i < MAX_GRAPH_POSITIONS; i++)
			expect(setPosition(db, `peer:p${i}`, i, i, 1)).toBe(true);
		expect(setPosition(db, "peer:one-more", 1, 1, 1)).toBe(false);
		expect(setPosition(db, "peer:p0", 5, 5, 1)).toBe(true);
	});
});
