import type {
	HardwareDriver,
	HelperClient,
	RawHardware,
	RawHardwareFacts,
} from "@neo/host";
import {
	type HardwareFacts,
	type HardwareLive,
	type HardwareSourceStatus,
	NeoError,
	POWER_UNREADABLE_MESSAGE,
	type PowerReadResult,
	processorTemp,
} from "@neo/shared";

// The Hardware tab's collector: turns the driver's cumulative counters and the helper's RAPL energy into rates, one reading
// against the one before (usage percent, MHz, watts, bytes and operations a second, latency), names the series, and says which
// source did not answer and why. It never throws into a round: a source that fails leaves its series absent for that round
// and becomes a sentence in `sources`. A counter that went down (reboot, module reload) gives no rate for that round; RAPL
// counters wrap at their range and are corrected with it.

const MAX_DISKS = 32;
const MAX_MOUNTS = 64;
/** Saved series per kind: the live list shows up to MAX_*, the history keeps the first few (series are capped at 300 in all). */
const SERIES_DISKS = 8;
const SERIES_MOUNTS = 8;
const MAX_TEMPS = 32;
const MAX_TEMP_NAME = 80;
/** A power source that cannot answer (no helper, no RAPL, old helper, unreadable) is asked again this often, not every round. */
const POWER_RETRY_MS = 5 * 60_000;
/** A CPU package that draws more than this does not exist; a RAPL counter that "wrapped" into a bigger number was reset. */
const MAX_PLAUSIBLE_WATTS = 600;

export type HardwareSources = Record<string, HardwareSourceStatus>;

export interface HardwareRound {
	live: HardwareLive;
	/** The series of the round by name; the ones that matter most come first (the store keeps the first 300). */
	values: Map<string, number>;
	sources: HardwareSources;
}

export interface HardwareCollectorDeps {
	hardware: HardwareDriver;
	/** Absent when the host has no helper: power is then not read. */
	helper?: Pick<HelperClient, "call">;
	/** A second box only: the time shown with a live reading (its own samples carry the box's monotonic clock). */
	liveAt?: () => number;
	/** Epoch ms; the readings carry their own times, this is the time of a power reading and of a round that read nothing. */
	clock?: () => number;
}

/** The change of a counter between two readings; null when either is missing or the counter went down. */
export function delta(
	prev: number | null | undefined,
	cur: number | null | undefined,
): number | null {
	if (prev == null || cur == null || cur < prev) return null;
	return cur - prev;
}

/** `delta` over `seconds`; null without a positive interval. */
export function perSecond(
	prev: number | null | undefined,
	cur: number | null | undefined,
	seconds: number,
): number | null {
	const d = delta(prev, cur);
	return d === null || !(seconds > 0) ? null : d / seconds;
}

const clampPct = (n: number): number => Math.min(100, Math.max(0, n));

interface PowerReading {
	at: number;
	domains: Map<string, { name: string; energyUj: number; rangeUj: number }>;
}

const POWER_NONE =
	"This machine has no power counters (RAPL), so power is not shown.";
const POWER_NO_HELPER =
	"Power readings need the root helper (neo-helper), which is not running.";
const POWER_OLD_HELPER =
	"This neo-helper is older than the Hardware tab and has no power reading. Update neod.";
const POWER_UNREADABLE =
	"The helper could not read the power counters. The journal of neo-helper shows that each try failed, but not why.";
const POWER_FAILED =
	"The root helper could not give a power reading just now. Look at the journal of neo-helper.";
const DRIVER_FAILED = "The hardware files could not be read.";
const SOURCE_NAMES = [
	"cpu",
	"cpufreq",
	"cpuidle",
	"temperature",
	"gpu",
	"memory",
	"disk",
	"nfs",
	"network",
	"power",
] as const;

export class HardwareCollector {
	readonly #deps: HardwareCollectorDeps;
	readonly #clock: () => number;
	#prev: RawHardware | null = null;
	#prevPower: PowerReading | null = null;
	/** After an answer that will not change soon, the time before which power is not asked again, and what it said. */
	#powerRetryAt = 0;
	#powerStatus: HardwareSourceStatus = { ok: true, reason: null };
	#sources: HardwareSources = {};

	constructor(deps: HardwareCollectorDeps) {
		this.#deps = deps;
		this.#clock = deps.clock ?? Date.now;
	}

	/** Forgets the counters of the round before: the next round has no rates (a box that was away). */
	reset(): void {
		this.#prev = null;
		this.#prevPower = null;
		this.#powerRetryAt = 0;
		this.#powerStatus = { ok: true, reason: null };
		this.#sources = {};
	}

	/** The sources of the last round, for the facts. */
	get sources(): HardwareSources {
		return this.#sources;
	}

	async round(): Promise<HardwareRound> {
		let raw: RawHardware | null = null;
		try {
			raw = await this.#deps.hardware.read();
		} catch {
			raw = null;
		}
		const power = await this.#readPower();
		if (raw === null) {
			const sources: HardwareSources = {};
			for (const name of SOURCE_NAMES)
				sources[name] =
					name === "power"
						? power.status
						: { ok: false, reason: DRIVER_FAILED };
			this.#sources = sources;
			return { live: emptyLive(this.#clock()), values: new Map(), sources };
		}

		const prev = this.#prev;
		const seconds = prev ? (raw.at - prev.at) / 1000 : 0;
		const values = new Map<string, number>();
		const put = (name: string, value: number | null | undefined): void => {
			if (value != null && Number.isFinite(value)) values.set(name, value);
		};

		// ---- temperatures and the GPU first: few series that always matter ----
		const temps = raw.temps.slice(0, MAX_TEMPS).map((t) => ({
			name: (t.chip === "k10temp" ? t.label : `${t.chip} ${t.label}`).slice(
				0,
				MAX_TEMP_NAME,
			),
			celsius: t.celsius,
			highCelsius: t.highCelsius,
		}));
		// the series keeps the name of AMD's sensor; on Intel it holds the package sensor
		put("cpu.temp.tctl", processorTemp(temps)?.celsius);

		// ---- power ----
		const watts = power.watts;
		put("power.package.w", watts.packageW);
		put("power.core.w", watts.coreW);

		const gpu = raw.gpu;
		put("gpu.busy", gpu?.busyPct);
		put("gpu.mhz", gpu?.mhz);
		put("gpu.temp", gpu?.tempC);
		put("gpu.power.w", gpu?.powerW);
		put("gpu.vram.used", gpu?.vramUsed);
		put("gpu.gtt.used", gpu?.gttUsed);

		// ---- memory ----
		const swapInPps = perSecond(
			prev?.memory.swapInPages,
			raw.memory.swapInPages,
			seconds,
		);
		const swapOutPps = perSecond(
			prev?.memory.swapOutPages,
			raw.memory.swapOutPages,
			seconds,
		);
		const majFaultPs = perSecond(
			prev?.memory.majFaults,
			raw.memory.majFaults,
			seconds,
		);
		put("mem.swapin.pps", swapInPps);
		put("mem.swapout.pps", swapOutPps);
		put("mem.majfault.ps", majFaultPs);
		put("mem.dirty", raw.memory.dirtyBytes);

		// ---- network ----
		const tcpRetransPs = perSecond(
			prev?.network.tcpRetrans,
			raw.network.tcpRetrans,
			seconds,
		);
		const tcpErrorsPs = perSecond(
			prev?.network.tcpInErrs,
			raw.network.tcpInErrs,
			seconds,
		);
		put("net.tcp.retrans.ps", tcpRetransPs);
		put("net.conntrack", raw.network.conntrack);
		put("sys.files", raw.network.openFiles);

		// ---- disks ----
		const disks: HardwareLive["disks"] = [];
		for (const [index, d] of raw.disks.slice(0, MAX_DISKS).entries()) {
			const before = prev?.disks.find((x) => x.name === d.name);
			const readBps = perSecond(before?.readBytes, d.readBytes, seconds);
			const writeBps = perSecond(before?.writeBytes, d.writeBytes, seconds);
			const iops = perSecond(before?.ios, d.ios, seconds);
			const busyMs = delta(before?.busyMs, d.busyMs);
			const busyPct =
				busyMs === null || !(seconds > 0)
					? null
					: clampPct((busyMs / (seconds * 1000)) * 100);
			disks.push({ name: d.name, readBps, writeBps, iops, busyPct });
			if (index >= SERIES_DISKS) continue;
			put(`disk.${d.name}.read.bps`, readBps);
			put(`disk.${d.name}.write.bps`, writeBps);
			put(`disk.${d.name}.iops`, iops);
			put(`disk.${d.name}.busy`, busyPct);
		}

		// ---- NFS ----
		const nfs: HardwareLive["nfs"] = [];
		for (const [index, m] of raw.nfs.slice(0, MAX_MOUNTS).entries()) {
			const before = prev?.nfs.find((x) => x.name === m.name);
			const readBps = perSecond(before?.readBytes, m.readBytes, seconds);
			const writeBps = perSecond(before?.writeBytes, m.writeBytes, seconds);
			const requests = delta(before?.requests, m.requests);
			const rtt = delta(before?.rttMs, m.rttMs);
			// no requests in the interval: there is nothing to average, and 0 would be a wrong "very fast"
			const latencyMs =
				requests !== null && requests > 0 && rtt !== null
					? rtt / requests
					: null;
			nfs.push({
				mount: m.name,
				...(m.also && m.also.length > 0 ? { also: m.also } : {}),
				readBps,
				writeBps,
				latencyMs,
			});
			if (index >= SERIES_MOUNTS) continue;
			put(`nfs.${m.name}.read.bps`, readBps);
			put(`nfs.${m.name}.write.bps`, writeBps);
			put(`nfs.${m.name}.latency.ms`, latencyMs);
		}

		// ---- threads (many series, so last) ----
		const threads: HardwareLive["threads"] = [];
		const before = new Map(prev?.threads.map((t) => [t.id, t]) ?? []);
		for (const t of raw.threads) {
			const b = before.get(t.id);
			const total = delta(b?.total, t.total);
			const busy = delta(b?.busy, t.busy);
			// the first reading, a counter that went down and a zero interval have no usage; the thread is left out
			if (total === null || busy === null || total <= 0) continue;
			const usagePct = clampPct((busy / total) * 100);
			const idleUs = delta(b?.deepIdleUs, t.deepIdleUs);
			const idleSharePct =
				idleUs === null || !(seconds > 0)
					? null
					: clampPct((idleUs / (seconds * 1e6)) * 100);
			threads.push({
				id: t.id,
				core: t.core,
				usagePct,
				mhz: t.mhz,
				idleSharePct,
			});
			put(`cpu.thread.${t.id}.usage`, usagePct);
			put(`cpu.thread.${t.id}.mhz`, t.mhz);
			put(`cpu.thread.${t.id}.c3`, idleSharePct);
		}

		const sources: HardwareSources = { ...raw.sources, power: power.status };
		this.#prev = raw;
		this.#sources = sources;
		const live: HardwareLive = {
			at: this.#deps.liveAt?.() ?? raw.at,
			threads,
			temps,
			power: {
				packageW: watts.packageW,
				coreW: watts.coreW,
				gpuW: gpu?.powerW ?? null,
			},
			gpu: gpu
				? {
						busyPct: gpu.busyPct,
						mhz: gpu.mhz,
						vramUsed: gpu.vramUsed,
						vramTotal: gpu.vramTotal,
						gttUsed: gpu.gttUsed,
						gttTotal: gpu.gttTotal,
					}
				: null,
			memory: {
				swapInPps,
				swapOutPps,
				majFaultPs,
				dirtyBytes: raw.memory.dirtyBytes,
				oomKills: raw.memory.oomKills,
			},
			disks,
			nfs,
			network: {
				tcpRetransPs,
				tcpErrorsPs,
				established: raw.network.established,
				conntrack: raw.network.conntrack,
				conntrackMax: raw.network.conntrackMax,
				openFiles: raw.network.openFiles,
			},
		};
		return { live, values, sources };
	}

	/** The facts of the Hardware tab: what the driver knows, and what each source said in the last round. */
	async facts(): Promise<HardwareFacts> {
		let raw: RawHardwareFacts | null = null;
		try {
			raw = await this.#deps.hardware.facts();
		} catch {
			raw = null;
		}
		return {
			pstateMode: raw?.pstateMode ?? null,
			governor: raw?.governor ?? null,
			boost: raw?.boost ?? null,
			energyProfile: raw?.energyProfile ?? null,
			cpuModel: raw?.cpuModel ?? null,
			threadCount: raw?.threadCount ?? 0,
			coreCount: raw?.coreCount ?? 0,
			sources: this.#sources,
		};
	}

	/**
	 * One `power.read` at most per round, and no other helper call (no ping first: a round that asks twice keeps the helper
	 * running for ever and fills its journal). Watts come from two readings of the energy counter; the first reading, a counter
	 * that went down and an absurd number give none.
	 *
	 * An answer that will not change soon (no helper, no RAPL, an old helper, counters the helper cannot read) is not asked
	 * again for `POWER_RETRY_MS`; the status stays what it was. A failure that may pass (a refused or timed out call) is asked
	 * again next round.
	 */
	async #readPower(): Promise<{
		status: HardwareSourceStatus;
		watts: { packageW: number | null; coreW: number | null };
	}> {
		const none = { packageW: null, coreW: null };
		const helper = this.#deps.helper;
		if (!helper)
			return { status: { ok: false, reason: POWER_NO_HELPER }, watts: none };
		if (this.#clock() < this.#powerRetryAt)
			return { status: this.#powerStatus, watts: none };
		const slow = (reason: string) => {
			this.#powerRetryAt = this.#clock() + POWER_RETRY_MS;
			this.#powerStatus = { ok: false, reason };
			this.#prevPower = null;
			return { status: this.#powerStatus, watts: none };
		};
		const before = this.#clock();
		let result: PowerReadResult;
		try {
			result = await helper.call("power.read", {});
		} catch (error) {
			// never the error's own text: it can name paths
			if (error instanceof NeoError) {
				if (error.code === "INVALID") return slow(POWER_OLD_HELPER);
				if (error.message === POWER_UNREADABLE_MESSAGE)
					return slow(POWER_UNREADABLE);
				// the client's own text for a socket nobody listens on (packages/host/src/helper-client.ts)
				if (
					error.code === "UNAVAILABLE" &&
					/^neo-helper is not running/.test(error.message)
				)
					return slow(POWER_NO_HELPER);
			}
			return { status: { ok: false, reason: POWER_FAILED }, watts: none };
		}
		// the counter was read somewhere inside the call: its middle, not the moment the answer arrived
		const at = (before + this.#clock()) / 2;
		if (result.domains.length === 0) return slow(POWER_NONE);
		this.#powerStatus = { ok: true, reason: null };
		const status = this.#powerStatus;
		// The domains come in the order of the powercap entries: a package, then the parts of it, the next package, and so on.
		// A part is keyed by the package it follows, so a second package's "core" does not replace the first one's.
		const domains = new Map<
			string,
			{ name: string; energyUj: number; rangeUj: number }
		>();
		let pkg = "-";
		for (const d of result.domains) {
			const match = /^package-(\d+)$/.exec(d.name);
			if (match?.[1]) pkg = match[1];
			let key = `${pkg}|${d.name}`;
			for (let n = 2; domains.has(key); n += 1) key = `${pkg}|${d.name}#${n}`;
			domains.set(key, d);
		}
		const cur: PowerReading = { at, domains };
		const prev = this.#prevPower;
		this.#prevPower = cur;
		if (!prev) return { status, watts: none };
		const seconds = (cur.at - prev.at) / 1000;
		if (!(seconds > 0)) return { status, watts: none };
		const wattsOf = (key: string): number | null => {
			const a = prev.domains.get(key);
			const b = cur.domains.get(key);
			if (!a || !b) return null;
			// a counter that went down wrapped at its range (a reboot looks the same, but then the number is absurd)
			const microjoules =
				b.energyUj >= a.energyUj
					? b.energyUj - a.energyUj
					: b.energyUj + b.rangeUj - a.energyUj;
			const w = microjoules / 1e6 / seconds;
			return w <= MAX_PLAUSIBLE_WATTS ? w : null;
		};
		/** The domains called `name` of every package added up; null when one of them has no rate. */
		const sumOf = (matches: (name: string) => boolean): number | null => {
			const keys = [...cur.domains]
				.filter(([, d]) => matches(d.name))
				.map(([k]) => k);
			if (keys.length === 0) return null;
			let total = 0;
			for (const key of keys) {
				const w = wattsOf(key);
				if (w === null) return null;
				total += w;
			}
			return total;
		};
		return {
			status,
			watts: {
				packageW: sumOf((n) => /^package-\d+$/.test(n)),
				// The "core" domain of the powercap framework (PP0). On Intel it is all cores; on AMD it may be one core or all of
				// them (checklist item 3 tells on the NUC), so it is only ever called a core-domain value.
				coreW: sumOf((n) => n === "core"),
			},
		};
	}
}

function emptyLive(at: number): HardwareLive {
	return {
		at,
		threads: [],
		temps: [],
		power: { packageW: null, coreW: null, gpuW: null },
		gpu: null,
		memory: {
			swapInPps: null,
			swapOutPps: null,
			majFaultPs: null,
			dirtyBytes: null,
			oomKills: null,
		},
		disks: [],
		nfs: [],
		network: {
			tcpRetransPs: null,
			tcpErrorsPs: null,
			established: null,
			conntrack: null,
			conntrackMax: null,
			openFiles: null,
		},
	};
}
