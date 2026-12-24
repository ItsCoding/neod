import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowQueryInput } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { OwnerDirectory } from "./attribute.js";
import { GEOIP_FILES, GeoIp } from "./geoip.js";
import { NameMap } from "./names.js";
import {
	type NetflowsInputs,
	type NetflowsProbe,
	NetflowsService,
} from "./service.js";
import { FlowStore } from "./store.js";
import { type ChildHandle, Supervisor } from "./supervisor.js";
import { buildMmdb } from "./test-mmdb.js";

const T0 = Math.floor(1_800_000_000_000 / 86_400_000) * 86_400_000;
const DAY = 86_400_000;
const GH = "140.82.121.4";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

function fakeTimers() {
	const pending: { cb: () => void; ms: number }[] = [];
	const timers: Timers = {
		setTimeout(cb, ms) {
			const entry = { cb, ms };
			pending.push(entry);
			return entry;
		},
		clearTimeout(h) {
			const i = pending.indexOf(h as (typeof pending)[number]);
			if (i >= 0) pending.splice(i, 1);
		},
	};
	return {
		timers,
		pending,
		/** Fires the timers that wait for `ms` (all when omitted), once each. */
		fire(ms?: number) {
			for (const e of [...pending]) {
				if (ms !== undefined && e.ms !== ms) continue;
				pending.splice(pending.indexOf(e), 1);
				e.cb();
			}
		},
	};
}

function setup(
	options: {
		probe?: Partial<NetflowsProbe>;
		geoipDir?: string;
		startGeoipUpdate?: () => Promise<{ id: string }>;
		autoGeoip?: boolean;
		learningMs?: number;
		reverse?: (ip: string) => Promise<string[]>;
		lanCidrs?: string[];
	} = {},
) {
	const state = { now: T0 + 3_600_000 };
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const errors: unknown[] = [];
	const spawned: ReturnType<typeof makeChild>[] = [];
	function makeChild() {
		let message: ((m: unknown) => void) | null = null;
		const c = {
			sent: [] as unknown[],
			killed: false,
			emit: (m: unknown) => message?.(m),
			handle: {
				send: (m) => c.sent.push(m),
				onMessage: (cb) => {
					message = cb;
				},
				onExit: () => {},
				kill: () => {
					c.killed = true;
				},
			} satisfies ChildHandle,
		};
		return c;
	}
	const supervisor = new Supervisor({
		spawn: () => {
			const c = makeChild();
			spawned.push(c);
			return c.handle;
		},
		now: () => state.now,
	});
	let service: NetflowsService | undefined;
	const store = new FlowStore(db, {
		learningUntil: () => service?.learningUntil() ?? null,
	});
	const inputs: NetflowsInputs = {
		containers: async () => [
			{
				id: "c1",
				name: "photos-web-1",
				stack: "photos",
				project: "photos",
				state: "running",
				startedAt: T0 - DAY,
				networks: [{ name: "photos_default", ip: "172.21.0.2" }],
			},
		],
		machines: async () => [],
		dockerSubnets: async () => ["172.21.0.0/16"],
		tailscalePeers: async () =>
			new Map([["100.64.0.7", "laptop.example-tailnet.ts.net"]]),
		routeHosts: () => new Map(),
		hostIps: () => new Set(["192.168.1.2"]),
		lanCidrs: () => options.lanCidrs ?? [],
		tunnelPort: () => 8444,
	};
	const probe: NetflowsProbe = {
		read: () => "1",
		exists: () => true,
		...options.probe,
	};
	const t = fakeTimers();
	service = new NetflowsService({
		db,
		clock: () => state.now,
		store,
		geoip: new GeoIp(options.geoipDir ?? join(tmpdir(), "neo-no-geoip-here")),
		names: new NameMap({
			now: () => state.now,
			reverse: options.reverse ?? (async () => []),
		}),
		dir: new OwnerDirectory(),
		supervisor,
		inputs,
		probe,
		startGeoipUpdate: options.startGeoipUpdate,
		autoGeoip: options.autoGeoip,
		learningMs: options.learningMs,
		timers: t.timers,
		onError: (e) => errors.push(e),
	});
	cleanup.push(() => service?.stop());
	return { db, state, service, store, spawned, errors, supervisor, ...t };
}

const flow = (patch: Record<string, unknown> = {}) => ({
	proto: "tcp",
	src: "172.21.0.2",
	dst: GH,
	dport: 443,
	rsrc: GH,
	rdst: "172.21.0.2",
	mark: 0,
	bytesOrig: 100,
	bytesReply: 900,
	flows: 1,
	firstTs: T0,
	lastTs: T0,
	...patch,
});
const agg = (rows: object[], window: number, lossy = false) => ({
	t: "agg",
	window,
	lossy,
	rows,
});
const q = (patch: Record<string, unknown> = {}) =>
	FlowQueryInput.parse({ range: "24h", ...patch });
const tick = async () => {
	// the async parts of enable (sync of the inputs) settle in a few microtasks
	for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("the switch", () => {
	test("enable starts the child and the learning period; disable stops it and closes the sockets", async () => {
		const s = setup();
		expect(s.service.status()).toMatchObject({
			enabled: false,
			learningUntil: null,
			sources: { ct: "off", ctdump: "off", pcap: "off" },
		});
		expect(s.spawned).toHaveLength(0);
		const on = await s.service.enable();
		expect(s.spawned).toHaveLength(1);
		expect(on.enabled).toBe(true);
		expect(on.learningUntil).toBe(s.state.now + DAY);
		expect(s.supervisor.isRunning).toBe(true);
		const off = s.service.disable();
		expect(off).toMatchObject({
			enabled: false,
			learningUntil: null,
			sources: { ct: "off" },
		});
		expect(s.spawned[0]?.killed).toBe(true);
		expect(s.spawned[0]?.sent).toContainEqual({ t: "stop" });
		expect(s.supervisor.isRunning).toBe(false);
		// only the upkeep is left: it keeps the retention while the feature is off (I2)
		expect(s.pending.map((p) => p.ms)).toEqual([3_600_000]);
		s.service.stop();
		expect(s.pending).toHaveLength(0);
	});

	test("every switch from off to on starts a learning period, and one that is already on does not move it (M1)", async () => {
		const s = setup();
		await s.service.enable();
		const first = s.service.status().learningUntil;
		s.service.disable();
		s.state.now += 3 * DAY;
		const again = await s.service.enable();
		expect(again.learningUntil).toBe(s.state.now + DAY);
		expect(again.learningUntil).not.toBe(first);
		s.state.now += 3_600_000;
		await s.service.enable();
		expect(s.service.status().learningUntil).toBe(again.learningUntil);
	});

	test("a shorter learning period (the e2e's) ends when it says", async () => {
		const s = setup({ learningMs: 8_000 });
		const on = await s.service.enable();
		expect(on.learningUntil).toBe(s.state.now + 8_000);
		s.state.now += 8_001;
		expect(s.service.learningUntil()).toBeNull();
	});

	test("turning it on again does not start a new learning period; start() resumes only what was on", async () => {
		const s = setup();
		await s.service.enable();
		const first = s.service.status().learningUntil;
		s.state.now += 2 * 3_600_000;
		await s.service.enable();
		expect(s.service.status().learningUntil).toBe(first);
		expect(s.spawned).toHaveLength(1);

		const later = setup();
		later.service.start();
		await tick();
		expect(later.spawned).toHaveLength(0);
		// the same database, a new service: it was on
		await later.service.enable();
		later.service.stop();
		expect(later.supervisor.isRunning).toBe(false);
		later.service.start();
		await tick();
		expect(later.supervisor.isRunning).toBe(true);
	});

	test("status says what is missing", () => {
		const s = setup({
			probe: {
				read: (p) =>
					p.endsWith("nf_conntrack_acct")
						? "0\n"
						: p.includes("bridge")
							? null
							: "1\n",
				exists: (p) => !p.includes("conntrack") && !p.endsWith("pcap.sock"),
			},
		});
		expect(s.service.status().prereq).toEqual({
			brNetfilter: false,
			acct: false,
			timestamp: true,
			packages: false,
			units: false,
		});
		const ok = setup();
		expect(ok.service.status().prereq).toEqual({
			brNetfilter: true,
			acct: true,
			timestamp: true,
			packages: true,
			units: true,
		});
		expect(ok.service.status().geoip).toEqual({
			country: "missing",
			asn: { state: "missing" },
		});
	});

	test("the counters and the lossy windows of the child reach the status", async () => {
		const s = setup();
		await s.service.enable();
		const child = s.spawned[0];
		child?.emit({ t: "lossy", from: T0, to: T0 + 5000 });
		child?.emit({
			t: "counters",
			parseErrors: 2,
			dropped: 3,
			unmatchedDns: 4,
			tlsTruncated: 0,
			ctLines: 10,
			packets: 20,
		});
		expect(s.service.status().lastLossy).toEqual([{ from: T0, to: T0 + 5000 }]);
		expect(s.service.status().counters).toEqual({
			parseErrors: 2,
			dropped: 3,
			unmatchedDns: 4,
		});
	});
});

describe("from the child to the tab", () => {
	test("a window becomes named, attributed rows that the query returns", async () => {
		const s = setup();
		await s.service.enable();
		const child = s.spawned[0];
		child?.emit({
			t: "name",
			ip: GH,
			name: "github.com",
			source: "dns",
			ttl: 300,
			queriedBy: "172.21.0.2",
		});
		child?.emit(agg([flow()], s.state.now));
		const r = s.service.query(q());
		expect(r.rows).toHaveLength(1);
		expect(r.rows[0]).toMatchObject({
			owner: "stack:photos",
			ownerLabel: "photos",
			ownerKind: "stack",
			direction: "out",
			peerIp: GH,
			peerName: "github.com",
			nameSource: "dns",
			port: 443,
			bytesIn: 900,
			bytesOut: 100,
			scope: "internet",
			isNew: false,
		});
		expect(s.errors).toEqual([]);
	});

	test("the databases place a destination and name its network", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-nf-geo-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, GEOIP_FILES.country),
			buildMmdb("DBIP-Country-Lite", [
				{ cidr: "140.82.0.0/16", data: { country: { iso_code: "US" } } },
			]),
		);
		writeFileSync(
			join(dir, GEOIP_FILES.asn),
			buildMmdb("DBIP-ASN-Lite", [
				{
					cidr: "140.82.0.0/16",
					data: {
						autonomous_system_number: 36459,
						autonomous_system_organization: "GitHub, Inc.",
					},
				},
			]),
		);
		const s = setup({ geoipDir: dir });
		await s.service.enable();
		s.spawned[0]?.emit(agg([flow()], s.state.now));
		const r = s.service.query(q());
		expect(r.rows[0]).toMatchObject({ country: "US", asOrg: "GitHub, Inc." });
		const [p] = r.globe.points;
		expect(p?.lat).not.toBeNull();
		expect(p?.country).toBe("US");
		expect(s.service.status().geoip.country).toBe("ready");
	});

	test("a message that does not fit the schema is dropped and never reaches the store", async () => {
		const s = setup();
		await s.service.enable();
		s.spawned[0]?.emit({ t: "agg", window: "now", lossy: false, rows: [] });
		s.spawned[0]?.emit({ t: "evil" });
		s.spawned[0]?.emit(agg([flow({ dport: 70_000 })], s.state.now));
		expect(s.service.query(q()).total).toBe(0);
		expect(s.supervisor.counters().invalid).toBe(3);
	});

	test("an address and a MAC from the child are kept for the attribution", async () => {
		const s = setup();
		await s.service.enable();
		s.spawned[0]?.emit({
			t: "mac",
			ip: "192.168.1.9",
			mac: "aa:bb:cc:dd:ee:ff",
		});
		// nothing owns that MAC: the row is still written, for the host's other traffic
		s.spawned[0]?.emit(
			agg(
				[flow({ src: "192.168.1.2", rdst: "192.168.1.2", mark: 0x14 })],
				s.state.now,
			),
		);
		expect(s.service.query(q()).rows[0]).toMatchObject({ owner: "unit:neo" });
	});

	test("recentMacs lists the MACs seen at or after the bound, for the LAN device list", async () => {
		const s = setup();
		await s.service.enable();
		const first = s.state.now;
		s.spawned[0]?.emit({
			t: "mac",
			ip: "192.168.1.9",
			mac: "aa:bb:cc:dd:ee:ff",
		});
		s.state.now += 10 * 60_000;
		s.spawned[0]?.emit({ t: "mac", ip: "fd00::9", mac: "aa:bb:cc:dd:ee:01" });
		expect(s.service.recentMacs(first)).toEqual([
			{ ip: "192.168.1.9", mac: "aa:bb:cc:dd:ee:ff", at: first },
			{ ip: "fd00::9", mac: "aa:bb:cc:dd:ee:01", at: s.state.now },
		]);
		expect(s.service.recentMacs(first + 1)).toEqual([
			{ ip: "fd00::9", mac: "aa:bb:cc:dd:ee:01", at: s.state.now },
		]);
		expect(s.service.recentMacs(s.state.now + 1)).toEqual([]);
	});

	test("a lossy window marks its rows", async () => {
		const s = setup();
		await s.service.enable();
		s.spawned[0]?.emit(agg([flow()], s.state.now, true));
		const r = s.service.query(q());
		expect(r.rows[0]?.lossy).toBe(true);
		expect(r.kpis.lossyWindows).toBe(1);
	});

	test("delete history empties the tab", async () => {
		const s = setup();
		await s.service.enable();
		s.spawned[0]?.emit(agg([flow()], s.state.now));
		expect(s.service.query(q()).total).toBe(1);
		s.service.deleteHistory();
		expect(s.service.query(q()).total).toBe(0);
	});
});

describe("new destinations and alerts", () => {
	const OTHER = "151.101.1.69";
	const later = (s: ReturnType<typeof setup>) => {
		s.state.now += DAY + 60_000;
	};

	test("what is first seen during the learning period is learned, not new; later ones are new", async () => {
		const s = setup();
		await s.service.enable();
		s.spawned[0]?.emit(agg([flow()], s.state.now));
		expect(s.service.newDestinations()).toEqual([]);
		later(s);
		s.spawned[0]?.emit(agg([flow()], s.state.now));
		expect(s.service.newDestinations()).toEqual([]);
		s.spawned[0]?.emit(agg([flow({ dst: OTHER, rsrc: OTHER })], s.state.now));
		const list = s.service.newDestinations();
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			owner: "stack:photos",
			ownerLabel: "photos",
			key: OTHER,
			basis: "ip",
			dismissed: false,
		});
		const rows = s.service.query(q()).rows;
		expect(rows.find((r) => r.peerIp === OTHER)?.isNew).toBe(true);
		expect(rows.find((r) => r.peerIp === GH)?.isNew).toBe(false);
	});

	test("a name the owner asked for is the key; one that only appeared with the address is not", async () => {
		const s = setup();
		await s.service.enable();
		later(s);
		const child = s.spawned[0];
		child?.emit({
			t: "name",
			ip: OTHER,
			name: "cdn.example.net",
			source: "dns",
			ttl: 300,
			queriedBy: "172.21.0.2",
		});
		child?.emit(agg([flow({ dst: OTHER, rsrc: OTHER })], s.state.now));
		child?.emit({
			t: "name",
			ip: "9.9.9.9",
			name: "forged.example",
			source: "dns",
			ttl: 300,
			queriedBy: "172.21.0.99",
		});
		child?.emit(agg([flow({ dst: "9.9.9.9", rsrc: "9.9.9.9" })], s.state.now));
		expect(
			s.service
				.newDestinations()
				.map((n) => [n.key, n.basis])
				.sort(),
		).toEqual([
			["9.9.9.9", "ip"],
			["cdn.example.net", "name"],
		]);
	});

	test("the attention item appears only with 'Tell me' on, and clears on dismiss", async () => {
		const s = setup();
		await s.service.enable();
		later(s);
		const child = s.spawned[0];
		child?.emit(agg([flow({ dst: OTHER, rsrc: OTHER })], s.state.now));
		expect(s.service.attention()).toEqual([]);
		s.service.setAlert("stack:photos", true);
		expect(s.service.alerts()).toEqual(["stack:photos"]);
		expect(s.service.attention()).toEqual([
			{
				id: "netflows-new:stack:photos",
				level: "warn",
				title: "photos contacted 1 new destination",
				detail: OTHER,
				href: "/network/traffic",
			},
		]);
		child?.emit(agg([flow({ dst: "9.9.9.9", rsrc: "9.9.9.9" })], s.state.now));
		expect(s.service.attention()[0]?.title).toBe(
			"photos contacted 2 new destinations",
		);
		s.service.dismissNew("stack:photos", OTHER);
		s.service.dismissNew("stack:photos", "9.9.9.9");
		expect(s.service.attention()).toEqual([]);
		expect(s.service.newDestinations().every((n) => n.dismissed)).toBe(true);
		s.service.setAlert("stack:photos", false);
		expect(s.service.alerts()).toEqual([]);
	});

	test("with the capture off there is no attention item", async () => {
		const s = setup();
		await s.service.enable();
		later(s);
		s.spawned[0]?.emit(agg([flow({ dst: OTHER, rsrc: OTHER })], s.state.now));
		s.service.setAlert("stack:photos", true);
		expect(s.service.attention()).toHaveLength(1);
		s.service.disable();
		expect(s.service.attention()).toEqual([]);
	});

	test("containers talking to each other, and the host's own loopback, are nobody's news", async () => {
		const s = setup();
		await s.service.enable();
		later(s);
		s.spawned[0]?.emit(
			agg([flow({ dst: "172.21.0.9", rsrc: "172.21.0.9" })], s.state.now),
		);
		expect(s.service.newDestinations()).toEqual([]);
	});
});

describe("live", () => {
	test("a message at once, one every two seconds while subscribed, none after unsubscribe", async () => {
		const s = setup();
		await s.service.enable();
		const got: { at: number; rows: number; ticker: number }[] = [];
		s.spawned[0]?.emit(agg([flow()], s.state.now));
		const stop = s.service.live((l) =>
			got.push({ at: l.at, rows: l.rows.length, ticker: l.ticker.length }),
		);
		expect(got).toEqual([{ at: s.state.now, rows: 1, ticker: 0 }]);
		s.state.now += 2000;
		s.fire(2000);
		expect(got).toHaveLength(2);
		s.fire(2000);
		expect(got).toHaveLength(3);
		stop();
		const n = got.length;
		s.state.now += 2000;
		s.fire(2000);
		expect(got).toHaveLength(n);
		expect(s.pending.filter((p) => p.ms === 2000)).toHaveLength(0);
	});

	test("ticker items arrive once, with the owner and the peer", async () => {
		const s = setup();
		await s.service.enable();
		const seen: string[][] = [];
		const stop = s.service.live((l) =>
			seen.push(
				l.ticker.map(
					(t) => `${t.event} ${t.ownerLabel} ${t.peerName}:${t.port}`,
				),
			),
		);
		s.spawned[0]?.emit({
			t: "tick",
			item: {
				ts: s.state.now,
				event: "NEW",
				proto: "tcp",
				src: "172.21.0.2",
				dst: GH,
				sport: 40000,
				dport: 443,
				rsrc: GH,
				rdst: "172.21.0.2",
				mark: 0,
				bytesOrig: 0,
				bytesReply: 0,
			},
		});
		s.state.now += 2000;
		s.fire(2000);
		s.state.now += 2000;
		s.fire(2000);
		stop();
		expect(seen).toEqual([[], [`NEW photos ${GH}:443`], []]);
	});

	test("two subscribers each get their messages, and the timer stops with the last", async () => {
		const s = setup();
		const a: number[] = [];
		const b: number[] = [];
		const stopA = s.service.live((l) => a.push(l.at));
		const stopB = s.service.live((l) => b.push(l.at));
		s.state.now += 2000;
		s.fire(2000);
		expect([a.length, b.length]).toEqual([2, 2]);
		stopA();
		s.fire(2000);
		expect([a.length, b.length]).toEqual([2, 3]);
		stopB();
		expect(s.pending).toHaveLength(0);
	});
});

describe("the LAN's global IPv6 addresses (M6)", () => {
	test("a peer inside a network of the host's interfaces is LAN, and gets no location; another is the internet", async () => {
		const s = setup({ lanCidrs: ["2001:db8:1:2::1/64"] });
		await s.service.enable();
		const laptop = "2001:db8:1:2:aaaa:bbbb:cccc:1";
		const far = "2606:4700::6810:84e5";
		s.spawned[0]?.emit(
			agg(
				[flow({ dst: laptop, rsrc: laptop }), flow({ dst: far, rsrc: far })],
				s.state.now,
			),
		);
		const rows = s.service.query(q()).rows;
		expect(rows.find((r) => r.peerIp === laptop)?.scope).toBe("lan");
		expect(rows.find((r) => r.peerIp === far)?.scope).toBe("internet");
	});
});

describe("reverse DNS (I4)", () => {
	test("only the peers that the host or its devices connected to are looked up; a visitor never is", async () => {
		const asked: string[] = [];
		const s = setup({
			reverse: async (ip) => {
				asked.push(ip);
				return [];
			},
		});
		await s.service.enable();
		const VISITOR = "203.0.113.9";
		s.spawned[0]?.emit(
			agg(
				[
					flow(),
					// a visitor of a forwarded port: the connection came from outside to the host
					flow({
						src: VISITOR,
						dst: "192.168.1.2",
						dport: 8444,
						rsrc: "192.168.1.2",
						rdst: VISITOR,
					}),
				],
				s.state.now,
			),
		);
		s.spawned[0]?.emit({
			t: "tick",
			item: {
				ts: s.state.now,
				event: "NEW",
				proto: "tcp",
				src: VISITOR,
				dst: "192.168.1.2",
				sport: 50000,
				dport: 8444,
				rsrc: "192.168.1.2",
				rdst: VISITOR,
				mark: 0,
				bytesOrig: 0,
				bytesReply: 0,
			},
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(asked).toContain(GH);
		expect(asked).not.toContain(VISITOR);
	});
});

describe("a flood of destinations (I3)", () => {
	test("a container that contacts thousands of addresses leaves a bounded number of new keys, and the tab still answers", async () => {
		const s = setup({ learningMs: 1 });
		await s.service.enable();
		s.state.now += 10;
		const rows = Array.from({ length: 2_000 }, (_, i) =>
			flow({
				dst: `45.${i >> 8}.${i & 255}.7`,
				rsrc: `45.${i >> 8}.${i & 255}.7`,
			}),
		);
		// the child sends at most 500 rows in a message
		for (let i = 0; i < rows.length; i += 500)
			s.spawned[0]?.emit(agg(rows.slice(i, i + 500), s.state.now));
		const seen = s.db.$client
			.prepare("select count(*) from flow_seen")
			.pluck()
			.get() as number;
		// 200 keys of the day and the marker
		expect(seen).toBe(201);
		expect(s.service.newDestinations().length).toBeLessThanOrEqual(201);
		expect(s.errors).toEqual([]);
	});
});

describe("upkeep", () => {
	test("hourly: the roll-up and the pruning run", async () => {
		const s = setup();
		await s.service.enable();
		const old = s.state.now - 8 * DAY;
		s.spawned[0]?.emit(agg([flow()], old));
		s.store.write([]);
		const count = () =>
			s.db.$client.prepare("select count(*) from flow_bucket").pluck().get();
		expect(count()).toBe(1);
		s.fire(3_600_000);
		await tick();
		expect(count()).toBe(0);
	});

	test("retention and the roll-up go on while the feature is off: inbound detail is gone after 7 days, and the day is in the daily rows (I2)", async () => {
		const s = setup();
		await s.service.enable();
		// a visitor of the last hours: an inbound row, and an outbound one
		s.spawned[0]?.emit(
			agg(
				[
					flow(),
					flow({
						src: "203.0.113.9",
						dst: "192.168.1.2",
						dport: 8444,
						rsrc: "192.168.1.2",
						rdst: "203.0.113.9",
					}),
				],
				s.state.now,
			),
		);
		const count = (table: string) =>
			s.db.$client.prepare(`select count(*) from ${table}`).pluck().get();
		expect(count("flow_bucket")).toBeGreaterThan(0);
		s.service.disable();
		expect(s.spawned[0]?.killed).toBe(true);
		const before = s.state.now;
		// 3 days later the hourly upkeep has run: the day that was still open at "Turn off" is rolled up
		s.state.now = before + 2 * DAY;
		s.fire(3_600_000);
		await tick();
		expect(count("flow_daily")).toBeGreaterThan(0);
		const dailyRows = count("flow_daily");
		// 8 days later: the buckets (with the visitors' addresses) are gone, the daily rows stay
		s.state.now = before + 8 * DAY;
		s.fire(3_600_000);
		await tick();
		expect(count("flow_bucket")).toBe(0);
		expect(count("flow_daily")).toBe(dailyRows);
		expect(s.errors).toEqual([]);
	});

	test("the upkeep runs at start() even when the feature is off, and stop() ends its timer (I2)", async () => {
		const s = setup();
		const old = s.state.now - 9 * DAY;
		s.store.write([
			{
				ts: old,
				owner: "stack:photos",
				ownerLabel: "photos",
				ownerKind: "stack",
				direction: "in",
				peerIp: "203.0.113.9",
				peerName: "203.0.113.9",
				nameSource: "ip",
				port: 8444,
				proto: "tcp",
				scope: "internet",
				bytesIn: 1,
				bytesOut: 1,
				connections: 1,
			},
		]);
		const count = () =>
			s.db.$client.prepare("select count(*) from flow_bucket").pluck().get();
		expect(count()).toBe(1);
		s.service.start();
		await tick();
		expect(s.service.isEnabled()).toBe(false);
		expect(s.spawned).toHaveLength(0);
		expect(count()).toBe(0);
		expect(s.pending.filter((p) => p.ms === 3_600_000)).toHaveLength(1);
		s.service.stop();
		expect(s.pending).toHaveLength(0);
	});

	test("the location databases are asked for when missing, once a day; the mock host never asks", async () => {
		let started = 0;
		const s = setup({
			startGeoipUpdate: async () => {
				started++;
				return { id: "abcdefghijkl" };
			},
		});
		await s.service.enable();
		await tick();
		expect(started).toBe(1);
		s.state.now += 3_600_000;
		s.fire(6 * 3_600_000);
		await tick();
		expect(started).toBe(1);
		s.state.now += DAY;
		s.fire(6 * 3_600_000);
		await tick();
		expect(started).toBe(2);

		let mock = 0;
		const m = setup({
			autoGeoip: false,
			startGeoipUpdate: async () => {
				mock++;
				return { id: "abcdefghijkl" };
			},
		});
		await m.service.enable();
		await tick();
		expect(mock).toBe(0);
		// "Update now" still works
		await expect(m.service.geoipUpdate()).resolves.toEqual({
			id: "abcdefghijkl",
		});
	});

	// nobody waits for the check the start makes: a rejection that leaves it ends neod
	test("a location update that cannot be asked for at the start is reported", async () => {
		const s = setup({
			startGeoipUpdate: async () => {
				throw new Error("the database is locked");
			},
		});
		await s.service.enable();
		await tick();
		expect(s.errors.map(String)).toContain("Error: the database is locked");
	});

	test("without a job service 'Update now' says it is not available", async () => {
		const s = setup();
		await expect(s.service.geoipUpdate()).rejects.toThrow("not available");
	});

	test("the inputs that fail do not stop the capture", async () => {
		const s = setup();
		const bad = new NetflowsService({
			db: s.db,
			clock: () => s.state.now,
			store: s.store,
			geoip: new GeoIp(join(tmpdir(), "neo-no-geoip-here")),
			names: new NameMap({ reverse: async () => [] }),
			dir: new OwnerDirectory(),
			supervisor: s.supervisor,
			inputs: {
				containers: async () => {
					throw new Error("docker is down");
				},
				machines: async () => {
					throw new Error("libvirt is down");
				},
				dockerSubnets: async () => {
					throw new Error("x");
				},
				tailscalePeers: async () => {
					throw new Error("x");
				},
				routeHosts: () => new Map(),
				hostIps: () => new Set(),
				tunnelPort: () => 8444,
			},
			probe: { read: () => "1", exists: () => true },
			autoGeoip: false,
			timers: s.timers,
			onError: (e) => s.errors.push(e),
		});
		await bad.enable();
		expect(s.supervisor.isRunning).toBe(true);
		bad.stop();
	});
});
