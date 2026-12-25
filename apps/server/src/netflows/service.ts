import {
	type AttentionItem,
	FLOW_SOCKETS,
	type FlowLive,
	type FlowOwner,
	type FlowQueryInput,
	type FlowQueryResult,
	type FlowRow,
	type FlowScope,
	type FlowSeries,
	type FlowSeriesInput,
	type FlowTickerItem,
	type NameSource,
	NeoError,
	type NetflowsStatus,
	type NewDestination,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { inCidr } from "../stacks/ipam.js";
import {
	type Attribution,
	type AttributionContext,
	attribute,
	type ContainerRecordLike,
	type MachineLike,
	type OwnerDirectory,
} from "./attribute.js";
import type { GeoIp } from "./geoip.js";
import type { AggMessage, AggRow, TickItem } from "./ipc.js";
import type { NameMap } from "./names.js";
import { inPrefix } from "./scope.js";
import { LEARNING_MS, seenKey } from "./seen.js";
import type { FlowSample, FlowStore, SeenObservation } from "./store.js";
import type { Supervisor } from "./supervisor.js";

// The Network tab's service (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.8 and 3.9). It owns the switch
// ("Turn on" starts the parser child through the supervisor and begins the 24 hour learning period; "Turn off" stops it and so
// closes the sockets, and the capture units end with them), turns what the child reports into stored, named, placed,
// attributed rows, and answers the router. What the child says is untrusted: it passed the schemas of the supervisor, and
// everything here treats a name as display text.

const ENABLED_KEY = "netflows.enabled";
const LEARNING_KEY = "netflows.learningUntil";
const GEOIP_TRIED_KEY = "netflows.geoipTriedAt";
const SYNC_EVERY_MS = 30_000;
const MAINTAIN_EVERY_MS = 3_600_000;
const GEOIP_CHECK_EVERY_MS = 6 * 3_600_000;
const GEOIP_TRY_EVERY_MS = 24 * 3_600_000;
/** A database older than this is replaced (DB-IP publishes monthly). */
const GEOIP_MAX_AGE_MS = 35 * 86_400_000;
const LIVE_EVERY_MS = 2_000;
const LIVE_WINDOW_MS = 60_000;
const MAX_RECENT_SAMPLES = 20_000;
const MAX_TICKER = 200;
const MAX_LIVE_TICKER = 50;
const MAX_LOSSY_KEPT = 20;
const NEW_SCOPES: ReadonlySet<FlowScope> = new Set([
	"internet",
	"lan",
	"tailscale",
]);

/** What neo already knows about the host's owners; the wiring reads it from Docker, libvirt, Tailscale and the gateway. */
export interface NetflowsInputs {
	containers(): Promise<ContainerRecordLike[]>;
	machines(): Promise<MachineLike[]>;
	/** The CIDRs of Docker's networks. */
	dockerSubnets(): Promise<string[]>;
	/** Tailnet peers by address. */
	tailscalePeers(): Promise<Map<string, string>>;
	/** The gateway's routes by upstream `ip:port`. */
	routeHosts(): Map<string, string[]>;
	/** The addresses of this host: its interfaces, the Docker gateways, the tailnet address. */
	hostIps(): Set<string>;
	/** The networks of the host's interfaces as `address/length`: a global IPv6 address inside one is a LAN device. */
	lanCidrs?(): string[];
	tunnelPort(): number;
}

/** Reads of the kernel and the file system for the prerequisites. */
export interface NetflowsProbe {
	/** The text of a file, or null. */
	read(path: string): string | null;
	exists(path: string): boolean;
}

export interface NetflowsDeps {
	db: Db;
	clock: () => number;
	store: FlowStore;
	geoip: GeoIp;
	names: NameMap;
	dir: OwnerDirectory;
	supervisor: Supervisor;
	inputs: NetflowsInputs;
	probe: NetflowsProbe;
	/** Starts the `geoip.update` job; without it "Update now" is not available. */
	startGeoipUpdate?: () => Promise<{ id: string }>;
	/** Ask for the update by itself when the databases are missing or a month old (default true). */
	autoGeoip?: boolean;
	/** How long the learning period after "Turn on" runs, ms (default a day; the e2e shortens it with `NEO_NETFLOWS_LEARNING_MS`). */
	learningMs?: number;
	timers?: Timers;
	onError: (error: unknown) => void;
}

const PROC = {
	brNetfilter: "/proc/sys/net/bridge/bridge-nf-call-iptables",
	acct: "/proc/sys/net/netfilter/nf_conntrack_acct",
	timestamp: "/proc/sys/net/netfilter/nf_conntrack_timestamp",
} as const;
const PACKAGE_FILES = [
	["/usr/sbin/conntrack", "/sbin/conntrack", "/usr/bin/conntrack"],
	["/usr/bin/tcpdump", "/usr/sbin/tcpdump", "/bin/tcpdump"],
] as const;

type TickerEntry = FlowTickerItem & { seq: number };

export class NetflowsService {
	private running = false;
	private stops: (() => void)[] = [];
	private upkeepStop: (() => void) | null = null;
	private readonly recent: { ts: number; s: FlowSample }[] = [];
	private readonly ticker: TickerEntry[] = [];
	private tickSeq = 0;
	private readonly lossy: { from: number; to: number }[] = [];
	private readonly subscribers = new Set<{
		cb: (live: FlowLive) => void;
		cursor: number;
	}>();
	private liveTimer: unknown = null;
	private learningUntilCache: number | null = null;
	private hostIps = new Set<string>();
	private lanCidrs: string[] = [];
	private tailscale = new Map<string, string>();
	private routeHosts = new Map<string, string[]>();
	private macsByMachine = new Map<string, { at: number; macs: string[] }>();
	private geoipJob: Promise<unknown> | null = null;
	private readonly timers: Timers;

	constructor(private readonly d: NetflowsDeps) {
		this.timers = d.timers ?? {
			setTimeout: (cb, ms) => {
				const t = setTimeout(cb, ms);
				t.unref?.();
				return t;
			},
			clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
		};
		this.learningUntilCache = this.readNumber(LEARNING_KEY);
		d.supervisor.onAggregate((m) => this.guard(() => this.ingest(m)));
		d.supervisor.onObservation((m) =>
			this.guard(() => {
				if (m.t === "mac") d.dir.observeMac(m.ip, m.mac, d.clock());
				else
					d.names.observe({
						ip: m.ip,
						name: m.name,
						source: m.source,
						ttlS: m.ttl,
						queriedBy: m.queriedBy,
					});
			}),
		);
		d.supervisor.onTick((item) => this.guard(() => this.tick(item)));
		d.supervisor.onLossy((from, to) => {
			this.lossy.push({ from, to });
			if (this.lossy.length > MAX_LOSSY_KEPT) this.lossy.shift();
		});
	}

	/** The `Seen` of the store needs to know whether the learning period still runs. */
	learningUntil(): number | null {
		const until = this.learningUntilCache;
		return until !== null && until > this.d.clock() ? until : null;
	}

	// ---- life ----

	/** Starts the capture when it was on before (the app's `onReady`). The upkeep runs whether it was on or not. */
	start(): void {
		this.startUpkeep();
		if (this.isEnabled()) void this.run();
	}

	stop(): void {
		this.halt();
		this.stopUpkeep();
	}

	isEnabled(): boolean {
		return this.readSetting(ENABLED_KEY) === true;
	}

	async enable(): Promise<NetflowsStatus> {
		const now = this.d.clock();
		this.startUpkeep();
		if (!this.isEnabled()) {
			this.writeSetting(ENABLED_KEY, true, now);
			// everything seen in the next day is learned: no badges, no alerts
			this.learningUntilCache = now + (this.d.learningMs ?? LEARNING_MS);
			this.writeSetting(LEARNING_KEY, this.learningUntilCache, now);
		}
		await this.run();
		return this.status();
	}

	disable(): NetflowsStatus {
		this.writeSetting(ENABLED_KEY, false, this.d.clock());
		this.halt();
		// the upkeep runs once now and goes on while the feature is off (I2); the day that is open now is rolled up by a later
		// hourly run, once its buckets are older than 24 hours
		if (this.upkeepStop) this.maintain();
		else this.startUpkeep();
		return this.status();
	}

	private async run(): Promise<void> {
		if (this.running) return;
		this.running = true;
		this.d.supervisor.start();
		await this.sync().catch((e) => this.d.onError(e));
		if (!this.running) return;
		this.stops.push(this.loop(SYNC_EVERY_MS, () => this.sync()));
		this.stops.push(this.loop(GEOIP_CHECK_EVERY_MS, () => this.geoipCheck()));
		void this.geoipCheck().catch((e) => this.d.onError(e));
	}

	/**
	 * The hourly retention and roll-up. It belongs to the stored history, not to the capture: what is stored ages out whether
	 * the feature is on or off (spec 4: inbound detail is gone after 7 days), and a day that was open at "Turn off" is rolled
	 * up before its buckets are pruned.
	 */
	private startUpkeep(): void {
		if (this.upkeepStop) return;
		const stop = this.loop(MAINTAIN_EVERY_MS, () => this.maintain());
		this.upkeepStop = stop;
		this.maintain();
	}

	private stopUpkeep(): void {
		this.upkeepStop?.();
		this.upkeepStop = null;
	}

	private halt(): void {
		this.running = false;
		for (const stop of this.stops.splice(0)) stop();
		this.d.supervisor.stop();
	}

	/** Runs `fn` every `ms` (the next run is armed when the last one is done). Returns the way to stop it. */
	private loop(ms: number, fn: () => unknown): () => void {
		let handle: unknown = null;
		let stopped = false;
		const arm = () => {
			handle = this.timers.setTimeout(() => {
				if (stopped) return;
				Promise.resolve()
					.then(fn)
					.catch((e) => this.d.onError(e))
					.finally(() => {
						if (!stopped) arm();
					});
			}, ms);
		};
		arm();
		return () => {
			stopped = true;
			if (handle !== null) this.timers.clearTimeout(handle);
		};
	}

	private guard(fn: () => void): void {
		try {
			fn();
		} catch (error) {
			this.d.onError(error);
		}
	}

	// ---- what neo knows about the owners ----

	private async sync(): Promise<void> {
		const now = this.d.clock();
		const [containers, machines, subnets, peers] = await Promise.all([
			this.d.inputs.containers().catch(() => null),
			this.d.inputs.machines().catch(() => null),
			this.d.inputs.dockerSubnets().catch(() => null),
			this.d.inputs.tailscalePeers().catch(() => null),
		]);
		if (containers) this.d.dir.syncContainers(containers, now);
		if (machines) this.d.dir.syncMachines(machines);
		if (subnets)
			this.d.dir.setDockerSubnets(
				subnets.map((cidr) => (ip: string) => inCidrSafe(ip, cidr)),
			);
		if (peers) this.tailscale = peers;
		this.hostIps = this.d.inputs.hostIps();
		this.lanCidrs = this.d.inputs.lanCidrs?.() ?? [];
		this.routeHosts = this.d.inputs.routeHosts();
	}

	private context(): AttributionContext {
		return {
			dir: this.d.dir,
			isHostIp: (ip) => this.hostIps.has(ip),
			isLanIp: (ip) => this.lanCidrs.some((c) => inPrefix(ip, c)),
			tailscalePeers: this.tailscale,
			routeHosts: this.routeHosts,
			tunnelPort: this.d.inputs.tunnelPort(),
		};
	}

	// ---- from the child to the store ----

	private ingest(m: AggMessage): void {
		const ts = m.window;
		const ctx = this.context();
		const samples: FlowSample[] = [];
		const observations: SeenObservation[] = [];
		for (const row of m.rows)
			for (const a of attribute(row, ts, ctx))
				samples.push(this.sampleOf(a, ts, m.lossy, observations));
		if (samples.length === 0) return;
		// one transaction for the window: the buckets and the destinations the owners were seen to contact
		this.d.store.write(samples, observations);
		for (const s of samples) this.recent.push({ ts, s });
		if (this.recent.length > MAX_RECENT_SAMPLES)
			this.recent.splice(0, this.recent.length - MAX_RECENT_SAMPLES);
	}

	private sampleOf(
		a: Attribution,
		ts: number,
		lossy: boolean,
		observations: SeenObservation[],
	): FlowSample {
		let peerName = a.peerIp;
		let nameSource: NameSource = "ip";
		let verified = false;
		if (a.localName) {
			peerName = a.localName.name;
			nameSource = a.localName.source;
		} else {
			const choice = this.d.names.lookup(
				a.peerIp,
				a.sourceIps,
				a.direction === "out",
			);
			peerName = choice.name;
			nameSource = choice.source;
			verified = choice.verifiedForOwner;
		}
		if (a.direction === "out" && NEW_SCOPES.has(a.scope)) {
			const key = seenKey(
				{ name: peerName, verifiedForOwner: verified },
				a.peerIp,
			);
			observations.push({
				owner: a.owner,
				key: key.key,
				basis: key.basis,
				ts,
			});
		}
		const place = a.scope === "internet" ? this.d.geoip.lookup(a.peerIp) : null;
		return {
			ts,
			owner: a.owner,
			ownerLabel: a.label,
			ownerKind: a.kind,
			direction: a.direction,
			peerIp: a.peerIp,
			peerName,
			nameSource,
			port: a.port,
			proto: a.proto,
			scope: a.scope,
			bytesIn: a.bytesIn,
			bytesOut: a.bytesOut,
			connections: a.connections,
			country: place?.country ?? null,
			asOrg: place?.asOrg ?? null,
			lat: place?.lat ?? null,
			lon: place?.lon ?? null,
			lossy,
		};
	}

	private tick(item: TickItem): void {
		const row: AggRow = {
			proto: item.proto,
			src: item.src,
			dst: item.dst,
			dport: item.dport,
			rsrc: item.rsrc,
			rdst: item.rdst,
			mark: item.mark,
			bytesOrig: 0,
			bytesReply: 0,
			flows: 1,
			firstTs: item.ts,
			lastTs: item.ts,
		};
		for (const a of attribute(row, item.ts, this.context())) {
			const name =
				a.localName?.name ??
				this.d.names.lookup(a.peerIp, a.sourceIps, a.direction === "out").name;
			this.ticker.push({
				seq: ++this.tickSeq,
				ts: Math.round(item.ts),
				event: item.event,
				owner: a.owner,
				ownerLabel: a.label,
				direction: a.direction,
				peerIp: a.peerIp,
				peerName: name,
				port: a.port,
				proto: a.proto,
				scope: a.scope,
			});
		}
		if (this.ticker.length > MAX_TICKER)
			this.ticker.splice(0, this.ticker.length - MAX_TICKER);
	}

	// ---- upkeep ----

	private maintain(): void {
		const now = this.d.clock();
		this.guard(() => {
			this.d.store.rollup(now);
			this.d.store.prune(now);
		});
	}

	/** Once the databases are missing or a month old, asks for the update (at most once a day). */
	private async geoipCheck(): Promise<void> {
		if (!this.d.startGeoipUpdate || !this.running || this.d.autoGeoip === false)
			return;
		const now = this.d.clock();
		const g = this.d.geoip.status();
		const stale = (s: { state: string; builtAt?: number }) =>
			s.state === "missing" ||
			(s.builtAt !== undefined && now - s.builtAt > GEOIP_MAX_AGE_MS);
		if (!stale(g.country) && !stale(g.asn)) return;
		const tried = this.readNumber(GEOIP_TRIED_KEY);
		if (tried !== null && now - tried < GEOIP_TRY_EVERY_MS) return;
		this.writeSetting(GEOIP_TRIED_KEY, now, now);
		await this.d.startGeoipUpdate();
	}

	// ---- the API ----

	/** Addresses with the MAC that ARP or neighbour discovery showed at or after `sinceMs` (the Network app's device list). */
	recentMacs(sinceMs: number): { ip: string; mac: string; at: number }[] {
		return this.d.dir.macsSince(sinceMs);
	}

	status(): NetflowsStatus {
		const probe = this.d.probe;
		const geo = this.d.geoip.status();
		const counters = this.d.supervisor.counters();
		const sources = this.d.supervisor.sourceStates();
		return {
			enabled: this.isEnabled(),
			learningUntil: this.isEnabled() ? this.learningUntil() : null,
			sources,
			prereq: {
				brNetfilter: probe.read(PROC.brNetfilter)?.trim() === "1",
				acct: probe.read(PROC.acct)?.trim() === "1",
				timestamp: probe.read(PROC.timestamp)?.trim() === "1",
				packages: PACKAGE_FILES.every((paths) =>
					paths.some((p) => probe.exists(p)),
				),
				units: Object.values(FLOW_SOCKETS).every((p) => probe.exists(p)),
			},
			geoip: {
				country: geo.country.state,
				asn: {
					state: geo.asn.state,
					...(geo.asn.builtAt !== undefined
						? { builtAt: geo.asn.builtAt }
						: {}),
				},
			},
			lastLossy: [...this.lossy].reverse(),
			counters: {
				parseErrors: counters.parseErrors,
				dropped: counters.dropped,
				unmatchedDns: counters.unmatchedDns,
			},
		};
	}

	/** The history behind one row of the table. */
	series(input: FlowSeriesInput): FlowSeries {
		return this.d.store.series(input, this.d.clock());
	}

	query(input: FlowQueryInput): FlowQueryResult {
		return this.d.store.query(input, this.d.clock());
	}

	/** The owners with traffic in a range (the pickers of the tab). */
	owners(range: FlowQueryInput["range"]): FlowOwner[] {
		return this.d.store.owners(range, this.d.clock());
	}

	newDestinations(): NewDestination[] {
		const now = this.d.clock();
		return this.d.store.seen.list(now, (o) => this.d.store.labelOf(o));
	}

	alerts(): string[] {
		return this.d.store.seen.alertOwners();
	}

	setAlert(owner: string, on: boolean): void {
		this.d.store.seen.setAlert(owner, on, this.d.clock());
	}

	dismissNew(owner: string, key: string): void {
		this.d.store.seen.dismiss(owner, key);
	}

	deleteHistory(): void {
		this.d.store.deleteAll();
		this.recent.length = 0;
	}

	async geoipUpdate(): Promise<{ id: string }> {
		if (!this.d.startGeoipUpdate)
			throw new NeoError("UNAVAILABLE", "The database update is not available");
		return this.d.startGeoipUpdate();
	}

	/** Home's list: one item per owner with "Tell me" on that has new destinations waiting. */
	attention(): AttentionItem[] {
		if (!this.isEnabled()) return [];
		const now = this.d.clock();
		const pending = this.d.store.seen.pendingByOwner(now);
		if (pending.size === 0) return [];
		const waiting = this.d.store.seen
			.list(now)
			.filter((n) => !n.dismissed && pending.has(n.owner));
		const items: AttentionItem[] = [];
		for (const [owner, count] of pending) {
			const label = this.d.store.labelOf(owner);
			const keys = waiting.filter((n) => n.owner === owner).map((n) => n.key);
			const shown = keys.slice(0, 3).join(", ");
			items.push({
				id: `netflows-new:${owner}`,
				level: "warn",
				title: `${label} contacted ${count} new destination${count === 1 ? "" : "s"}`,
				detail: `${shown}${keys.length > 3 ? ", ..." : ""}`.slice(0, 500),
				href: "/network/traffic",
			});
		}
		return items;
	}

	// ---- live ----

	/** Sends a message now and then every two seconds, while anyone is subscribed. Returns the way to stop. */
	live(cb: (live: FlowLive) => void): () => void {
		// the first message carries the last 30 ticker items and the snapshot, without waiting for the timer
		const first = this.ticker.at(-30);
		const sub = { cb, cursor: first ? first.seq - 1 : this.tickSeq };
		this.subscribers.add(sub);
		this.guard(() => this.emit(sub));
		if (this.liveTimer === null) this.armLive();
		return () => {
			this.subscribers.delete(sub);
			if (this.subscribers.size === 0 && this.liveTimer !== null) {
				this.timers.clearTimeout(this.liveTimer);
				this.liveTimer = null;
			}
		};
	}

	private armLive(): void {
		this.liveTimer = this.timers.setTimeout(() => {
			this.liveTimer = null;
			for (const sub of this.subscribers) this.guard(() => this.emit(sub));
			if (this.subscribers.size > 0) this.armLive();
		}, LIVE_EVERY_MS);
	}

	private emit(sub: { cb: (live: FlowLive) => void; cursor: number }): void {
		const now = this.d.clock();
		const fresh = this.ticker.filter((t) => t.seq > sub.cursor);
		sub.cursor = this.ticker.at(-1)?.seq ?? sub.cursor;
		while (
			this.recent.length > 0 &&
			(this.recent[0]?.ts ?? 0) < now - LIVE_WINDOW_MS
		)
			this.recent.shift();
		sub.cb({
			at: now,
			ticker: fresh.slice(-MAX_LIVE_TICKER).map(({ seq: _seq, ...t }) => t),
			rows: this.liveRows(now),
			lossy: this.lossy.some((l) => l.to >= now - LIVE_WINDOW_MS),
		});
	}

	private liveRows(now: number): FlowRow[] {
		const newKeys = this.d.store.seen.newKeys(now);
		const by = new Map<string, FlowRow>();
		for (const { s } of this.recent) {
			const k = [s.owner, s.direction, s.peerIp, s.port, s.proto].join(
				"\u0000",
			);
			const have = by.get(k);
			if (have) {
				have.bytesIn += s.bytesIn;
				have.bytesOut += s.bytesOut;
				have.connections += s.connections;
				have.firstSeen = Math.min(have.firstSeen, s.ts);
				have.lastSeen = Math.max(have.lastSeen, s.ts);
				have.lossy ||= s.lossy === true;
				continue;
			}
			by.set(k, {
				owner: s.owner as FlowRow["owner"],
				ownerLabel: s.ownerLabel,
				ownerKind: s.ownerKind,
				direction: s.direction,
				peerIp: s.peerIp,
				peerName: s.peerName,
				nameSource: s.nameSource,
				port: s.port,
				proto: s.proto,
				scope: s.scope,
				bytesIn: s.bytesIn,
				bytesOut: s.bytesOut,
				connections: s.connections,
				firstSeen: s.ts,
				lastSeen: s.ts,
				isNew:
					s.direction === "out" &&
					(newKeys.has(`${s.owner}\u0000${s.peerIp}`) ||
						newKeys.has(`${s.owner}\u0000${s.peerName.toLowerCase()}`)),
				...(s.country ? { country: s.country } : {}),
				...(s.asOrg ? { asOrg: s.asOrg } : {}),
				lossy: s.lossy === true,
			});
		}
		return [...by.values()]
			.sort((a, b) => b.bytesIn + b.bytesOut - (a.bytesIn + a.bytesOut))
			.slice(0, 200);
	}

	// ---- settings ----

	private readSetting(key: string): unknown {
		const v = this.d.db.$client
			.prepare("SELECT value FROM setting WHERE key = ?")
			.pluck()
			.get(key) as string | undefined;
		if (v === undefined) return undefined;
		try {
			return JSON.parse(v);
		} catch {
			return undefined;
		}
	}

	private readNumber(key: string): number | null {
		const v = this.readSetting(key);
		return typeof v === "number" && Number.isFinite(v) ? v : null;
	}

	private writeSetting(key: string, value: unknown, now: number): void {
		this.d.db.$client
			.prepare(
				"INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			)
			.run(key, JSON.stringify(value), now);
	}
}

function inCidrSafe(ip: string, cidr: string): boolean {
	try {
		return inCidr(ip, cidr);
	} catch {
		return false;
	}
}
