import { availableParallelism } from "node:os";
import type {
	ActivityDriver,
	ContainerRecord,
	ContainerStats,
	DomainStats,
	ScopeCounters,
	ScopeSnapshot,
} from "@neo/host";
import type {
	ActivityRow,
	ActivitySnapshot,
	ActivitySources,
	HostSample,
	Machine,
} from "@neo/shared";
import { cpuPctOfHost, cpuPctOfHostNs, perSecond } from "./rates.js";
import { cleanName, ownerOfScope, sameContainerId } from "./scopes.js";

const MAX_ROWS = 600;

/** What the collector reads of a container: a box sends no more than this. */
type CollectorContainer = Pick<
	ContainerRecord,
	"id" | "name" | "stack" | "project" | "service" | "state"
>;
type CollectorMachine = Pick<Machine, "id" | "name" | "state" | "memoryMiB">;

export interface CollectorDeps {
	/** A box serves the scopes only (the rest of the driver is not asked for here). */
	activity: Pick<ActivityDriver, "scopes"> & Partial<ActivityDriver>;
	/** Absent when the Docker feature is off. */
	docker?: {
		containers(options: { all: boolean }): Promise<CollectorContainer[]>;
		stats(): Promise<ContainerStats[]>;
	};
	/** Absent when the machines feature is off. */
	vm?: {
		list(): Promise<CollectorMachine[]>;
		stats(): Promise<DomainStats[]>;
	};
	/** A second box only: why Docker or libvirt are not asked there at all. */
	off?: () => { docker?: string; libvirt?: string };
	/** A second box only: its processor threads, for a round without cgroup numbers. */
	cpuCount?: () => number;
	/** Epoch ms of the round; the readings carry their own times, this is the snapshot's. */
	clock?: () => number;
}

type Numbers = Pick<
	ActivityRow,
	"cpuPct" | "memBytes" | "ioReadBps" | "ioWriteBps" | "netRxBps" | "netTxBps"
>;

const zero = (): Numbers => ({
	cpuPct: 0,
	memBytes: 0,
	ioReadBps: 0,
	ioWriteBps: 0,
	netRxBps: 0,
	netTxBps: 0,
});

interface PrevScope {
	at: number;
	cpuUsec: number;
	ioRead: number;
	ioWrite: number;
}
interface PrevNet {
	at: number;
	rx: number;
	tx: number;
	blkRead: number;
	blkWrite: number;
}

const base = (
	kind: ActivityRow["kind"],
	key: string,
	name: string,
): Omit<ActivityRow, keyof Numbers> => ({
	kind,
	key,
	name: cleanName(name),
	stack: null,
	service: null,
	usedBytes: null,
	totalBytes: null,
	pids: null,
	state: null,
});

const failure = (what: string) => `${what} did not answer.`;

/**
 * One round of reading: cgroup scopes, Docker's records and stats, libvirt's list and stats, turned into rows by owner (VM,
 * container, stack, unit, host). It remembers the previous counters, so a row needs two rounds before it has a rate; a source
 * that fails keeps its rows of the round before and says so in `sources`.
 */
export class ActivityCollector {
	readonly #deps: CollectorDeps;
	readonly #clock: () => number;
	#prevScopes = new Map<string, PrevScope>();
	#prevContainers = new Map<string, PrevNet>();
	#prevVms = new Map<string, DomainStats>();
	#last = new Map<ActivityRow["kind"], ActivityRow[]>();

	constructor(deps: CollectorDeps) {
		this.#deps = deps;
		this.#clock = deps.clock ?? Date.now;
	}

	/** Forgets the counters of the round before: the next round has no rates (a box that was away). */
	reset(): void {
		this.#prevScopes.clear();
		this.#prevContainers.clear();
		this.#prevVms.clear();
		this.#last.clear();
	}

	async collect(host: HostSample | null): Promise<ActivitySnapshot> {
		const at = this.#clock();
		const sources: ActivitySources = {
			cgroups: { ok: false, reason: null },
			docker: { ok: false, reason: null },
			libvirt: { ok: false, reason: null },
		};

		let scopes: ScopeSnapshot | null = null;
		try {
			scopes = await this.#deps.activity.scopes();
			sources.cgroups = { ok: scopes.available, reason: scopes.reason };
		} catch {
			sources.cgroups = {
				ok: false,
				reason: "The cgroup files could not be read.",
			};
		}
		// The cgroup reader failing must not blind the rest: the machine's own count stands in.
		const cpuCount =
			scopes?.cpuCount ?? this.#deps.cpuCount?.() ?? availableParallelism();

		const [dockerData, vmData] = await Promise.all([
			this.#readDocker(sources),
			this.#readVm(sources),
		]);

		const rows: ActivityRow[] = [];
		const nextScopes = new Map<string, PrevScope>();
		const byPath = new Map<string, ScopeCounters>();
		for (const s of scopes?.scopes ?? []) {
			byPath.set(s.path, s);
			nextScopes.set(s.path, {
				at: scopes?.at ?? at,
				cpuUsec: s.cpuUsec,
				ioRead: s.ioReadBytes,
				ioWrite: s.ioWriteBytes,
			});
		}
		/** The cgroup numbers of a scope since the round before; null on first sight. */
		const cgroupRates = (path: string) => {
			const cur = byPath.get(path);
			const prev = this.#prevScopes.get(path);
			if (!cur || !prev || !scopes) return null;
			const seconds = (scopes.at - prev.at) / 1000;
			if (!(seconds > 0)) return null;
			return {
				cpuPct: cpuPctOfHost(cur.cpuUsec - prev.cpuUsec, seconds, cpuCount),
				memBytes: cur.memoryBytes,
				ioReadBps: perSecond(prev.ioRead, cur.ioReadBytes, seconds),
				ioWriteBps: perSecond(prev.ioWrite, cur.ioWriteBytes, seconds),
				limit: cur.memoryLimitBytes,
				pids: cur.pids,
			};
		};

		// ---- containers (and the stacks they add up to) ----
		const containerRows: ActivityRow[] = [];
		const nextContainers = new Map<string, PrevNet>();
		if (dockerData) {
			const statsById = new Map(dockerData.stats.map((s) => [s.id, s]));
			const statFor = (rec: CollectorContainer): ContainerStats | undefined =>
				statsById.get(rec.id) ??
				dockerData.stats.find((s) => sameContainerId(rec.id, s.id));
			const seen = new Set<string>();
			const cgroupOf = new Map<string, string>();
			for (const s of scopes?.scopes ?? []) {
				const owner = ownerOfScope(s.path);
				if (owner?.kind !== "container") continue;
				const rec = dockerData.containers.find((c) =>
					sameContainerId(c.id, owner.id),
				);
				if (rec) cgroupOf.set(rec.id, s.path);
			}
			for (const rec of dockerData.containers) {
				if (rec.state !== "running" || seen.has(rec.name)) continue;
				seen.add(rec.name);
				const stat = statFor(rec);
				const cg = cgroupOf.get(rec.id);
				const cgRates = cg ? cgroupRates(cg) : null;
				const net = this.#netRates(rec.id, stat, at, nextContainers);
				let numbers: Numbers;
				let limit: number | null = null;
				let pids: number | null = null;
				if (cgRates) {
					numbers = {
						cpuPct: cgRates.cpuPct,
						memBytes: cgRates.memBytes,
						ioReadBps: cgRates.ioReadBps,
						ioWriteBps: cgRates.ioWriteBps,
						netRxBps: net?.rxBps ?? 0,
						netTxBps: net?.txBps ?? 0,
					};
					limit = cgRates.limit;
					pids = cgRates.pids;
				} else if ((!sources.cgroups.ok || !cg) && stat && cpuCount > 0) {
					// No cgroups, or none for this container (a custom cgroup parent, a rootless daemon): Docker's own figures
					// (a percent of one core) stand in.
					numbers = {
						cpuPct: Math.min(100, stat.cpuPercent / cpuCount),
						memBytes: stat.memoryBytes,
						ioReadBps: net?.blkReadBps ?? 0,
						ioWriteBps: net?.blkWriteBps ?? 0,
						netRxBps: net?.rxBps ?? 0,
						netTxBps: net?.txBps ?? 0,
					};
					limit = stat.memoryLimitBytes || null;
				} else {
					// first sight of this scope: no rate yet
					continue;
				}
				containerRows.push({
					...base("container", rec.name, rec.name),
					...numbers,
					stack: rec.stack ?? rec.project,
					service: rec.service,
					totalBytes: limit,
					pids,
					state: rec.state,
				});
			}
		} else {
			containerRows.push(...(this.#last.get("container") ?? []));
		}
		// a round without Docker keeps the old counters, so the next good round still has a baseline
		if (dockerData) this.#prevContainers = nextContainers;
		rows.push(...containerRows);
		rows.push(...this.#stackRows(containerRows));

		// ---- VMs ----
		if (vmData) {
			const stats = new Map(vmData.stats.map((s) => [s.uuid, s]));
			const nextVms = new Map<string, DomainStats>();
			// The scope of each domain, found in one pass: a second box says how many machines and scopes there are.
			const scopeOfDomain = new Map<string, string>();
			for (const p of byPath.keys()) {
				const owner = ownerOfScope(p);
				if (owner?.kind === "vm" && !scopeOfDomain.has(owner.domain))
					scopeOfDomain.set(owner.domain, p);
			}
			for (const m of vmData.machines) {
				if (m.state !== "running") continue;
				const domain = stats.get(m.id);
				if (domain) nextVms.set(m.id, domain);
				const prevDomain = this.#prevVms.get(m.id);
				const path = scopeOfDomain.get(m.name);
				const cg = path ? cgroupRates(path) : null;
				const seconds =
					domain && prevDomain ? (domain.at - prevDomain.at) / 1000 : 0;
				const guest =
					domain && prevDomain && seconds > 0
						? {
								ioReadBps: perSecond(
									prevDomain.blockRdBytes,
									domain.blockRdBytes,
									seconds,
								),
								ioWriteBps: perSecond(
									prevDomain.blockWrBytes,
									domain.blockWrBytes,
									seconds,
								),
								netRxBps: perSecond(
									prevDomain.netRxBytes,
									domain.netRxBytes,
									seconds,
								),
								netTxBps: perSecond(
									prevDomain.netTxBytes,
									domain.netTxBytes,
									seconds,
								),
								cpuPct: cpuPctOfHostNs(
									domain.cpuTimeNs - prevDomain.cpuTimeNs,
									seconds,
									cpuCount,
								),
							}
						: null;
				const balloon =
					domain &&
					domain.balloonAvailableKiB !== null &&
					domain.balloonUnusedKiB !== null
						? Math.max(
								0,
								(domain.balloonAvailableKiB - domain.balloonUnusedKiB) * 1024,
							)
						: null;
				if (!cg && !guest) continue;
				rows.push({
					...base("vm", m.id, m.name),
					cpuPct: cg?.cpuPct ?? guest?.cpuPct ?? 0,
					memBytes: cg?.memBytes ?? balloon ?? 0,
					ioReadBps: guest?.ioReadBps ?? cg?.ioReadBps ?? 0,
					ioWriteBps: guest?.ioWriteBps ?? cg?.ioWriteBps ?? 0,
					netRxBps: guest?.netRxBps ?? 0,
					netTxBps: guest?.netTxBps ?? 0,
					totalBytes: m.memoryMiB * 1024 * 1024,
					pids: cg?.pids ?? null,
					state: m.state,
				});
			}
			this.#prevVms = nextVms;
		} else {
			rows.push(...(this.#last.get("vm") ?? []));
		}

		// ---- systemd units ----
		for (const s of scopes?.scopes ?? []) {
			const owner = ownerOfScope(s.path);
			if (owner?.kind !== "unit") continue;
			const cg = cgroupRates(s.path);
			if (!cg) continue;
			rows.push({
				...base("unit", owner.name, owner.name),
				cpuPct: cg.cpuPct,
				memBytes: cg.memBytes,
				ioReadBps: cg.ioReadBps,
				ioWriteBps: cg.ioWriteBps,
				netRxBps: 0,
				netTxBps: 0,
				pids: cg.pids,
			});
		}

		// ---- the host ----
		if (host) {
			rows.push({
				...base("host", "host", "Host"),
				cpuPct: Math.min(100, Math.max(0, host.cpuPercent)),
				memBytes: host.memory.used,
				ioReadBps: host.disk.readBps,
				ioWriteBps: host.disk.writeBps,
				netRxBps: host.network.reduce((n, i) => n + i.rxBps, 0),
				netTxBps: host.network.reduce((n, i) => n + i.txBps, 0),
				totalBytes: host.memory.total,
				usedBytes: host.memory.used,
			});
		}

		this.#prevScopes = nextScopes;
		this.#remember(rows);
		return {
			at,
			hostCpuCount: cpuCount,
			memTotalBytes: scopes?.memTotalBytes ?? host?.memory.total ?? 0,
			sources,
			rows: rows.slice(0, MAX_ROWS),
		};
	}

	#remember(rows: ActivityRow[]): void {
		const next = new Map<ActivityRow["kind"], ActivityRow[]>();
		for (const row of rows) {
			const list = next.get(row.kind) ?? [];
			list.push(row);
			next.set(row.kind, list);
		}
		this.#last = next;
	}

	#netRates(
		id: string,
		stat: ContainerStats | undefined,
		at: number,
		next: Map<string, PrevNet>,
	): {
		rxBps: number;
		txBps: number;
		blkReadBps: number;
		blkWriteBps: number;
	} | null {
		if (!stat || stat.netRxBytes === undefined) return null;
		const cur: PrevNet = {
			at: stat.at || at,
			rx: stat.netRxBytes,
			tx: stat.netTxBytes ?? 0,
			blkRead: stat.blockReadBytes ?? 0,
			blkWrite: stat.blockWriteBytes ?? 0,
		};
		next.set(id, cur);
		const prev = this.#prevContainers.get(id);
		if (!prev) return null;
		const seconds = (cur.at - prev.at) / 1000;
		return {
			rxBps: perSecond(prev.rx, cur.rx, seconds),
			txBps: perSecond(prev.tx, cur.tx, seconds),
			blkReadBps: perSecond(prev.blkRead, cur.blkRead, seconds),
			blkWriteBps: perSecond(prev.blkWrite, cur.blkWrite, seconds),
		};
	}

	#stackRows(containers: ActivityRow[]): ActivityRow[] {
		const stacks = new Map<string, ActivityRow>();
		for (const c of containers) {
			if (!c.stack) continue;
			const row =
				stacks.get(c.stack) ??
				({
					...base("stack", c.stack, c.stack),
					...zero(),
					pids: 0,
					state: "running",
				} satisfies ActivityRow);
			row.cpuPct = Math.min(100, row.cpuPct + c.cpuPct);
			row.memBytes += c.memBytes;
			row.ioReadBps += c.ioReadBps;
			row.ioWriteBps += c.ioWriteBps;
			row.netRxBps += c.netRxBps;
			row.netTxBps += c.netTxBps;
			row.pids = (row.pids ?? 0) + (c.pids ?? 0);
			stacks.set(c.stack, row);
		}
		return [...stacks.values()];
	}

	async #readDocker(sources: ActivitySources): Promise<{
		containers: CollectorContainer[];
		stats: ContainerStats[];
	} | null> {
		const docker = this.#deps.docker;
		const off = this.#deps.off?.().docker;
		if (!docker || off) {
			sources.docker = {
				ok: false,
				reason: off ?? "Docker is switched off in this neod.",
			};
			return null;
		}
		try {
			const containers = await docker.containers({ all: false });
			let stats: ContainerStats[] = [];
			let reason: string | null = null;
			try {
				stats = await docker.stats();
			} catch {
				reason = "Docker did not give network numbers this round.";
			}
			sources.docker = { ok: true, reason };
			return { containers, stats };
		} catch {
			sources.docker = { ok: false, reason: failure("Docker") };
			return null;
		}
	}

	async #readVm(sources: ActivitySources): Promise<{
		machines: CollectorMachine[];
		stats: DomainStats[];
	} | null> {
		const vm = this.#deps.vm;
		const off = this.#deps.off?.().libvirt;
		if (!vm || off) {
			sources.libvirt = {
				ok: false,
				reason: off ?? "Machines are switched off in this neod.",
			};
			return null;
		}
		try {
			const machines = await vm.list();
			let stats: DomainStats[] = [];
			let reason: string | null = null;
			try {
				stats = await vm.stats();
			} catch {
				reason = "libvirt did not give disk and network numbers this round.";
			}
			sources.libvirt = { ok: true, reason };
			return { machines, stats };
		} catch {
			sources.libvirt = { ok: false, reason: failure("libvirt") };
			return null;
		}
	}
}
