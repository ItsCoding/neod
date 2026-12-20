import { open, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
	HardwareDriver,
	RawGpu,
	RawHardware,
	RawHardwareFacts,
	RawSourceStatus,
	RawThread,
} from "../ports.js";
import {
	deepestIdle,
	type HwmonChip,
	MAX_THREADS,
	parseCpuFreqMhz,
	parseCpuidle,
	parseCpuModel,
	parseCpuStat,
	parseDiskstats,
	parseFileNr,
	parseHwmon,
	parseMeminfoDirty,
	parseMountstats,
	parseNumberFile,
	parsePstateFacts,
	parseSnmpTcp,
	parseThreadSiblings,
	parseVmstat,
	seriesName,
	toCount,
} from "./hwmon.js";

// The real HardwareDriver: `/proc` and `/sys` under `root` (default "/"), read with no shell and no program. A file that is not
// there or cannot be read leaves that field null and its source with a sentence that says why; nothing here throws into a round.
// Directory names that become part of a path (`cpu<N>`, `hwmon<N>`, `card<N>`, `state<N>`) are matched against a fixed pattern
// first, and only fixed file names are opened inside them; sysfs itself is full of symbolic links (`class/hwmon/hwmon0`), so
// these are followed, but never a name the pattern did not accept.

const KIB = 1024;
/** Bytes read of a file: the proc files that list every thread, disk or mount are long, the sysfs ones are one line. */
const MAX_BYTES = {
	stat: 1024 * KIB,
	vmstat: 64 * KIB,
	diskstats: 256 * KIB,
	mountstats: 2048 * KIB,
	snmp: 64 * KIB,
	meminfo: 16 * KIB,
	cpuinfo: 16 * KIB,
	sysfs: 4 * KIB,
} as const;
/** Files opened at the same time while reading the threads. */
const CONCURRENCY = 32;
const MAX_HWMON_FILES = 256;

export interface HardwareDriverOptions {
	/** Where `/proc` and `/sys` are (tests use a fixture tree). */
	root?: string;
	/** The clock of `RawHardware.at` (tests). */
	now?: () => number;
}

/** The first `max` bytes of a file; null when it cannot be read. */
async function readText(path: string, max: number): Promise<string | null> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(path, "r");
		const buffer = Buffer.alloc(max);
		let read = 0;
		while (read < max) {
			const { bytesRead } = await handle.read(buffer, read, max - read, null);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		return buffer.subarray(0, read).toString("utf8");
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/** Names in a directory that match `pattern`; empty when it cannot be listed. */
async function listNames(dir: string, pattern: RegExp): Promise<string[]> {
	try {
		return (await readdir(dir)).filter((name) => pattern.test(name)).sort();
	} catch {
		return [];
	}
}

/** `fn` over `items`, at most `width` at a time, results in order. */
async function mapLimit<T, R>(
	items: T[],
	width: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		for (;;) {
			const index = next++;
			if (index >= items.length) return;
			out[index] = await fn(items[index] as T);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(width, items.length) }, worker),
	);
	return out;
}

interface ThreadStatic {
	core: number;
	/** The deepest idle state of the thread: its index (the `state<N>` directory); null when there is none. */
	deepIdle: number | null;
}

export function createHardwareDriver(
	options: HardwareDriverOptions = {},
): HardwareDriver {
	const root = options.root ?? "/";
	const now = options.now ?? Date.now;
	const proc = (path: string, max: number) =>
		readText(join(root, "proc", path), max);
	const cpuDir = (id: number) =>
		join(root, "sys/devices/system/cpu", `cpu${id}`);
	/** What does not change while the machine runs: the core of a thread and its deepest idle state. Filled on first success. */
	const known = new Map<number, ThreadStatic>();

	async function threadStatic(id: number): Promise<ThreadStatic> {
		const have = known.get(id);
		if (have) return have;
		const dir = cpuDir(id);
		const siblings = parseThreadSiblings(
			await readText(
				join(dir, "topology/thread_siblings_list"),
				MAX_BYTES.sysfs,
			),
		);
		const coreId = toCount(
			await readText(join(dir, "topology/core_id"), MAX_BYTES.sysfs),
		);
		const states = parseCpuidle(
			await Promise.all(
				(await listNames(join(dir, "cpuidle"), /^state\d{1,2}$/)).map(
					async (state) => ({
						index: Number(state.slice(5)),
						name: await readText(
							join(dir, "cpuidle", state, "name"),
							MAX_BYTES.sysfs,
						),
						time: await readText(
							join(dir, "cpuidle", state, "time"),
							MAX_BYTES.sysfs,
						),
					}),
				),
			),
		);
		// The lowest thread of the core names it; the kernel's core id repeats across packages, so it is only the fallback.
		const core = siblings ? Math.min(...siblings) : (coreId ?? id);
		const value = { core, deepIdle: deepestIdle(states)?.index ?? null };
		// a thread without a topology yet (a CPU that just came online) is asked again next round
		if (siblings) known.set(id, value);
		return value;
	}

	async function readThreads(): Promise<{
		threads: RawThread[];
		cpu: RawSourceStatus;
		cpufreq: RawSourceStatus;
		cpuidle: RawSourceStatus;
	}> {
		const stat = parseCpuStat(await proc("stat", MAX_BYTES.stat));
		const threads = await mapLimit(
			stat.slice(0, MAX_THREADS),
			CONCURRENCY,
			async (t): Promise<RawThread> => {
				const fixed = await threadStatic(t.id);
				const mhz = parseCpuFreqMhz(
					await readText(
						join(cpuDir(t.id), "cpufreq/scaling_cur_freq"),
						MAX_BYTES.sysfs,
					),
				);
				let deepIdleUs: number | null = null;
				if (fixed.deepIdle !== null)
					deepIdleUs = toCount(
						await readText(
							join(cpuDir(t.id), `cpuidle/state${fixed.deepIdle}/time`),
							MAX_BYTES.sysfs,
						),
					);
				return {
					id: t.id,
					core: fixed.core,
					busy: t.busy,
					total: t.total,
					mhz,
					deepIdleUs,
				};
			},
		);
		const status = (ok: boolean, reason: string): RawSourceStatus => ({
			ok,
			reason: ok ? null : reason,
		});
		return {
			threads,
			cpu: status(
				threads.length > 0,
				"The per-thread CPU counters (/proc/stat) could not be read.",
			),
			cpufreq: status(
				threads.some((t) => t.mhz !== null),
				"This machine does not report CPU clock speeds (no cpufreq driver).",
			),
			cpuidle: status(
				threads.some((t) => t.deepIdleUs !== null),
				"This machine does not report CPU idle states (no cpuidle driver).",
			),
		};
	}

	/** The sensor chips: `class/hwmon/hwmon<N>`, each with only its fixed file names read. */
	async function readHwmon(): Promise<HwmonChip[]> {
		const out: HwmonChip[] = [];
		const base = join(root, "sys/class/hwmon");
		for (const entry of (await listNames(base, /^hwmon\d{1,3}$/)).slice(
			0,
			32,
		)) {
			const dir = join(base, entry);
			const names = (
				await listNames(
					dir,
					/^(?:temp|freq|power|in)\d{1,3}_(?:input|average|label|max|crit)$/,
				)
			).slice(0, MAX_HWMON_FILES);
			const files = new Map<string, string>();
			for (const name of names) {
				const text = await readText(join(dir, name), MAX_BYTES.sysfs);
				if (text !== null) files.set(name, text);
			}
			const chip = parseHwmon(
				await readText(join(dir, "name"), MAX_BYTES.sysfs),
				files,
			);
			if (chip) out.push(chip);
		}
		return out;
	}

	async function readGpu(chips: HwmonChip[]): Promise<RawGpu | null> {
		const amd = chips.find((c) => c.chip === "amdgpu");
		let device: string | null = null;
		for (const card of await listNames(
			join(root, "sys/class/drm"),
			/^card\d{1,3}$/,
		)) {
			const dir = join(root, "sys/class/drm", card, "device");
			if (
				(await readText(join(dir, "mem_info_vram_total"), MAX_BYTES.sysfs)) !==
				null
			) {
				device = dir;
				break;
			}
		}
		if (!device && !amd) return null;
		const file = async (name: string): Promise<number | null> =>
			device
				? toCount(await readText(join(device, name), MAX_BYTES.sysfs))
				: null;
		return {
			busyPct: await file("gpu_busy_percent"),
			mhz: amd?.freqs[0]?.mhz ?? null,
			tempC: amd?.temps[0]?.celsius ?? null,
			powerW: amd?.powers[0]?.watts ?? null,
			vramUsed: await file("mem_info_vram_used"),
			vramTotal: await file("mem_info_vram_total"),
			gttUsed: await file("mem_info_gtt_used"),
			gttTotal: await file("mem_info_gtt_total"),
		};
	}

	async function read(): Promise<RawHardware> {
		const at = now();
		const sources: Record<string, RawSourceStatus> = {};
		const ok: RawSourceStatus = { ok: true, reason: null };
		const missing = (reason: string): RawSourceStatus => ({
			ok: false,
			reason,
		});

		const { threads, cpu, cpufreq, cpuidle } = await readThreads();
		sources.cpu = cpu;
		sources.cpufreq = cpufreq;
		sources.cpuidle = cpuidle;

		const chips = await readHwmon();
		const temps = chips.flatMap((chip) =>
			chip.temps.map((t) => ({
				chip: chip.chip,
				label: t.label ?? `temp${t.index}`,
				celsius: t.celsius,
				highCelsius: t.highCelsius,
			})),
		);
		sources.temperature =
			temps.length > 0
				? ok
				: missing("No temperature sensors were found on this machine.");

		const gpu = await readGpu(chips);
		sources.gpu = gpu
			? ok
			: missing("No GPU with readable counters was found.");

		const vmstatText = await proc("vmstat", MAX_BYTES.vmstat);
		const vm = parseVmstat(vmstatText);
		const dirtyBytes = parseMeminfoDirty(
			await proc("meminfo", MAX_BYTES.meminfo),
		);
		sources.memory =
			vmstatText !== null && vm.swapIn !== null
				? ok
				: missing("The memory counters (/proc/vmstat) could not be read.");

		const disks = parseDiskstats(await proc("diskstats", MAX_BYTES.diskstats));
		const diskNames = new Set<string>();
		sources.disk =
			disks.length > 0
				? ok
				: missing("No disks were found in /proc/diskstats.");

		const mountText = await proc("self/mountstats", MAX_BYTES.mountstats);
		const mounts = parseMountstats(mountText);
		const mountNames = new Set<string>();
		sources.nfs =
			mounts.length > 0
				? ok
				: missing(
						mountText === null
							? "The NFS counters (/proc/self/mountstats) could not be read."
							: "No NFS shares are mounted.",
					);

		const tcp = parseSnmpTcp(await proc("net/snmp", MAX_BYTES.snmp));
		const conntrack = parseNumberFile(
			await proc("sys/net/netfilter/nf_conntrack_count", 64),
		);
		const conntrackMax = parseNumberFile(
			await proc("sys/net/netfilter/nf_conntrack_max", 64),
		);
		const openFiles = parseFileNr(await proc("sys/fs/file-nr", 128));
		sources.network =
			tcp.retransSegs !== null
				? ok
				: missing("The TCP counters (/proc/net/snmp) could not be read.");

		return {
			at,
			threads,
			temps,
			gpu,
			memory: {
				swapInPages: vm.swapIn,
				swapOutPages: vm.swapOut,
				majFaults: vm.majFault,
				oomKills: vm.oomKills,
				dirtyBytes,
			},
			disks: disks.map((d) => ({
				name: seriesName(d.name, diskNames),
				readBytes: d.readBytes,
				writeBytes: d.writeBytes,
				ios: d.ios,
				busyMs: d.busyMs,
			})),
			nfs: mounts.map((m) => ({
				name: seriesName(
					basename(m.mount.replaceAll("\\040", " ")),
					mountNames,
				),
				readBytes: m.readBytes,
				writeBytes: m.writeBytes,
				requests: m.requests,
				rttMs: m.rttMs,
				also: m.also,
			})),
			network: {
				tcpRetrans: tcp.retransSegs,
				tcpInErrs: tcp.inErrs,
				established: tcp.currEstab,
				conntrack,
				conntrackMax,
				openFiles,
			},
			sources,
		};
	}

	async function facts(): Promise<RawHardwareFacts> {
		const stat = parseCpuStat(await proc("stat", MAX_BYTES.stat));
		const cores = new Set<number>();
		for (const t of stat.slice(0, MAX_THREADS))
			cores.add((await threadStatic(t.id)).core);
		const cpu0 = cpuDir(0);
		const pstate = parsePstateFacts({
			status: await readText(
				join(root, "sys/devices/system/cpu/amd_pstate/status"),
				MAX_BYTES.sysfs,
			),
			governor: await readText(
				join(cpu0, "cpufreq/scaling_governor"),
				MAX_BYTES.sysfs,
			),
			boost: await readText(
				join(root, "sys/devices/system/cpu/cpufreq/boost"),
				MAX_BYTES.sysfs,
			),
			energyPreference: await readText(
				join(cpu0, "cpufreq/energy_performance_preference"),
				MAX_BYTES.sysfs,
			),
		});
		return {
			...pstate,
			cpuModel: parseCpuModel(await proc("cpuinfo", MAX_BYTES.cpuinfo)),
			threadCount: stat.length,
			coreCount: cores.size,
		};
	}

	return { read, facts };
}
