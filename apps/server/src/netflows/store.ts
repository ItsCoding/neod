import type {
	FlowDiagramLink,
	FlowDiagramNode,
	FlowGlobeArc,
	FlowGlobePoint,
	FlowOwner,
	FlowQueryInput,
	FlowQueryResult,
	FlowRow,
	FlowScope,
	FlowSeries,
	FlowSeriesInput,
	NameSource,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { DAY_MS, Seen, type SeenOptions } from "./seen.js";

// What the Network tab keeps (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.7). Windows of five seconds are
// added up in five-minute buckets (7 days). Once a day is over, `rollup` copies it into `flow_daily` (90 days): outbound keeps
// the destination, inbound keeps only the service and the scope of who came, so a scan of the internet leaves no list of
// addresses behind. A bucket holds at most 500 peers per owner; the rest goes into one "other" row. A global cap of two million
// bucket rows removes the oldest first, and the tab says so. Every value reaches SQL as a bound parameter.

export const BUCKET_MS = 5 * 60_000;
export const BUCKET_RETENTION_MS = 7 * DAY_MS;
export const DAILY_RETENTION_MS = 90 * DAY_MS;
export const MAX_PEERS_PER_OWNER_BUCKET = 500;
export const BUCKET_ROW_CAP = 2_000_000;
/** The `peer_ip` of the row that gathers the peers beyond the cap. */
export const OTHER_PEER = "*";
/** The `peer_ip` of the row that gathers the overflow of one scope: `*` for the internet, `*lan`, `*tailscale` and so on. */
export const otherPeer = (scope: string): string =>
	scope === "internet" ? OTHER_PEER : `${OTHER_PEER}${scope}`;
export const isOtherPeer = (ip: string): boolean => ip.startsWith(OTHER_PEER);
const MAX_ROWS_READ = 100_000;
const MAX_GLOBE_POINTS = 300;
const MAX_GROUP_NODES = 15;
const CAPPED_SETTING = "netflows.cappedBefore";

/** One owner's traffic with one peer in one window, resolved (named, placed, attributed): what `write` adds up. */
export interface FlowSample {
	ts: number;
	owner: string;
	ownerLabel: string;
	ownerKind: FlowRow["ownerKind"];
	direction: FlowRow["direction"];
	peerIp: string;
	peerName: string;
	nameSource: NameSource;
	port: number;
	proto: string;
	scope: FlowScope;
	bytesIn: number;
	bytesOut: number;
	connections: number;
	country?: string | null;
	asOrg?: string | null;
	lat?: number | null;
	lon?: number | null;
	lossy?: boolean;
}

/** An owner seen to talk to a destination (see `Seen.observe`). */
export interface SeenObservation {
	owner: string;
	key: string;
	basis: "name" | "ip";
	ts: number;
}

export interface FlowStoreOptions {
	rowCap?: number;
	peersPerOwner?: number;
}

const SCOPE_LABEL: Record<FlowScope, string> = {
	internet: "Internet",
	lan: "LAN",
	tailscale: "Tailscale",
	tunnel: "Cloudflare tunnel",
	container: "Containers",
	host: "This host",
};

const SCOPE_LABEL_SQL = `CASE scope ${Object.entries(SCOPE_LABEL)
	.map(([k, v]) => `WHEN '${k}' THEN '${v}'`)
	.join(" ")} ELSE scope END`;

interface DbRow {
	owner: string;
	owner_label: string;
	owner_kind: FlowRow["ownerKind"];
	direction: FlowRow["direction"];
	peer_ip: string;
	peer_name: string;
	name_source: NameSource;
	port: number;
	proto: string;
	scope: FlowScope;
	bytes_in: number;
	bytes_out: number;
	connections: number;
	first_seen: number;
	last_seen: number;
	country: string | null;
	as_org: string | null;
	lat: number | null;
	lon: number | null;
	lossy: number;
}

const startOfDay = (ts: number) => Math.floor(ts / DAY_MS) * DAY_MS;
const rangeMs = (r: FlowQueryInput["range"]): number =>
	({
		live: 5 * 60_000,
		"1h": 3_600_000,
		"24h": DAY_MS,
		"7d": 7 * DAY_MS,
		"90d": 90 * DAY_MS,
	})[r];

/**
 * Where a range starts. Live is the last five minutes, and a bucket is five minutes long: the bucket that holds the start of
 * the window is read too (so it covers five to ten minutes), otherwise it would be empty right after each bucket ends.
 */
const rangeStart = (r: FlowQueryInput["range"], now: number): number =>
	r === "live"
		? Math.floor((now - rangeMs("live")) / BUCKET_MS) * BUCKET_MS
		: now - rangeMs(r);

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export class FlowStore {
	readonly seen: Seen;
	private readonly rowCap: number;
	private readonly peersPerOwner: number;

	constructor(
		private readonly db: Db,
		seenOptions: SeenOptions,
		options: FlowStoreOptions = {},
	) {
		this.seen = new Seen(db, seenOptions);
		this.rowCap = options.rowCap ?? BUCKET_ROW_CAP;
		this.peersPerOwner = options.peersPerOwner ?? MAX_PEERS_PER_OWNER_BUCKET;
	}

	private get sql() {
		return this.db.$client;
	}

	/**
	 * Adds the samples of one window to their minute. Rows without bytes and without connections are not stored. The
	 * destinations the owners were seen to contact are recorded in the same transaction: one commit for the window, not one
	 * per new key on neo's main thread.
	 */
	write(
		samples: readonly FlowSample[],
		observations: readonly SeenObservation[] = [],
	): void {
		const upsert = this.sql.prepare(`
			INSERT INTO flow_bucket (bucket, owner, direction, peer_ip, port, proto, owner_label, owner_kind, peer_name, name_source,
				scope, bytes_in, bytes_out, connections, first_seen, last_seen, country, as_org, lat, lon, lossy)
			VALUES (@bucket, @owner, @direction, @peerIp, @port, @proto, @ownerLabel, @ownerKind, @peerName, @nameSource,
				@scope, @bytesIn, @bytesOut, @connections, @ts, @ts, @country, @asOrg, @lat, @lon, @lossy)
			ON CONFLICT (bucket, owner, direction, peer_ip, port, proto) DO UPDATE SET
				bytes_in = bytes_in + excluded.bytes_in,
				bytes_out = bytes_out + excluded.bytes_out,
				connections = connections + excluded.connections,
				first_seen = min(first_seen, excluded.first_seen),
				last_seen = max(last_seen, excluded.last_seen),
				owner_label = excluded.owner_label,
				peer_name = CASE WHEN excluded.name_source = 'ip' AND name_source <> 'ip' THEN peer_name ELSE excluded.peer_name END,
				name_source = CASE WHEN excluded.name_source = 'ip' AND name_source <> 'ip' THEN name_source ELSE excluded.name_source END,
				country = coalesce(excluded.country, country),
				as_org = coalesce(excluded.as_org, as_org),
				lat = coalesce(excluded.lat, lat),
				lon = coalesce(excluded.lon, lon),
				lossy = max(lossy, excluded.lossy)`);
		const peersOf = this.sql.prepare(
			"SELECT DISTINCT peer_ip FROM flow_bucket WHERE bucket = ? AND owner = ? AND peer_ip NOT LIKE '*%'",
		);
		const peers = new Map<string, Set<string>>();
		const run = this.sql.transaction(() => {
			for (const o of observations)
				this.seen.observe(o.owner, o.key, o.basis, o.ts);
			for (const s of samples) {
				if (s.bytesIn <= 0 && s.bytesOut <= 0 && s.connections <= 0) continue;
				const bucket = Math.floor(s.ts / BUCKET_MS) * BUCKET_MS;
				const id = `${bucket}\u0000${s.owner}`;
				let set = peers.get(id);
				if (!set) {
					set = new Set(
						(peersOf.all(bucket, s.owner) as { peer_ip: string }[]).map(
							(r) => r.peer_ip,
						),
					);
					peers.set(id, set);
				}
				let row = s;
				if (!set.has(s.peerIp) && set.size >= this.peersPerOwner)
					row = {
						...s,
						peerIp: otherPeer(s.scope),
						peerName: "Other destinations",
						nameSource: "ip",
						port: 0,
						proto: "other",
						country: null,
						asOrg: null,
						lat: null,
						lon: null,
					};
				else set.add(s.peerIp);
				upsert.run({
					bucket,
					owner: row.owner,
					direction: row.direction,
					peerIp: row.peerIp,
					port: row.port,
					proto: row.proto,
					ownerLabel: row.ownerLabel,
					ownerKind: row.ownerKind,
					peerName: row.peerName,
					nameSource: row.nameSource,
					scope: row.scope,
					bytesIn: Math.round(row.bytesIn),
					bytesOut: Math.round(row.bytesOut),
					connections: Math.round(row.connections),
					ts: row.ts,
					country: row.country ?? null,
					asOrg: row.asOrg ?? null,
					lat: row.lat ?? null,
					lon: row.lon ?? null,
					lossy: row.lossy ? 1 : 0,
				});
			}
		});
		try {
			run();
		} catch (e) {
			// what Seen remembers of a transaction that was rolled back is not in the table
			this.seen.forgetMemory();
			throw e;
		}
	}

	/** Copies the days that are (nearly) over from the minute buckets into `flow_daily`; running it again gives the same rows. */
	rollup(now: number): number {
		// a day is recomputed only while all its buckets are still kept, so it never shrinks when the first ones are pruned
		// the same goes for the row cap: a day it cut into is final as it was rolled up before, not recomputed from what is left
		const firstFullDay = Math.max(
			Math.ceil((now - BUCKET_RETENTION_MS) / DAY_MS) * DAY_MS,
			Math.ceil((this.cappedBefore() ?? 0) / DAY_MS) * DAY_MS,
		);
		const days = this.sql
			.prepare(
				// the day length is a literal: a bound number would be a float, and the division would not be whole
				`SELECT DISTINCT (bucket / ${DAY_MS}) * ${DAY_MS} AS d FROM flow_bucket WHERE bucket < ? AND bucket >= ? ORDER BY d`,
			)
			.pluck()
			.all(now - DAY_MS, firstFullDay) as number[];
		const del = this.sql.prepare("DELETE FROM flow_daily WHERE day = ?");
		const cols =
			"day, owner, direction, peer_ip, port, proto, scope, owner_label, owner_kind, peer_name, name_source, bytes_in, bytes_out, connections, first_seen, last_seen, country, as_org, lat, lon, lossy";
		const outbound = this.sql.prepare(`
			INSERT INTO flow_daily (${cols})
			SELECT @d, owner, 'out', peer_ip, port, proto, scope, max(owner_label), max(owner_kind), max(peer_name), max(name_source),
				sum(bytes_in), sum(bytes_out), sum(connections), min(first_seen), max(last_seen), max(country), max(as_org), max(lat), max(lon), max(lossy)
			FROM flow_bucket WHERE bucket >= @d AND bucket < @d + ${DAY_MS} AND direction = 'out'
			GROUP BY owner, peer_ip, port, proto, scope`);
		const inbound = this.sql.prepare(`
			INSERT INTO flow_daily (${cols})
			SELECT @d, owner, 'in', '', port, proto, scope, max(owner_label), max(owner_kind), ${SCOPE_LABEL_SQL}, 'local',
				sum(bytes_in), sum(bytes_out), sum(connections), min(first_seen), max(last_seen), NULL, NULL, NULL, NULL, max(lossy)
			FROM flow_bucket WHERE bucket >= @d AND bucket < @d + ${DAY_MS} AND direction = 'in'
			GROUP BY owner, port, proto, scope`);
		this.sql.transaction(() => {
			for (const d of days) {
				del.run(d);
				outbound.run({ d });
				inbound.run({ d });
			}
		})();
		return days.length;
	}

	/** Deletes what is past its retention, then the oldest buckets while there are more than the cap. */
	prune(now: number): { buckets: number; daily: number; capped: number } {
		return this.sql.transaction(() => {
			const buckets = this.sql
				.prepare("DELETE FROM flow_bucket WHERE bucket < ?")
				.run(now - BUCKET_RETENTION_MS).changes;
			const daily = this.sql
				.prepare("DELETE FROM flow_daily WHERE day < ?")
				.run(startOfDay(now - DAILY_RETENTION_MS)).changes;
			this.seen.prune(now);
			let capped = 0;
			const count = this.sql
				.prepare("SELECT count(*) FROM flow_bucket")
				.pluck()
				.get() as number;
			if (count > this.rowCap) {
				const excess = count - this.rowCap;
				const edge = this.sql
					.prepare(
						"SELECT bucket FROM flow_bucket ORDER BY bucket ASC LIMIT 1 OFFSET ?",
					)
					.pluck()
					.get(excess - 1) as number;
				capped = this.sql
					.prepare("DELETE FROM flow_bucket WHERE bucket <= ?")
					.run(edge).changes;
				this.setCappedBefore(edge + BUCKET_MS);
			}
			return { buckets, daily, capped };
		})();
	}

	/** The name an owner was last shown with, or what follows the colon of its key. */
	labelOf(owner: string): string {
		const label = this.sql
			.prepare(
				"SELECT owner_label FROM flow_bucket WHERE owner = ? ORDER BY bucket DESC LIMIT 1",
			)
			.pluck()
			.get(owner) as string | undefined;
		return label ?? owner.slice(owner.indexOf(":") + 1);
	}

	/** Everything the tab keeps, except the owners' "Tell me" switches. */
	deleteAll(): void {
		this.sql.transaction(() => {
			this.sql.prepare("DELETE FROM flow_bucket").run();
			this.sql.prepare("DELETE FROM flow_daily").run();
			this.sql.prepare("DELETE FROM setting WHERE key = ?").run(CAPPED_SETTING);
		})();
		this.seen.clear();
	}

	private cappedBefore(): number | null {
		const v = this.sql
			.prepare("SELECT value FROM setting WHERE key = ?")
			.pluck()
			.get(CAPPED_SETTING) as string | undefined;
		const n = v === undefined ? null : Number(JSON.parse(v));
		return n !== null && Number.isFinite(n) ? n : null;
	}

	private setCappedBefore(ts: number): void {
		this.sql
			.prepare(
				"INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			)
			.run(CAPPED_SETTING, JSON.stringify(ts), ts);
	}

	/** The rows a query reads, grouped by destination and service. For 90 days: the daily rows, and the buckets of the days not yet there. */
	private read(input: FlowQueryInput, now: number): DbRow[] {
		const start = rangeStart(input.range, now);
		const where: string[] = [];
		const params: unknown[] = [];
		if (input.owners.length > 0) {
			where.push(`owner IN (${input.owners.map(() => "?").join(",")})`);
			params.push(...input.owners);
		}
		if (input.direction !== "both") {
			where.push("direction = ?");
			params.push(input.direction);
		}
		if (input.scopes.length > 0) {
			where.push(`scope IN (${input.scopes.map(() => "?").join(",")})`);
			params.push(...input.scopes);
		}
		if (input.asOrg !== "") {
			where.push("as_org = ?");
			params.push(input.asOrg);
		}
		if (input.country !== "") {
			where.push("country = ?");
			params.push(input.country.toUpperCase());
		}
		const search = input.search.trim();
		if (search !== "") {
			const like = `%${likeEscape(search)}%`;
			// two letters can be a country code ("DE"): the traffic map's group of an address without an organisation is its country
			const country = /^[A-Za-z]{2}$/.test(search);
			where.push(
				`(peer_name LIKE ? ESCAPE '\\' OR peer_ip LIKE ? ESCAPE '\\' OR owner_label LIKE ? ESCAPE '\\' OR as_org LIKE ? ESCAPE '\\' OR CAST(port AS TEXT) LIKE ? ESCAPE '\\'${country ? " OR country = ?" : ""})`,
			);
			params.push(like, like, like, like, like);
			if (country) params.push(search.toUpperCase());
		}
		const extra = where.length > 0 ? ` AND ${where.join(" AND ")}` : "";
		const select = (time: string, collapse: boolean) => {
			// over 90 days an inbound row is only as precise as the daily rows: the service and the scope
			const peerIp = collapse
				? "CASE WHEN direction = 'in' THEN '' ELSE peer_ip END"
				: "peer_ip";
			const peerName = collapse
				? `CASE WHEN direction = 'in' THEN ${SCOPE_LABEL_SQL} ELSE peer_name END`
				: "peer_name";
			return `SELECT owner, max(owner_label) AS owner_label, max(owner_kind) AS owner_kind, direction, ${peerIp} AS peer_ip,
				max(${peerName}) AS peer_name, max(name_source) AS name_source, port, proto, scope, sum(bytes_in) AS bytes_in,
				sum(bytes_out) AS bytes_out, sum(connections) AS connections, min(first_seen) AS first_seen, max(last_seen) AS last_seen,
				max(country) AS country, max(as_org) AS as_org, max(lat) AS lat, max(lon) AS lon, max(lossy) AS lossy
				FROM ${time} ${extra} GROUP BY owner, direction, ${peerIp}, port, proto, scope`;
		};
		if (input.range !== "90d") {
			return this.sql
				.prepare(
					`${select("flow_bucket WHERE bucket >= ?", false)} LIMIT ${MAX_ROWS_READ}`,
				)
				.all(start, ...params) as DbRow[];
		}
		const boundary = Math.ceil((now - BUCKET_RETENTION_MS) / DAY_MS) * DAY_MS;
		const merged = this.sql
			.prepare(
				`SELECT * FROM (${select("flow_daily WHERE day >= ? AND day < ?", true)}
				 UNION ALL ${select("flow_bucket WHERE bucket >= ?", true)}) LIMIT ${MAX_ROWS_READ * 2}`,
			)
			.all(
				startOfDay(start),
				boundary,
				...params,
				boundary,
				...params,
			) as DbRow[];
		// the same destination can be in both halves: add them up
		const by = new Map<string, DbRow>();
		for (const r of merged) {
			const k = [
				r.owner,
				r.direction,
				r.peer_ip,
				r.port,
				r.proto,
				r.scope,
			].join("\u0000");
			const have = by.get(k);
			if (!have) by.set(k, { ...r });
			else {
				have.bytes_in += r.bytes_in;
				have.bytes_out += r.bytes_out;
				have.connections += r.connections;
				have.first_seen = Math.min(have.first_seen, r.first_seen);
				have.last_seen = Math.max(have.last_seen, r.last_seen);
				have.lossy = Math.max(have.lossy, r.lossy);
				have.country ??= r.country;
				have.as_org ??= r.as_org;
				have.lat ??= r.lat;
				have.lon ??= r.lon;
			}
		}
		return [...by.values()];
	}

	query(input: FlowQueryInput, now: number): FlowQueryResult {
		const newKeys = this.seen.newKeys(now);
		const raw = this.read(input, now);
		const rows: FlowRow[] = raw.map((r) => {
			const isNew =
				r.direction === "out" &&
				(newKeys.has(`${r.owner}\u0000${r.peer_ip}`) ||
					newKeys.has(`${r.owner}\u0000${r.peer_name.toLowerCase()}`));
			return {
				owner: r.owner,
				ownerLabel: r.owner_label,
				ownerKind: r.owner_kind,
				direction: r.direction,
				peerIp: r.peer_ip,
				peerName: r.peer_name,
				nameSource: r.name_source,
				port: r.port,
				proto: r.proto,
				scope: r.scope,
				bytesIn: r.bytes_in,
				bytesOut: r.bytes_out,
				connections: r.connections,
				firstSeen: r.first_seen,
				lastSeen: r.last_seen,
				isNew,
				...(r.country ? { country: r.country } : {}),
				...(r.as_org ? { asOrg: r.as_org } : {}),
				lossy: r.lossy === 1,
			};
		});
		const placed = new Map<
			string,
			{ lat: number | null; lon: number | null }
		>();
		for (const r of raw) {
			if (r.lat !== null && r.lon !== null)
				placed.set(r.peer_ip, { lat: r.lat, lon: r.lon });
		}

		const { by, dir } = input.sort;
		const sign = dir === "asc" ? 1 : -1;
		const key = (r: FlowRow): string | number | boolean =>
			r[by] ?? (typeof r[by] === "number" ? 0 : "");
		rows.sort((a, b) => {
			const x = key(a);
			const y = key(b);
			const c =
				typeof x === "string" && typeof y === "string"
					? x.localeCompare(y)
					: Number(x) - Number(y);
			return (
				c * sign ||
				b.bytesIn + b.bytesOut - (a.bytesIn + a.bytesOut) ||
				a.owner.localeCompare(b.owner) ||
				a.peerIp.localeCompare(b.peerIp)
			);
		});

		const start = rangeStart(input.range, now);
		const kpis = {
			bytesIn: rows.reduce((n, r) => n + r.bytesIn, 0),
			bytesOut: rows.reduce((n, r) => n + r.bytesOut, 0),
			destinations: new Set(
				rows
					.filter((r) => r.peerIp !== "" && !isOtherPeer(r.peerIp))
					.map((r) => r.peerIp),
			).size,
			newToday: this.seen.countToday(now),
			lossyWindows: this.lossyBuckets(input.range, start, now),
		};
		const cappedBefore = this.cappedBefore();
		return {
			rows: rows.slice(
				input.page * input.pageSize,
				(input.page + 1) * input.pageSize,
			),
			total: rows.length,
			kpis,
			globe: globeOf(rows, placed),
			diagram: diagramOf(rows),
			capped: cappedBefore !== null && start < cappedBefore,
		};
	}

	/**
	 * The owners that moved bytes in the range, the biggest first (at most 500): one grouped read of the table, for the
	 * pickers of the tab, which would otherwise run the whole query with its globe and diagram just to read the owner column.
	 */
	owners(range: FlowQueryInput["range"], now: number): FlowOwner[] {
		const start = rangeStart(range, now);
		const cols =
			"owner, max(owner_label) AS label, sum(bytes_in + bytes_out) AS bytes";
		let rows: { owner: string; label: string; bytes: number }[];
		if (range !== "90d") {
			rows = this.sql
				.prepare(
					`SELECT ${cols} FROM flow_bucket WHERE bucket >= ? GROUP BY owner`,
				)
				.all(start) as typeof rows;
		} else {
			const boundary = Math.ceil((now - BUCKET_RETENTION_MS) / DAY_MS) * DAY_MS;
			rows = this.sql
				.prepare(
					`SELECT owner, max(label) AS label, sum(bytes) AS bytes FROM (
						SELECT ${cols} FROM flow_daily WHERE day >= ? AND day < ? GROUP BY owner
						UNION ALL SELECT ${cols} FROM flow_bucket WHERE bucket >= ? GROUP BY owner) GROUP BY owner`,
				)
				.all(startOfDay(start), boundary, boundary) as typeof rows;
		}
		return rows
			.filter((r) => r.bytes > 0)
			.sort((a, b) => b.bytes - a.bytes)
			.slice(0, 500)
			.map((r) => ({
				owner: r.owner as FlowOwner["owner"],
				label: r.label,
				bytes: r.bytes,
			}));
	}

	/**
	 * The history of one row of the table: bytes per five minutes (a day for 90 days). The row is named by its key; over 90 days an
	 * inbound row is only a service and a scope (the daily rows keep no address), so the address is not part of its key there.
	 */
	series(input: FlowSeriesInput, now: number): FlowSeries {
		const start = now - rangeMs(input.range);
		const wide = input.range === "90d";
		const byService = wide && input.direction === "in";
		const key = byService
			? "owner = @owner AND direction = 'in' AND port = @port AND proto = @proto AND scope = @scope"
			: "owner = @owner AND direction = @direction AND peer_ip = @peerIp AND port = @port AND proto = @proto AND scope = @scope";
		const bind = {
			owner: input.owner,
			direction: input.direction,
			peerIp: input.peerIp,
			port: input.port,
			proto: input.proto,
			scope: input.scope,
		};
		if (!wide) {
			const points = this.sql
				.prepare(
					`SELECT bucket AS t, sum(bytes_in) AS bytesIn, sum(bytes_out) AS bytesOut FROM flow_bucket
					 WHERE bucket >= @start AND ${key} GROUP BY bucket ORDER BY bucket LIMIT 3000`,
				)
				.all({ ...bind, start }) as FlowSeries["points"];
			return { stepMs: BUCKET_MS, points };
		}
		const boundary = Math.ceil((now - BUCKET_RETENTION_MS) / DAY_MS) * DAY_MS;
		const points = this.sql
			.prepare(
				`SELECT t, sum(bytesIn) AS bytesIn, sum(bytesOut) AS bytesOut FROM (
					SELECT day AS t, bytes_in AS bytesIn, bytes_out AS bytesOut FROM flow_daily
						WHERE day >= @start AND day < @boundary AND ${key}
					UNION ALL
					SELECT (bucket / ${DAY_MS}) * ${DAY_MS} AS t, bytes_in AS bytesIn, bytes_out AS bytesOut FROM flow_bucket
						WHERE bucket >= @boundary AND ${key}
				) GROUP BY t ORDER BY t LIMIT 3000`,
			)
			.all({
				...bind,
				start: startOfDay(start),
				boundary,
			}) as FlowSeries["points"];
		return { stepMs: DAY_MS, points };
	}

	private lossyBuckets(
		range: FlowQueryInput["range"],
		start: number,
		now: number,
	): number {
		const inBuckets = this.sql
			.prepare(
				"SELECT count(DISTINCT bucket) FROM flow_bucket WHERE lossy = 1 AND bucket >= ?",
			)
			.pluck()
			.get(start) as number;
		if (range !== "90d") return inBuckets;
		const boundary = Math.ceil((now - BUCKET_RETENTION_MS) / DAY_MS) * DAY_MS;
		const days = this.sql
			.prepare(
				"SELECT count(DISTINCT day) FROM flow_daily WHERE lossy = 1 AND day >= ? AND day < ?",
			)
			.pluck()
			.get(startOfDay(start), boundary) as number;
		return inBuckets + days;
	}
}

/** The destinations that can sit on the globe: one point per address, the arcs from the owners that talk to it. */
function globeOf(
	rows: FlowRow[],
	placed: Map<string, { lat: number | null; lon: number | null }>,
): FlowQueryResult["globe"] {
	const byIp = new Map<string, { point: FlowGlobePoint; top: number }>();
	const arcs = new Map<string, FlowGlobeArc>();
	for (const r of rows) {
		if (r.scope !== "internet" || r.peerIp === "" || isOtherPeer(r.peerIp))
			continue;
		let entry = byIp.get(r.peerIp);
		if (!entry) {
			const at = placed.get(r.peerIp);
			entry = {
				top: -1,
				point: {
					id: r.peerIp,
					label: r.peerName || r.peerIp,
					nameSource: r.nameSource,
					ip: r.peerIp,
					port: r.port,
					country: r.country ?? null,
					asOrg: r.asOrg ?? null,
					lat: at?.lat ?? null,
					lon: at?.lon ?? null,
					scope: r.scope,
					owners: [],
					bytesIn: 0,
					bytesOut: 0,
					isNew: false,
				},
			};
			byIp.set(r.peerIp, entry);
		}
		const p = entry.point;
		const total = r.bytesIn + r.bytesOut;
		if (total > entry.top) {
			entry.top = total;
			p.port = r.port;
			p.label = r.peerName || r.peerIp;
			p.nameSource = r.nameSource;
		}
		p.country ??= r.country ?? null;
		p.asOrg ??= r.asOrg ?? null;
		if (!p.owners.includes(r.owner) && p.owners.length < 50)
			p.owners.push(r.owner);
		p.bytesIn += r.bytesIn;
		p.bytesOut += r.bytesOut;
		p.isNew ||= r.isNew;
		const arcKey = `${r.peerIp}\u0000${r.direction}`;
		const arc = arcs.get(arcKey);
		if (arc) arc.bytes += total;
		else
			arcs.set(arcKey, {
				point: r.peerIp,
				direction: r.direction,
				bytes: total,
			});
	}
	const points = [...byIp.values()]
		.map((e) => e.point)
		.sort((a, b) => b.bytesIn + b.bytesOut - (a.bytesIn + a.bytesOut))
		.slice(0, MAX_GLOBE_POINTS);
	const keep = new Set(points.map((p) => p.id));
	return { points, arcs: [...arcs.values()].filter((a) => keep.has(a.point)) };
}

/** Three columns: who came in (by scope), the owners, and where they went (by AS organisation or country, the LAN, the tailnet, the tunnel). */
function diagramOf(rows: FlowRow[]): FlowQueryResult["diagram"] {
	const nodes = new Map<string, FlowDiagramNode>();
	const links = new Map<string, FlowDiagramLink>();
	const node = (n: FlowDiagramNode) => {
		const have = nodes.get(n.id);
		if (have) have.bytes += n.bytes;
		else nodes.set(n.id, { ...n });
	};
	const link = (source: string, target: string, bytes: number) => {
		const k = `${source}\u0000${target}`;
		const have = links.get(k);
		if (have) have.bytes += bytes;
		else links.set(k, { source, target, bytes });
	};
	const groups = new Map<string, { node: FlowDiagramNode; rows: FlowRow[] }>();
	for (const r of rows) {
		const bytes = r.bytesIn + r.bytesOut;
		if (bytes <= 0) continue;
		const ownerId = `owner:${r.owner}`;
		node({
			id: ownerId,
			label: r.ownerLabel,
			column: "owner",
			kind: "owner",
			owner: r.owner,
			bytes,
		});
		if (r.direction === "in") {
			const id = `source:${r.scope}`;
			node({
				id,
				label: SCOPE_LABEL[r.scope],
				column: "source",
				kind: kindOf(r.scope),
				bytes,
			});
			link(id, ownerId, bytes);
			continue;
		}
		const label =
			r.scope === "internet"
				? (r.asOrg ?? r.country ?? "Other internet")
				: SCOPE_LABEL[r.scope];
		const id = `group:${r.scope}:${label}`;
		let g = groups.get(id);
		if (!g) {
			const by =
				r.scope !== "internet"
					? undefined
					: r.asOrg
						? ("asOrg" as const)
						: r.country
							? ("country" as const)
							: undefined;
			g = {
				node: {
					id,
					label,
					column: "group",
					kind: kindOf(r.scope),
					...(by ? { by } : {}),
					bytes: 0,
				},
				rows: [],
			};
			groups.set(id, g);
		}
		g.node.bytes += bytes;
		g.rows.push(r);
		link(ownerId, id, bytes);
	}
	// the groups beyond the biggest few are one "Other destinations" node
	const ordered = [...groups.values()].sort(
		(a, b) => b.node.bytes - a.node.bytes,
	);
	for (const [i, g] of ordered.entries()) {
		if (i < MAX_GROUP_NODES) nodes.set(g.node.id, g.node);
		else {
			const other: FlowDiagramNode = {
				id: "group:other",
				label: "Other destinations",
				column: "group",
				kind: "other",
				bytes: g.node.bytes,
			};
			node(other);
			for (const [k, l] of [...links]) {
				if (l.target !== g.node.id) continue;
				links.delete(k);
				link(l.source, other.id, l.bytes);
			}
		}
	}
	return { nodes: [...nodes.values()], links: [...links.values()] };
}

function kindOf(scope: FlowScope): FlowDiagramNode["kind"] {
	if (
		scope === "internet" ||
		scope === "lan" ||
		scope === "tailscale" ||
		scope === "tunnel"
	)
		return scope;
	return "other";
}
