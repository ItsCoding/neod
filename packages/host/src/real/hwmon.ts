// Parsers for the sysfs and proc files of the Hardware tab. Every function is pure over file contents (a string, or a few strings
// of one directory), never throws, and treats the text as untrusted: numbers are plain decimals, labels are cleaned and cut,
// lists are bounded. What a file does not say is null or absent; the driver (`hardware.ts`) turns that into a reason.

/** Most threads, disks and NFS mounts one reading lists (the spec's bounds; a host with more shows the first ones). */
export const MAX_THREADS = 256;
export const MAX_DISKS = 32;
export const MAX_MOUNTS = 64;
const MAX_LABEL = 80;

/** A whole non-negative decimal of at most 18 digits (a kernel counter); anything else is null. */
export function toCount(text: string | null | undefined): number | null {
	if (text === null || text === undefined) return null;
	const trimmed = text.trim();
	return /^\d{1,18}$/.test(trimmed) ? Number(trimmed) : null;
}

/** A possibly negative whole decimal (hwmon temperatures can be below zero). */
function toInt(text: string | null | undefined): number | null {
	if (text === null || text === undefined) return null;
	const trimmed = text.trim();
	return /^-?\d{1,18}$/.test(trimmed) ? Number(trimmed) : null;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/g;

/** Text that came from the machine, made safe to show: control characters become spaces, ends trimmed, cut to `max`. */
export function cleanLabel(text: string, max = MAX_LABEL): string {
	return text.replace(CONTROL, " ").trim().slice(0, max);
}

// ---- /proc/stat ----

export interface ThreadTimes {
	id: number;
	/** Jiffies not idle (user + nice + system + irq + softirq + steal). Guest time is already inside user. */
	busy: number;
	/** Every counted jiffy (busy + idle + iowait). */
	total: number;
}

/**
 * One entry per `cpuN` line. The aggregate `cpu` line is skipped. A line that has fewer fields than a current kernel writes
 * (an old kernel has 4 columns, 2.6.11 added iowait and so on) counts the ones it has; a line with a field that is not a
 * number is dropped on its own.
 */
export function parseCpuStat(text: string | null): ThreadTimes[] {
	const out: ThreadTimes[] = [];
	for (const line of (text ?? "").split("\n")) {
		const match = /^cpu(\d{1,5})\s+(.*)$/.exec(line);
		if (!match) continue;
		const fields = (match[2] ?? "").trim().split(/\s+/).slice(0, 8);
		const nums = fields.map(toCount);
		if (nums.length < 4 || nums.some((n) => n === null)) continue;
		const [
			user = 0,
			nice = 0,
			system = 0,
			idle = 0,
			iowait = 0,
			irq = 0,
			softirq = 0,
			steal = 0,
		] = nums as number[];
		out.push({
			id: Number(match[1]),
			busy: user + nice + system + irq + softirq + steal,
			total: user + nice + system + idle + iowait + irq + softirq + steal,
		});
		if (out.length >= MAX_THREADS) break;
	}
	return out;
}

// ---- cpufreq, cpuidle, topology ----

/** `scaling_cur_freq` is in kHz; the answer is MHz. */
export function parseCpuFreqMhz(text: string | null): number | null {
	const khz = toCount(text);
	return khz === null ? null : khz / 1000;
}

export interface IdleState {
	index: number;
	name: string;
	/** Microseconds spent in the state since boot. */
	timeUs: number;
}

/** The states of one thread (`cpuidle/state<N>/name` and `time`), in order; a state with a garbage time is dropped. */
export function parseCpuidle(
	states: { index: number; name: string | null; time: string | null }[],
): IdleState[] {
	const out: IdleState[] = [];
	for (const state of states.slice(0, 16)) {
		const timeUs = toCount(state.time);
		if (timeUs === null || !Number.isInteger(state.index) || state.index < 0)
			continue;
		out.push({
			index: state.index,
			name:
				cleanLabel(state.name ?? `C${state.index}`, 16) || `C${state.index}`,
			timeUs,
		});
	}
	return out.sort((a, b) => a.index - b.index);
}

/** The deepest state: the one with the highest index. */
export const deepestIdle = (states: IdleState[]): IdleState | null =>
	states.at(-1) ?? null;

/** `0-1`, `6,7`, `0-2,4`: the threads of one core. Null for anything else, or for a range wider than `MAX_THREADS`. */
export function parseThreadSiblings(text: string | null): number[] | null {
	const trimmed = (text ?? "").trim();
	if (!/^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/.test(trimmed)) return null;
	const out: number[] = [];
	for (const part of trimmed.split(",")) {
		const [from, to] = part.split("-").map(Number) as [
			number,
			number | undefined,
		];
		const last = to ?? from;
		if (last < from || last - from >= MAX_THREADS) return null;
		for (let n = from; n <= last; n += 1) out.push(n);
		if (out.length > MAX_THREADS) return null;
	}
	return out;
}

export interface PstateFacts {
	pstateMode: string | null;
	governor: string | null;
	boost: string | null;
	energyProfile: string | null;
}

/** The power profile of the CPU: the contents of `amd_pstate/status`, `scaling_governor`, `cpufreq/boost` and the energy preference. */
export function parsePstateFacts(files: {
	status: string | null;
	governor: string | null;
	boost: string | null;
	energyPreference: string | null;
}): PstateFacts {
	const word = (text: string | null): string | null => {
		const clean = cleanLabel(text ?? "", 40);
		return clean === "" ? null : clean;
	};
	const boost = word(files.boost);
	return {
		pstateMode: word(files.status),
		governor: word(files.governor),
		boost: boost === "1" ? "on" : boost === "0" ? "off" : boost,
		energyProfile: word(files.energyPreference),
	};
}

/** The first `model name` of /proc/cpuinfo (x86; other architectures say nothing). */
export function parseCpuModel(text: string | null): string | null {
	const match = /^model name\s*:\s*(.+)$/m.exec((text ?? "").slice(0, 65536));
	const name = match?.[1] ? cleanLabel(match[1], 120) : "";
	return name === "" ? null : name;
}

// ---- hwmon ----

export interface HwmonChip {
	chip: string;
	temps: {
		index: number;
		label: string | null;
		celsius: number;
		highCelsius: number | null;
	}[];
	freqs: { index: number; label: string | null; mhz: number }[];
	powers: { index: number; label: string | null; watts: number }[];
	volts: { index: number; label: string | null; volts: number }[];
}

/**
 * One `hwmon<N>` directory: the content of `name` and of the `temp*`, `freq*`, `power*`, `in*` files by file name. Units of the
 * kernel's ABI: temperatures in millidegrees, `freq*_input` in Hz, `power*_input` in microwatts, `in*_input` in millivolts. A
 * value that is not a number leaves that reading out; a chip with no name is not a chip.
 */
export function parseHwmon(
	name: string | null,
	files: ReadonlyMap<string, string>,
): HwmonChip | null {
	const chip = cleanLabel(name ?? "", 40);
	if (chip === "") return null;
	const out: HwmonChip = { chip, temps: [], freqs: [], powers: [], volts: [] };
	const label = (kind: string, index: number): string | null => {
		const text = cleanLabel(files.get(`${kind}${index}_label`) ?? "");
		return text === "" ? null : text;
	};
	const indexes = (kind: string, suffix: string): number[] => {
		const seen: number[] = [];
		for (const file of files.keys()) {
			const match = new RegExp(`^${kind}(\\d{1,3})_${suffix}$`).exec(file);
			if (match?.[1]) seen.push(Number(match[1]));
		}
		return seen.sort((a, b) => a - b).slice(0, 32);
	};
	for (const index of indexes("temp", "input")) {
		const milli = toInt(files.get(`temp${index}_input`));
		if (milli === null) continue;
		const highMilli = toInt(
			files.get(`temp${index}_max`) ?? files.get(`temp${index}_crit`),
		);
		out.temps.push({
			index,
			label: label("temp", index),
			celsius: milli / 1000,
			highCelsius: highMilli === null ? null : highMilli / 1000,
		});
	}
	for (const index of indexes("freq", "input")) {
		const hz = toCount(files.get(`freq${index}_input`));
		if (hz !== null)
			out.freqs.push({ index, label: label("freq", index), mhz: hz / 1e6 });
	}
	// `power*_average` is what newer amdgpu kernels expose in place of `power*_input`
	for (const index of [
		...new Set([...indexes("power", "input"), ...indexes("power", "average")]),
	].sort((a, b) => a - b)) {
		const micro = toCount(
			files.get(`power${index}_input`) ?? files.get(`power${index}_average`),
		);
		if (micro !== null)
			out.powers.push({
				index,
				label: label("power", index),
				watts: micro / 1e6,
			});
	}
	for (const index of indexes("in", "input")) {
		const milli = toInt(files.get(`in${index}_input`));
		if (milli !== null)
			out.volts.push({ index, label: label("in", index), volts: milli / 1000 });
	}
	return out;
}

// ---- memory, disks, network ----

export interface VmCounters {
	swapIn: number | null;
	swapOut: number | null;
	majFault: number | null;
	oomKills: number | null;
}

/** `pswpin`, `pswpout` (pages), `pgmajfault` and `oom_kill` of /proc/vmstat; a key that is not there is null. */
export function parseVmstat(text: string | null): VmCounters {
	const want = new Map<string, number>();
	for (const line of (text ?? "").split("\n")) {
		const [key, value] = line.split(" ");
		if (
			key === "pswpin" ||
			key === "pswpout" ||
			key === "pgmajfault" ||
			key === "oom_kill"
		) {
			const n = toCount(value);
			if (n !== null) want.set(key, n);
		}
	}
	return {
		swapIn: want.get("pswpin") ?? null,
		swapOut: want.get("pswpout") ?? null,
		majFault: want.get("pgmajfault") ?? null,
		oomKills: want.get("oom_kill") ?? null,
	};
}

/** `Dirty:  252 kB` of /proc/meminfo in bytes. */
export function parseMeminfoDirty(text: string | null): number | null {
	const match = /^Dirty:\s+(\d{1,15}) kB/m.exec(text ?? "");
	return match?.[1] ? Number(match[1]) * 1024 : null;
}

export interface DiskCounters {
	name: string;
	/** Bytes (sectors are 512 bytes whatever the device's block size). */
	readBytes: number;
	writeBytes: number;
	/** Reads and writes completed. */
	ios: number;
	/** Milliseconds the device was busy (`io_ticks`). */
	busyMs: number;
}

const PARTITION =
	/^(?:(?:sd|hd|vd|xvd)[a-z]+\d+|nvme\d+n\d+p\d+|mmcblk\d+p\d+|md\d+p\d+)$/;
const NOT_A_DISK = /^(?:loop|ram|zram|sr|fd|nbd)\d*$/;

/** The whole disks of /proc/diskstats: partitions and loop, ram, zram, optical and floppy devices are left out. */
export function parseDiskstats(text: string | null): DiskCounters[] {
	const out: DiskCounters[] = [];
	for (const line of (text ?? "").split("\n")) {
		const fields = line.trim().split(/\s+/);
		const name = fields[2];
		// major minor name + 11 classic columns (reads, merged, sectors, ms, writes, merged, sectors, ms, in flight, io_ticks, queue)
		if (fields.length < 14 || name === undefined) continue;
		if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) continue;
		if (PARTITION.test(name) || NOT_A_DISK.test(name)) continue;
		const reads = toCount(fields[3]);
		const readSectors = toCount(fields[5]);
		const writes = toCount(fields[7]);
		const writeSectors = toCount(fields[9]);
		const busyMs = toCount(fields[12]);
		if (
			reads === null ||
			readSectors === null ||
			writes === null ||
			writeSectors === null ||
			busyMs === null
		)
			continue;
		out.push({
			name,
			readBytes: readSectors * 512,
			writeBytes: writeSectors * 512,
			ios: reads + writes,
			busyMs,
		});
		if (out.length >= MAX_DISKS) break;
	}
	return out;
}

/** Mount points listed beside the first one of a group of mounts that share counters. */
export const MAX_ALSO = 8;

export interface NfsCounters {
	/** The mount point as the kernel prints it (spaces as `\040`), cleaned. */
	mount: string;
	/** Bytes the server sent and received for reads and writes (`bytes:` fields 5 and 6). */
	readBytes: number;
	writeBytes: number;
	/** Requests and the sum of their round trip times (ms) of GETATTR, READ and WRITE. */
	requests: number;
	rttMs: number;
	/** The other mount points that report these very counters (one NFS superblock), in path order; empty for most. */
	also: string[];
}

/**
 * What identifies one NFS superblock in a mount block: the kernel prints the counters of the superblock (`bytes:`, `events:`),
 * so every mount of it (a second export of the same server filesystem, a bind mount) shows the same lines, whatever its device
 * string says. Equal `age`, `opts`, `events`, `bytes` and the connection part of `xprt` (protocol, source port, bind and
 * connect counts and time) are taken as one superblock, but only when `events` is not all zero: a mount that has done nothing
 * yet proves nothing. Null when the block has no such lines (then only a bind mount with the same device and counters counts).
 */
function superblockKey(lines: readonly string[]): string | null {
	const field = (name: string): string | undefined =>
		lines.find((l) => new RegExp(`^\\s*${name}:`).test(l))?.trim();
	const events = field("events");
	const age = field("age");
	const bytes = field("bytes");
	const opts = field("opts");
	const xprt = field("xprt");
	if (!events || !age || !bytes || !opts || !xprt) return null;
	if (
		!events
			.split(/\s+/)
			.slice(1)
			.some((n) => /^[1-9]/.test(n))
	)
		return null;
	const connection = xprt.split(/\s+/).slice(0, 6).join(" ");
	return ["sb", age, opts, events, bytes, connection].join("|");
}

/**
 * The NFS mounts of /proc/self/mountstats. Only `fstype nfs` and `nfs4` count (an autofs placeholder on the same path, tmpfs and
 * so on do not). Each mount block runs to the next `device` line; a block without the `bytes:` line is dropped alone.
 * The list is in path order (the kernel's order changes with every remount, and series names are given in list order). Mounts
 * that report the counters of one superblock (see `superblockKey`: three exports of one NAS volume can show identical lines) are one entry under the first path, the others are in `also`; so are mounts that show
 * the same device with the very same counters when the lines for the first rule are not there.
 */
export function parseMountstats(text: string | null): NfsCounters[] {
	const out: NfsCounters[] = [];
	const lines = (text ?? "").split("\n");
	let current: { device: string; mount: string; lines: string[] } | null = null;
	const blocks: { device: string; mount: string; lines: string[] }[] = [];
	for (const line of lines) {
		const device = /^device (\S+) mounted on (.+) with fstype (\S+)/.exec(line);
		if (device) {
			current = null;
			if (device[3] === "nfs" || device[3] === "nfs4") {
				current = {
					device: device[1] ?? "",
					mount: cleanLabel(device[2] ?? "", 200),
					lines: [],
				};
				blocks.push(current);
			}
			continue;
		}
		if (current) current.lines.push(line);
	}
	blocks.sort((a, b) => (a.mount < b.mount ? -1 : a.mount > b.mount ? 1 : 0));
	const groups = new Map<string, NfsCounters>();
	for (const block of blocks) {
		const bytesLine = block.lines.find((l) => /^\s*bytes:/.test(l));
		const bytes = bytesLine?.trim().split(/\s+/).slice(1).map(toCount);
		const readBytes = bytes?.[4];
		const writeBytes = bytes?.[5];
		if (bytes === undefined || readBytes == null || writeBytes == null)
			continue;
		let requests = 0;
		let rttMs = 0;
		for (const op of ["GETATTR", "READ", "WRITE"]) {
			const row = block.lines.find((l) => new RegExp(`^\\s*${op}:`).test(l));
			const nums = row?.trim().split(/\s+/).slice(1).map(toCount);
			const ops = nums?.[0];
			const rtt = nums?.[6];
			if (ops != null && rtt != null) {
				requests += ops;
				rttMs += rtt;
			}
		}
		const same =
			superblockKey(block.lines) ??
			[block.device, readBytes, writeBytes, requests, rttMs].join("|");
		const group = groups.get(same);
		if (group) {
			if (group.also.length < MAX_ALSO) group.also.push(block.mount);
			continue;
		}
		if (out.length >= MAX_MOUNTS) continue;
		const entry: NfsCounters = {
			mount: block.mount,
			readBytes,
			writeBytes,
			requests,
			rttMs,
			also: [],
		};
		groups.set(same, entry);
		out.push(entry);
	}
	return out;
}

export interface TcpCounters {
	retransSegs: number | null;
	inErrs: number | null;
	currEstab: number | null;
}

/** The `Tcp:` pair of lines of /proc/net/snmp: names from the header line, numbers from the next one. */
export function parseSnmpTcp(text: string | null): TcpCounters {
	const lines = (text ?? "").split("\n");
	const at = lines.findIndex(
		(l, i) =>
			l.startsWith("Tcp:") &&
			(lines[i + 1] ?? "").startsWith("Tcp:") &&
			l.includes("RetransSegs"),
	);
	const none: TcpCounters = {
		retransSegs: null,
		inErrs: null,
		currEstab: null,
	};
	if (at < 0) return none;
	const names = (lines[at] ?? "").trim().split(/\s+/).slice(1);
	const values = (lines[at + 1] ?? "").trim().split(/\s+/).slice(1);
	const pick = (name: string): number | null => {
		const i = names.indexOf(name);
		return i < 0 ? null : toCount(values[i]);
	};
	return {
		retransSegs: pick("RetransSegs"),
		inErrs: pick("InErrs"),
		currEstab: pick("CurrEstab"),
	};
}

/** A file with one number (`nf_conntrack_count`). */
export const parseNumberFile = (text: string | null): number | null =>
	toCount(text);

/** `/proc/sys/fs/file-nr`: the first of three numbers, the file handles in use. */
export function parseFileNr(text: string | null): number | null {
	return toCount((text ?? "").trim().split(/\s+/)[0]);
}

/**
 * A name for a series: lower case `[a-z0-9-]`, other characters `-`, at most 40 characters, never empty, and different from
 * every name in `taken` (a clash gets `-2`, `-3`...). The result is added to `taken`.
 */
export function seriesName(raw: string, taken: Set<string>): string {
	const base =
		raw
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "x";
	let name = base;
	for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
	taken.add(name);
	return name;
}
