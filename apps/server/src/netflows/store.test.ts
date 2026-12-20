import { FlowQueryInput } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { DAY_MS } from "./seen.js";
import {
	BUCKET_MS,
	BUCKET_RETENTION_MS,
	type FlowSample,
	FlowStore,
	OTHER_PEER,
} from "./store.js";

// a day start, so that "now" is a round number and buckets fall where the tests say
const D0 = Math.floor(1_800_000_000_000 / DAY_MS) * DAY_MS;

function setup(options?: ConstructorParameters<typeof FlowStore>[2]) {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { learningUntil: null as number | null };
	const store = new FlowStore(
		db,
		{ learningUntil: () => state.learningUntil },
		options,
	);
	return { db, store, state };
}

const sample = (patch: Partial<FlowSample> = {}): FlowSample => ({
	ts: D0,
	owner: "stack:photos",
	ownerLabel: "Photos",
	ownerKind: "stack",
	direction: "out",
	peerIp: "140.82.121.4",
	peerName: "github.com",
	nameSource: "dns",
	port: 443,
	proto: "tcp",
	scope: "internet",
	bytesIn: 1000,
	bytesOut: 200,
	connections: 1,
	country: "US",
	asOrg: "GitHub, Inc.",
	lat: 37.7,
	lon: -122.4,
	...patch,
});

const q = (patch: Record<string, unknown> = {}) =>
	FlowQueryInput.parse({ range: "24h", pageSize: 200, ...patch });
const count = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client.prepare(`select count(*) from ${table}`).pluck().get();

describe("write with the destinations that were seen (I3)", () => {
	const obs = (key: string, ts = D0) => ({
		owner: "stack:photos",
		key,
		basis: "ip" as const,
		ts,
	});

	test("the buckets and the new keys are one transaction: a window that fails leaves neither", () => {
		const { db, store } = setup();
		const bad = sample({ port: Number.NaN });
		expect(() =>
			store.write([sample(), bad], [obs("1.1.1.1"), obs("2.2.2.2")]),
		).toThrow();
		expect(count(db, "flow_bucket")).toBe(0);
		expect(count(db, "flow_seen")).toBe(0);
		// what Seen remembered of the failed window is gone too: the same key is new when it is seen again
		store.write([sample()], [obs("1.1.1.1")]);
		expect(count(db, "flow_seen")).toBe(1);
		expect(store.seen.newKeys(D0 + 1).size).toBe(1);
	});

	test("a window of thousands of new destinations leaves a bounded number of new keys", () => {
		const { db, store } = setup();
		const samples: FlowSample[] = [];
		const observations = [];
		for (let i = 0; i < 3_000; i++) {
			const ip = `10.${i >> 8}.${i & 255}.9`;
			samples.push(sample({ peerIp: ip, peerName: ip, nameSource: "ip" }));
			observations.push(obs(ip));
		}
		store.write(samples, observations);
		// 200 keys and the marker of the day; the buckets keep 500 peers (and the rest in one row)
		expect(count(db, "flow_seen")).toBe(201);
		expect(count(db, "flow_bucket")).toBeLessThanOrEqual(501);
	});
});

describe("write", () => {
	test("windows of one minute are added into one bucket row, and a later name does not lose a good one", () => {
		const { db, store } = setup();
		store.write([sample({ ts: D0 + 1_000 })]);
		store.write([
			sample({
				ts: D0 + 6_000,
				bytesIn: 500,
				bytesOut: 50,
				connections: 2,
				peerName: "140.82.121.4",
				nameSource: "ip",
			}),
		]);
		expect(count(db, "flow_bucket")).toBe(1);
		expect(db.$client.prepare("select * from flow_bucket").get()).toMatchObject(
			{
				bucket: D0,
				bytes_in: 1500,
				bytes_out: 250,
				connections: 3,
				first_seen: D0 + 1_000,
				last_seen: D0 + 6_000,
				peer_name: "github.com",
				name_source: "dns",
			},
		);
		store.write([sample({ ts: D0 + BUCKET_MS })]);
		expect(count(db, "flow_bucket")).toBe(2);
	});

	test("rows without bytes and without connections are not stored", () => {
		const { db, store } = setup();
		store.write([sample({ bytesIn: 0, bytesOut: 0, connections: 0 })]);
		expect(count(db, "flow_bucket")).toBe(0);
		store.write([sample({ bytesIn: 0, bytesOut: 0, connections: 1 })]);
		expect(count(db, "flow_bucket")).toBe(1);
	});

	test("an owner has at most 500 peers in a bucket; the rest is one other row, and known peers still add up", () => {
		const { db, store } = setup({ peersPerOwner: 3 });
		const peers = ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4", "10.0.0.5"];
		store.write(
			peers.map((peerIp) =>
				sample({ peerIp, peerName: peerIp, nameSource: "ip" }),
			),
		);
		store.write([
			sample({ peerIp: "10.0.0.1", peerName: "10.0.0.1", nameSource: "ip" }),
		]);
		const rows = db.$client
			.prepare(
				"select peer_ip, bytes_in, connections from flow_bucket order by peer_ip",
			)
			.all();
		expect(rows).toEqual([
			{ peer_ip: OTHER_PEER, bytes_in: 2000, connections: 2 },
			{ peer_ip: "10.0.0.1", bytes_in: 2000, connections: 2 },
			{ peer_ip: "10.0.0.2", bytes_in: 1000, connections: 1 },
			{ peer_ip: "10.0.0.3", bytes_in: 1000, connections: 1 },
		]);
		// another owner is not limited by this one
		store.write([sample({ owner: "stack:other", peerIp: "10.0.0.9" })]);
		expect(
			db.$client
				.prepare("select count(*) from flow_bucket where owner = 'stack:other'")
				.pluck()
				.get(),
		).toBe(1);
	});

	test("the other row keeps the direction and the scope of what it gathers, so an inbound LAN overflow is not 'internet' (M7)", () => {
		const { db, store } = setup({ peersPerOwner: 1 });
		store.write([
			sample({ peerIp: "10.0.0.1", scope: "lan", direction: "in" }),
			sample({ peerIp: "10.0.0.2", scope: "lan", direction: "in" }),
			sample({ peerIp: "10.0.0.3", scope: "lan", direction: "in" }),
			sample({ peerIp: "8.8.8.8" }),
			sample({ peerIp: "8.8.4.4" }),
		]);
		const others = db.$client
			.prepare(
				"select direction, scope, bytes_in, connections from flow_bucket where peer_ip like '*%' order by scope",
			)
			.all();
		expect(others).toEqual([
			{ direction: "out", scope: "internet", bytes_in: 2000, connections: 2 },
			{ direction: "in", scope: "lan", bytes_in: 2000, connections: 2 },
		]);
		const r = store.query(q({ scopes: ["lan"] }), D0 + 1000);
		expect(r.rows.map((x) => x.scope)).toEqual(["lan", "lan"]);
	});

	test("the cap also counts peers written in an earlier call", () => {
		const { db, store } = setup({ peersPerOwner: 2 });
		store.write([
			sample({ peerIp: "10.0.0.1" }),
			sample({ peerIp: "10.0.0.2" }),
		]);
		store.write([sample({ peerIp: "10.0.0.3" })]);
		expect(
			db.$client
				.prepare("select peer_ip from flow_bucket order by peer_ip")
				.pluck()
				.all(),
		).toEqual([OTHER_PEER, "10.0.0.1", "10.0.0.2"]);
	});

	test("hostile text is stored as text", () => {
		const { db, store } = setup();
		const evil = "x'); DROP TABLE flow_bucket; --";
		store.write([sample({ peerName: evil, ownerLabel: evil })]);
		expect(count(db, "flow_bucket")).toBe(1);
		expect(
			db.$client.prepare("select peer_name from flow_bucket").pluck().get(),
		).toBe(evil);
		expect(store.query(q({ search: "DROP TABLE" }), D0 + 1000).total).toBe(1);
		expect(store.query(q({ search: "50%_\\" }), D0 + 1000).total).toBe(0);
	});
});

describe("rollup", () => {
	function twoDays() {
		const s = setup();
		const y = D0 - 3 * DAY_MS;
		s.store.write([
			sample({ ts: y + 1000, peerIp: "1.1.1.1", peerName: "one.example" }),
			sample({
				ts: y + 2 * BUCKET_MS,
				peerIp: "1.1.1.1",
				peerName: "one.example",
				bytesIn: 10,
				bytesOut: 5,
			}),
			sample({ ts: y + 3000, peerIp: "2.2.2.2", peerName: "two.example" }),
			// inbound from two internet peers to the same service, and one from the LAN
			sample({
				ts: y + 4000,
				direction: "in",
				peerIp: "8.8.4.4",
				port: 22,
				scope: "internet",
			}),
			sample({
				ts: y + 5000,
				direction: "in",
				peerIp: "9.9.9.9",
				port: 22,
				scope: "internet",
			}),
			sample({
				ts: y + 6000,
				direction: "in",
				peerIp: "192.168.1.9",
				port: 22,
				scope: "lan",
			}),
		]);
		return { ...s, y };
	}

	test("outbound keeps each destination, inbound only the service and the scope", () => {
		const { db, store } = twoDays();
		expect(store.rollup(D0)).toBe(1);
		const rows = db.$client
			.prepare(
				"select direction, peer_ip, peer_name, port, scope, bytes_in, connections from flow_daily order by direction, peer_ip, scope",
			)
			.all();
		expect(rows).toEqual([
			{
				direction: "in",
				peer_ip: "",
				peer_name: "Internet",
				port: 22,
				scope: "internet",
				bytes_in: 2000,
				connections: 2,
			},
			{
				direction: "in",
				peer_ip: "",
				peer_name: "LAN",
				port: 22,
				scope: "lan",
				bytes_in: 1000,
				connections: 1,
			},
			{
				direction: "out",
				peer_ip: "1.1.1.1",
				peer_name: "one.example",
				port: 443,
				scope: "internet",
				bytes_in: 1010,
				connections: 2,
			},
			{
				direction: "out",
				peer_ip: "2.2.2.2",
				peer_name: "two.example",
				port: 443,
				scope: "internet",
				bytes_in: 1000,
				connections: 1,
			},
		]);
		// the addresses of the inbound peers appear nowhere in the daily rows
		expect(
			db.$client
				.prepare(
					"select count(*) from flow_daily where peer_ip in ('8.8.4.4', '9.9.9.9', '192.168.1.9')",
				)
				.pluck()
				.get(),
		).toBe(0);
	});

	test("running it again gives the same rows, and a day that is not over a day old yet is left alone", () => {
		const { db, store } = twoDays();
		store.rollup(D0);
		const before = db.$client
			.prepare("select * from flow_daily order by 1,2,3,4,5,6,7")
			.all();
		store.rollup(D0 + 60_000);
		expect(
			db.$client
				.prepare("select * from flow_daily order by 1,2,3,4,5,6,7")
				.all(),
		).toEqual(before);
		const fresh = setup();
		fresh.store.write([sample({ ts: D0 })]);
		expect(fresh.store.rollup(D0 + 3_600_000)).toBe(0);
		expect(count(fresh.db, "flow_daily")).toBe(0);
	});

	test("a day does not shrink when the row cap deleted some of its buckets: it is not recomputed from what is left (M8)", () => {
		const { db, store } = setup({ rowCap: 1 });
		const now = D0 + 2 * DAY_MS;
		for (let i = 0; i < 3; i++)
			store.write([sample({ ts: D0 + i * BUCKET_MS, peerIp: `1.1.1.${i}` })]);
		store.rollup(now);
		const total = () =>
			db.$client.prepare("select sum(bytes_in) from flow_daily").pluck().get();
		expect(total()).toBe(3000);
		expect(store.prune(now).capped).toBe(2);
		store.rollup(now + 3_600_000);
		expect(total()).toBe(3000);
		// a day after the cap's edge is still computed as before
		store.write([sample({ ts: D0 + DAY_MS + BUCKET_MS, peerIp: "9.9.9.9" })]);
		store.rollup(now + 3_600_000);
		expect(total()).toBe(4000);
	});

	test("a day does not shrink when its first buckets are pruned: it is final before that", () => {
		const { db, store, y } = twoDays();
		store.rollup(D0);
		const total = () =>
			db.$client.prepare("select sum(bytes_in) from flow_daily").pluck().get();
		const before = total();
		const later = y + BUCKET_RETENTION_MS + 4000;
		store.prune(later);
		store.rollup(later);
		expect(total()).toBe(before);
	});
});

describe("prune", () => {
	test("buckets go after 7 days, daily rows after 90, seen keys 90 days after they were last seen", () => {
		const { db, store } = setup();
		store.write([
			sample({ ts: D0 - 7 * DAY_MS - 1000, peerIp: "1.1.1.1" }),
			sample({ ts: D0 - 6 * DAY_MS, peerIp: "2.2.2.2" }),
		]);
		store.seen.observe("stack:photos", "old", "ip", D0 - 100 * DAY_MS);
		store.seen.observe("stack:photos", "recent", "ip", D0 - DAY_MS);
		const insertDaily = db.$client.prepare(
			"insert into flow_daily (day, owner, direction, peer_ip, port, proto, scope, owner_label, owner_kind, peer_name, name_source, first_seen, last_seen) values (?, 'o:x', 'out', '1.1.1.1', 1, 'tcp', 'internet', 'x', 'unit', 'x', 'ip', 1, 1)",
		);
		insertDaily.run(D0 - 91 * DAY_MS);
		insertDaily.run(D0 - 89 * DAY_MS);
		const done = store.prune(D0);
		expect(done).toMatchObject({ buckets: 1, daily: 1, capped: 0 });
		expect(
			db.$client.prepare("select peer_ip from flow_bucket").pluck().all(),
		).toEqual(["2.2.2.2"]);
		expect(
			db.$client.prepare("select day from flow_daily").pluck().all(),
		).toEqual([D0 - 89 * DAY_MS]);
		expect(
			db.$client.prepare("select key from flow_seen").pluck().all(),
		).toEqual(["recent"]);
	});

	test("over the row cap the oldest buckets go first, and the query says that data is missing", () => {
		const { db, store } = setup({ rowCap: 4 });
		const now = D0 + 10 * BUCKET_MS;
		for (let i = 0; i < 6; i++)
			store.write([sample({ ts: D0 + i * BUCKET_MS, peerIp: `1.1.1.${i}` })]);
		expect(store.query(q({ range: "24h" }), now).capped).toBe(false);
		const done = store.prune(now);
		expect(done.capped).toBeGreaterThanOrEqual(2);
		expect(count(db, "flow_bucket")).toBeLessThanOrEqual(4);
		const left = db.$client
			.prepare("select min(bucket) from flow_bucket")
			.pluck()
			.get() as number;
		expect(left).toBe(D0 + 2 * BUCKET_MS);
		expect(store.query(q({ range: "24h" }), now).capped).toBe(true);
		expect(store.query(q({ range: "1h" }), now).capped).toBe(true);
		// a range that starts after the removed buckets is whole
		expect(store.query(q({ range: "live" }), D0 + 10 * BUCKET_MS).capped).toBe(
			false,
		);
	});

	test("deleteAll empties the history and the seen keys but keeps the alerts", () => {
		const { db, store } = setup();
		store.write([sample()]);
		store.seen.observe("stack:photos", "k", "ip", D0);
		store.seen.setAlert("stack:photos", true, D0);
		store.deleteAll();
		expect(count(db, "flow_bucket")).toBe(0);
		expect(count(db, "flow_seen")).toBe(0);
		expect(store.seen.alertOwners()).toEqual(["stack:photos"]);
	});
});

describe("owners of a range (N3)", () => {
	test("each owner with its label and bytes, the biggest first, for the range only; 90 days adds the daily rows", () => {
		const { store } = setup();
		store.write([
			sample({
				ts: D0 + 1000,
				owner: "stack:a",
				ownerLabel: "a",
				bytesIn: 500,
			}),
			sample({
				ts: D0 + 2000,
				owner: "stack:a",
				ownerLabel: "a",
				peerIp: "9.9.9.9",
				bytesIn: 500,
			}),
			sample({
				ts: D0 + 3000,
				owner: "vm:b",
				ownerLabel: "b",
				ownerKind: "vm",
				bytesIn: 5000,
			}),
			sample({ ts: D0 - 3 * DAY_MS, owner: "stack:old", ownerLabel: "old" }),
			sample({
				ts: D0 + 3000,
				owner: "stack:zero",
				ownerLabel: "z",
				bytesIn: 0,
				bytesOut: 0,
				connections: 1,
			}),
		]);
		const now = D0 + 3_600_000;
		expect(store.owners("24h", now)).toEqual([
			{ owner: "vm:b", label: "b", bytes: 5200 },
			{ owner: "stack:a", label: "a", bytes: 1400 },
		]);
		expect(store.owners("7d", now).map((o) => o.owner)).toEqual([
			"vm:b",
			"stack:a",
			"stack:old",
		]);
		// 90 days: rolled-up days and the open ones
		store.rollup(D0 + 2 * DAY_MS);
		store.write([
			sample({
				ts: D0 + 8 * DAY_MS,
				owner: "stack:new",
				ownerLabel: "n",
				bytesIn: 10,
			}),
		]);
		const names = store.owners("90d", D0 + 9 * DAY_MS).map((o) => o.owner);
		expect(names).toContain("stack:old");
		expect(names).toContain("stack:new");
		expect(names.filter((n) => n === "vm:b")).toHaveLength(1);
	});

	test("reads one table, not the diagram: no more than 500 owners", () => {
		const { store } = setup();
		const samples: FlowSample[] = [];
		for (let i = 0; i < 600; i++)
			samples.push(
				sample({
					ts: D0 + 1000,
					owner: `stack:s${i}`,
					ownerLabel: `s${i}`,
					bytesIn: i + 1,
				}),
			);
		store.write(samples);
		const r = store.owners("1h", D0 + 60_000);
		expect(r).toHaveLength(500);
		expect(r[0]?.owner).toBe("stack:s599");
	});
});

describe("query: the organisation and the country as filters of their own (N2)", () => {
	function seeded() {
		const { store } = setup();
		const at = (peerIp: string, peerName: string, patch: Partial<FlowSample>) =>
			sample({ ts: D0 + 1000, peerIp, peerName, nameSource: "dns", ...patch });
		store.write([
			at("1.1.1.1", "deezer.com", { country: "FR", asOrg: "Deezer SA" }),
			at("2.2.2.2", "a.example", {
				country: "DE",
				asOrg: "Hetzner Online GmbH",
			}),
			at("3.3.3.3", "b.example", { country: "DE", asOrg: null }),
			at("4.4.4.4", "dedicated.example", { country: "US", asOrg: null }),
		]);
		const names = (patch: Record<string, unknown>) =>
			store
				.query(q(patch), D0 + 60_000)
				.rows.map((r) => r.peerName)
				.sort();
		return { names, store };
	}

	test("asOrg is the whole organisation; a country is its code; neither matches names that only contain the letters", () => {
		const { names } = seeded();
		expect(names({ asOrg: "Hetzner Online GmbH" })).toEqual(["a.example"]);
		expect(names({ asOrg: "Hetzner" })).toEqual([]);
		expect(names({ country: "DE" })).toEqual(["a.example", "b.example"]);
		expect(names({ country: "de" })).toEqual(["a.example", "b.example"]);
		expect(names({ asOrg: "Hetzner Online GmbH", country: "DE" })).toEqual([
			"a.example",
		]);
		// the free-text search of two letters still matches "deezer.com" and "dedicated.example": that is why a group click does not use it
		expect(names({ search: "DE" })).toContain("deezer.com");
	});

	test("the groups of the diagram say what their label is", () => {
		const { store } = seeded();
		const nodes = store.query(q(), D0 + 60_000).diagram.nodes;
		const by = (label: string) => nodes.find((n) => n.label === label)?.by;
		expect(by("Hetzner Online GmbH")).toBe("asOrg");
		expect(by("DE")).toBe("country");
		expect(by("US")).toBe("country");
	});
});

describe("query: a two-letter search is also a country code", () => {
	test("DE finds the German destination, de does too, and a longer word is only text", () => {
		const { store } = setup();
		store.write([
			sample({
				ts: D0 + 1000,
				peerIp: "1.1.1.1",
				peerName: "one.example",
				country: "DE",
				asOrg: null as never,
			}),
			sample({
				ts: D0 + 2000,
				peerIp: "2.2.2.2",
				peerName: "two.example",
				country: "US",
				asOrg: null as never,
			}),
		]);
		const names = (search: string) =>
			store
				.query(q({ search }), D0 + 60_000)
				.rows.map((r) => r.peerName)
				.sort();
		expect(names("DE")).toEqual(["one.example"]);
		expect(names("de")).toEqual(["one.example"]);
		expect(names("US")).toEqual(["two.example"]);
		expect(names("XX")).toEqual([]);
		expect(names("germany")).toEqual([]);
	});
});

describe("query", () => {
	const now = D0 + 30 * 60_000;
	function filled() {
		const s = setup();
		s.store.write([
			sample({ ts: D0 + 1000 }),
			sample({
				owner: "unit:neo",
				ownerLabel: "neo",
				ownerKind: "unit",
				peerIp: "104.18.1.1",
				peerName: "api.anthropic.com",
				bytesIn: 50_000,
				bytesOut: 9000,
				asOrg: "Cloudflare, Inc.",
				country: "US",
				lat: 38,
				lon: -97,
			}),
			sample({
				owner: "unit:neo",
				ownerLabel: "neo",
				ownerKind: "unit",
				peerIp: "192.168.1.20",
				peerName: "nas",
				nameSource: "local",
				scope: "lan",
				bytesIn: 300,
				bytesOut: 300,
				country: null,
				asOrg: null,
				lat: null,
				lon: null,
			}),
			sample({
				owner: "stack:photos",
				direction: "in",
				peerIp: "203.0.113.5",
				peerName: "203.0.113.5",
				nameSource: "ip",
				port: 2283,
				bytesIn: 4000,
				bytesOut: 90_000,
				country: "DE",
				asOrg: "Example AG",
				lat: 51,
				lon: 10,
			}),
			sample({
				owner: "unit:caddy",
				ownerLabel: "Caddy",
				ownerKind: "unit",
				direction: "in",
				peerIp: "127.0.0.1",
				peerName: "Cloudflare tunnel",
				nameSource: "local",
				scope: "tunnel",
				port: 8080,
				bytesIn: 700,
				bytesOut: 900,
				country: null,
				asOrg: null,
				lat: null,
				lon: null,
				lossy: true,
			}),
		]);
		return s;
	}

	test("rows, totals and the KPIs", () => {
		const { store } = filled();
		const r = store.query(q({ sort: { by: "bytesIn", dir: "desc" } }), now);
		expect(r.total).toBe(5);
		expect(r.rows.map((x) => x.peerName)).toEqual([
			"api.anthropic.com",
			"203.0.113.5",
			"github.com",
			"Cloudflare tunnel",
			"nas",
		]);
		expect(r.kpis).toMatchObject({
			bytesIn: 1000 + 50_000 + 300 + 4000 + 700,
			bytesOut: 200 + 9000 + 300 + 90_000 + 900,
			destinations: 5,
			lossyWindows: 1,
		});
		expect(r.rows[0]).toMatchObject({
			owner: "unit:neo",
			asOrg: "Cloudflare, Inc.",
			country: "US",
			lossy: false,
		});
		expect(r.rows.find((x) => x.owner === "unit:caddy")?.lossy).toBe(true);
	});

	test("filters by owner, direction and scope, and searches names, addresses, owners and ports", () => {
		const { store } = filled();
		expect(store.query(q({ owners: ["unit:neo"] }), now).total).toBe(2);
		expect(store.query(q({ direction: "in" }), now).total).toBe(2);
		expect(store.query(q({ scopes: ["lan", "tunnel"] }), now).total).toBe(2);
		expect(
			store.query(q({ search: "ANTHROPIC" }), now).rows.map((x) => x.peerName),
		).toEqual(["api.anthropic.com"]);
		expect(store.query(q({ search: "203.0.113" }), now).total).toBe(1);
		expect(store.query(q({ search: "caddy" }), now).total).toBe(1);
		expect(store.query(q({ search: "2283" }), now).total).toBe(1);
		expect(store.query(q({ search: "cloudflare" }), now).total).toBe(2);
		expect(
			store.query(q({ owners: ["unit:neo"], direction: "in" }), now).total,
		).toBe(0);
	});

	test("sorts by any column both ways and pages", () => {
		const { store } = filled();
		const names = (patch: Record<string, unknown>) =>
			store.query(q(patch), now).rows.map((x) => x.peerName);
		expect(names({ sort: { by: "peerName", dir: "asc" } })[0]).toBe(
			"203.0.113.5",
		);
		expect(names({ sort: { by: "bytesOut", dir: "desc" } })[0]).toBe(
			"203.0.113.5",
		);
		expect(names({ sort: { by: "port", dir: "desc" } })[0]).toBe(
			"Cloudflare tunnel",
		);
		expect(names({ pageSize: 2, page: 0 })).toHaveLength(2);
		expect(names({ pageSize: 2, page: 2 })).toHaveLength(1);
		expect(store.query(q({ pageSize: 2, page: 2 }), now).total).toBe(5);
	});

	test("Live always has the last five minutes: the bucket that holds the start of the window is read too, so right after a bucket ends the table is not empty (N4)", () => {
		const { store } = setup();
		store.write([sample({ ts: D0 + 4 * 60_000 + 50_000 })]);
		// five seconds into the next bucket: the sample is 15 seconds old
		expect(
			store.query(q({ range: "live" }), D0 + 5 * 60_000 + 5_000).total,
		).toBe(1);
		// it leaves when its whole bucket is older than the window
		expect(
			store.query(q({ range: "live" }), D0 + 10 * 60_000 + 5_000).total,
		).toBe(0);
	});

	test("the owner picker's Live range is the table's: right after a bucket ends it still lists the owners the table shows (R3)", () => {
		const { store } = setup();
		store.write([sample({ ts: D0 + 4 * 60_000 + 50_000 })]);
		const justAfter = D0 + 5 * 60_000 + 5_000;
		expect(store.query(q({ range: "live" }), justAfter).total).toBe(1);
		expect(store.owners("live", justAfter).map((o) => o.owner)).toEqual([
			"stack:photos",
		]);
		expect(
			store.owners("live", D0 + 10 * 60_000 + 5_000).map((o) => o.owner),
		).toEqual([]);
	});

	test("the Lossy windows KPI on Live counts the bucket the table shows: a lossy window right after a bucket boundary is not missed (R7)", () => {
		const { store } = setup();
		store.write([sample({ ts: D0 + 4 * 60_000 + 50_000, lossy: true })]);
		const justAfter = D0 + 5 * 60_000 + 5_000;
		const r = store.query(q({ range: "live" }), justAfter);
		expect(r.total).toBe(1);
		expect(r.rows[0]?.lossy).toBe(true);
		expect(r.kpis.lossyWindows).toBe(1);
		// it leaves with the table row once its whole bucket is older than the window
		expect(
			store.query(q({ range: "live" }), D0 + 10 * 60_000 + 5_000).kpis
				.lossyWindows,
		).toBe(0);
	});

	test("the range limits what is read", () => {
		const { store } = filled();
		expect(store.query(q({ range: "live" }), now).total).toBe(0);
		expect(store.query(q({ range: "live" }), D0 + 2 * 60_000).total).toBe(5);
		expect(
			store.query(q({ range: "1h" }), D0 + 3_600_000 + 2 * 60_000).total,
		).toBe(0);
		expect(store.query(q({ range: "7d" }), D0 + 3 * DAY_MS).total).toBe(5);
	});

	test("the globe has one point per internet address, with its owners, and arcs; the tunnel and the LAN are not on it", () => {
		const { store } = filled();
		const { globe } = store.query(q(), now);
		expect(globe.points.map((p) => p.ip).sort()).toEqual([
			"104.18.1.1",
			"140.82.121.4",
			"203.0.113.5",
		]);
		const gh = globe.points.find((p) => p.ip === "140.82.121.4");
		expect(gh).toMatchObject({
			lat: 37.7,
			lon: -122.4,
			country: "US",
			owners: ["stack:photos"],
			bytesIn: 1000,
			bytesOut: 200,
			port: 443,
		});
		expect(globe.arcs).toContainEqual({
			point: "203.0.113.5",
			direction: "in",
			bytes: 94_000,
		});
		expect(
			globe.arcs.every((a) => globe.points.some((p) => p.id === a.point)),
		).toBe(true);
	});

	test("an address without a place is a point without coordinates", () => {
		const s = setup();
		s.store.write([
			sample({ lat: null, lon: null, country: null, asOrg: null }),
		]);
		const [p] = s.store.query(q(), D0 + 1000).globe.points;
		expect(p).toMatchObject({ lat: null, lon: null, country: null });
	});

	test("the diagram: inbound sources, owners, and outbound groups by AS organisation, LAN, tunnel", () => {
		const { store } = filled();
		const { nodes, links } = store.query(q(), now).diagram;
		const label = (id: string) => nodes.find((n) => n.id === id)?.label;
		expect(
			nodes
				.filter((n) => n.column === "source")
				.map((n) => n.id)
				.sort(),
		).toEqual(["source:internet", "source:tunnel"]);
		expect(
			nodes
				.filter((n) => n.column === "owner")
				.map((n) => n.owner)
				.sort(),
		).toEqual(["stack:photos", "unit:caddy", "unit:neo"]);
		expect(label("group:internet:Cloudflare, Inc.")).toBe("Cloudflare, Inc.");
		expect(label("group:internet:GitHub, Inc.")).toBe("GitHub, Inc.");
		expect(label("group:lan:LAN")).toBe("LAN");
		expect(links).toContainEqual({
			source: "source:internet",
			target: "owner:stack:photos",
			bytes: 94_000,
		});
		expect(links).toContainEqual({
			source: "owner:unit:neo",
			target: "group:internet:Cloudflare, Inc.",
			bytes: 59_000,
		});
		for (const l of links) {
			expect(nodes.some((n) => n.id === l.source)).toBe(true);
			expect(nodes.some((n) => n.id === l.target)).toBe(true);
		}
	});

	test("many groups: the biggest 15 stay, the rest is one other node that keeps the links", () => {
		const s = setup();
		s.store.write(
			Array.from({ length: 20 }, (_, i) =>
				sample({
					peerIp: `5.5.5.${i}`,
					peerName: `h${i}`,
					asOrg: `Org ${i}`,
					bytesIn: 1000 + i,
					bytesOut: 0,
				}),
			),
		);
		const { nodes, links } = s.store.query(q(), D0 + 1000).diagram;
		expect(nodes.filter((n) => n.column === "group")).toHaveLength(16);
		const other = nodes.find((n) => n.id === "group:other");
		expect(other?.bytes).toBe(1000 + 1001 + 1002 + 1003 + 1004);
		expect(
			links
				.filter((l) => l.target === "group:other")
				.reduce((n, l) => n + l.bytes, 0),
		).toBe(other?.bytes);
		for (const l of links)
			expect(nodes.some((n) => n.id === l.target)).toBe(true);
	});

	test("90 days: older days come from the daily rows, the newer ones from buckets, inbound without addresses", () => {
		const { db, store } = setup();
		const old = D0 - 40 * DAY_MS;
		store.write([
			sample({ ts: old + 1000, peerIp: "1.1.1.1", peerName: "old.example" }),
			sample({ ts: old + 2000, direction: "in", peerIp: "8.8.4.4", port: 22 }),
		]);
		store.rollup(old + 2 * DAY_MS);
		db.$client.prepare("delete from flow_bucket").run();
		store.write([
			sample({ ts: D0 - 1000, peerIp: "2.2.2.2", peerName: "new.example" }),
			sample({ ts: D0 - 2000, direction: "in", peerIp: "9.9.9.9", port: 22 }),
		]);
		const r = store.query(
			q({ range: "90d", sort: { by: "firstSeen", dir: "asc" } }),
			D0,
		);
		expect(r.rows.map((x) => [x.direction, x.peerIp, x.peerName])).toEqual([
			["out", "1.1.1.1", "old.example"],
			["in", "", "Internet"],
			["out", "2.2.2.2", "new.example"],
		]);
		const inbound = r.rows.find((x) => x.direction === "in");
		expect(inbound).toMatchObject({ bytesIn: 2000, connections: 2, port: 22 });
		// an address that was never kept is not found by searching for it
		expect(store.query(q({ range: "90d", search: "8.8.4.4" }), D0).total).toBe(
			0,
		);
	});

	test("a row is new when its owner's new key matches the address or the name; dismissing clears it; learning suppresses it", () => {
		const { store, state } = setup();
		state.learningUntil = D0 + 1000;
		store.seen.observe("stack:photos", "140.82.121.4", "ip", D0);
		store.write([sample({ ts: D0 })]);
		expect(store.query(q(), D0 + 5000).rows[0]?.isNew).toBe(false);
		state.learningUntil = null;
		store.seen.observe("stack:photos", "140.82.121.4", "ip", D0 + 10);
		store.seen.observe("stack:photos", "github.com", "name", D0 + 2000);
		store.write([sample({ ts: D0 + 2000 })]);
		const row = () => store.query(q(), D0 + 5000);
		expect(row().rows[0]?.isNew).toBe(true);
		expect(row().kpis.newToday).toBe(1);
		store.seen.dismiss("stack:photos", "github.com");
		expect(row().rows[0]?.isNew).toBe(false);
	});

	test("an inbound row is never new", () => {
		const { store } = setup();
		store.seen.observe("stack:photos", "203.0.113.5", "ip", D0);
		store.write([sample({ direction: "in", peerIp: "203.0.113.5" })]);
		expect(store.query(q(), D0 + 1000).rows[0]?.isNew).toBe(false);
	});
});

describe("series", () => {
	const key = {
		owner: "stack:photos" as const,
		direction: "out" as const,
		peerIp: "140.82.121.4",
		port: 443,
		proto: "tcp",
		scope: "internet" as const,
	};

	test("gives bytes per five minutes for the row, and nothing for another row", () => {
		const { store } = setup();
		const now = D0 + DAY_MS;
		store.write([
			sample({ ts: now - 2 * BUCKET_MS + 1000 }),
			sample({ ts: now - 2 * BUCKET_MS + 2000, bytesIn: 50, bytesOut: 5 }),
			sample({ ts: now - 3_600_000 + 1000, bytesIn: 7, bytesOut: 1 }),
			sample({ ts: now - BUCKET_MS + 1000, peerIp: "2.2.2.2", peerName: "x" }),
		]);
		const s = store.series({ ...key, range: "24h" }, now);
		expect(s.stepMs).toBe(BUCKET_MS);
		expect(s.points).toEqual([
			{
				t: Math.floor((now - 3_600_000 + 1000) / BUCKET_MS) * BUCKET_MS,
				bytesIn: 7,
				bytesOut: 1,
			},
			{
				t: Math.floor((now - 2 * BUCKET_MS + 1000) / BUCKET_MS) * BUCKET_MS,
				bytesIn: 1050,
				bytesOut: 205,
			},
		]);
		expect(
			store.series({ ...key, peerIp: "9.9.9.9", range: "24h" }, now).points,
		).toEqual([]);
		// the last hour has only the point from within the hour
		expect(store.series({ ...key, range: "1h" }, now).points).toHaveLength(2);
		expect(store.series({ ...key, range: "live" }, now).points).toHaveLength(0);
	});

	test("over 90 days it reads the daily rows and the buckets of the days not rolled up yet; inbound is a service, not an address", () => {
		const { store } = setup();
		const y = D0 - 3 * DAY_MS;
		store.write([
			sample({ ts: y + 1000 }),
			sample({
				ts: y + 2000,
				direction: "in",
				peerIp: "8.8.4.4",
				port: 22,
				bytesIn: 100,
				bytesOut: 10,
			}),
			sample({
				ts: y + 3000,
				direction: "in",
				peerIp: "9.9.9.9",
				port: 22,
				bytesIn: 200,
				bytesOut: 20,
			}),
		]);
		store.rollup(D0);
		const now = D0 + 1000;
		store.write([sample({ ts: now - 500, bytesIn: 3, bytesOut: 3 })]);
		const out = store.series({ ...key, range: "90d" }, now);
		expect(out.stepMs).toBe(DAY_MS);
		expect(out.points.map((p) => p.bytesIn)).toEqual([1000, 3]);
		const inbound = store.series(
			{ ...key, direction: "in", peerIp: "", port: 22, range: "90d" },
			now,
		);
		expect(inbound.points).toEqual([{ t: y, bytesIn: 300, bytesOut: 30 }]);
	});
});
