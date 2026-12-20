import { open, readdir, stat } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";
import type {
	ProcessRow,
	ProcessScope,
	ProcSort,
	ProcTopArgs,
	ProcTopResult,
} from "@neo/shared";
import { FIXED, LIMITS } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import { cleanText, redactCommandLine } from "./proc-redact.js";

/**
 * `proc.top`: the busiest processes of the host, for the Processes tab of the Activity app. READ-ONLY and parameter-poor
 * (a sort order and a count, both checked by the schema): it never signals, renices or writes anything, and no part of a
 * request reaches a path or a program.
 *
 * What it reads, per process, from /proc (never `environ`, `fd`, `maps`, `mem` or `root`): `stat` (name, CPU times, resident
 * pages, start time), the owner of the `/proc/<pid>` folder (the user), and for the rows that make the list `cmdline` and
 * `cgroup` (the scope). Process numbers come from listing /proc and only a plain decimal name of a real directory counts, so
 * a link or a name with other characters is never opened. The unit keeps `ProtectProc=invisible` like every other unit:
 * hidepid exempts the group of the mount (gid 0) and the helper runs as Group=root, so it sees every process without
 * CAP_SYS_PTRACE (it has it since the busy-share refusal of mount.stop, which reads the cwd/root/fd links of any
 * process, see mounts.ts findHolders). With it the helper could read the `environ` and `maps` of any process; this code
 * never asks for them, and the file-name test in proc.test.ts is now the only barrier.
 *
 * CPU share: the helper holds no state, so one call reads every `stat` twice, `procSamplePauseMs` apart, and reports the
 * share of one core used in between (100 = one core; several threads can exceed it). A process that began or was replaced
 * by one with the same number between the reads (its start time differs) shows 0.
 */

/** Ticks per second of the CPU times in `stat`. Fixed at 100 on every Linux the installer supports. */
const CLOCK_TICKS = 100;

export interface ProcDeps {
	/** `/proc`; tests use a folder of fixtures. */
	procRoot: string;
	passwdFile: string;
	/** Wall clock (epoch ms) of the answer. */
	now: () => number;
	/** A monotonic clock (ms): the length of the sample window. */
	monotonic: () => number;
	sleep: (ms: number) => Promise<void>;
	/** The owner (uid) of `<procRoot>/<pid>`; null when it is gone. */
	ownerOf: (dir: string) => Promise<number | null>;
	cpuCount: () => number;
	limits: {
		procMaxExamined: number;
		procStatBytes: number;
		procCgroupBytes: number;
		procCmdlineBytes: number;
		procPasswdBytes: number;
		procSamplePauseMs: number;
		procConcurrency: number;
	};
}

export const defaultProcDeps = (): ProcDeps => ({
	procRoot: FIXED.procRoot,
	passwdFile: FIXED.passwd,
	now: Date.now,
	monotonic: () => Number(process.hrtime.bigint() / 1_000_000n),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	ownerOf: async (dir) => {
		try {
			return (await stat(dir)).uid;
		} catch {
			return null;
		}
	},
	cpuCount: () => cpus().length,
	limits: LIMITS,
});

/** The first `max` bytes of a file; null when it cannot be read (a process that ended is not an error). */
async function readBounded(path: string, max: number): Promise<Buffer | null> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(path, "r");
		const buffer = Buffer.alloc(max);
		let read = 0;
		while (read < max) {
			const { bytesRead } = await handle.read(buffer, read, max - read, read);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		return buffer.subarray(0, read);
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/** What `/proc/<pid>/stat` says that the list needs. */
export interface StatFields {
	comm: string;
	/** utime + stime, in ticks. */
	ticks: number;
	startTime: number;
	rssPages: number;
}

/**
 * Parses one `stat` line. The name is between the FIRST `(` and the LAST `)`: it may hold spaces, parentheses and anything
 * else a program wrote with prctl, so counting words from the start would let a name shift every field. Null when any field
 * the list needs is not a whole non-negative number.
 */
export function parseStat(text: string, pid: number): StatFields | null {
	const open = text.indexOf("(");
	const close = text.lastIndexOf(")");
	if (open < 1 || close < open) return null;
	if (Number(text.slice(0, open).trim()) !== pid) return null;
	const rest = text
		.slice(close + 1)
		.trim()
		.split(" ");
	// rest[0] is field 3 (state); field n is rest[n - 3].
	const num = (field: number): number | null => {
		const value = rest[field - 3];
		if (value === undefined || !/^\d{1,18}$/.test(value)) return null;
		return Number(value);
	};
	const utime = num(14);
	const stime = num(15);
	const startTime = num(22);
	const rssPages = num(24);
	if (
		utime === null ||
		stime === null ||
		startTime === null ||
		rssPages === null
	)
		return null;
	return {
		comm: text.slice(open + 1, close),
		ticks: utime + stime,
		startTime,
		rssPages,
	};
}

/** `\x2d` style escapes of systemd unit names back to the characters. */
const unescapeUnit = (name: string): string =>
	name.replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) =>
		String.fromCharCode(Number.parseInt(hex, 16)),
	);

/**
 * Which container, VM, unit or user a process belongs to, from the text of its `/proc/<pid>/cgroup`. Pure; the answer for
 * anything it does not recognise (including an unreadable file) is the host.
 */
export function scopeOf(cgroup: string | null): ProcessScope {
	const host: ProcessScope = { kind: "host", name: "host" };
	if (cgroup === null) return host;
	const lines = cgroup.split("\n").filter((l) => l !== "");
	// cgroup v2 is the one line `0::/path`; with v1 or hybrid mounts the name=systemd line carries the same unit path.
	const line =
		lines.find((l) => l.startsWith("0::")) ??
		lines.find((l) => l.includes("name=systemd")) ??
		lines.at(-1);
	if (line === undefined) return host;
	const path = line.slice(line.indexOf(":", line.indexOf(":") + 1) + 1);
	const segments = path
		.split("/")
		.filter((s) => s !== "")
		.map((s) => unescapeUnit(s).slice(0, 200));
	for (const segment of segments) {
		const docker = /^docker-([0-9a-f]{64})\.scope$/.exec(segment);
		if (docker?.[1]) return { kind: "container", name: docker[1].slice(0, 12) };
	}
	for (const segment of segments) {
		const vm = /^machine-qemu-\d+-(.+)\.scope$/.exec(segment);
		if (vm?.[1]) return { kind: "vm", name: cleanText(vm[1], 100) };
	}
	for (const segment of segments) {
		if (/^user-\d{1,10}\.slice$/.test(segment))
			return { kind: "user", name: segment };
	}
	for (const segment of segments) {
		if (/^[^/]+\.(?:service|scope|socket|mount|timer)$/.test(segment))
			return { kind: "unit", name: cleanText(segment, 100) };
	}
	// cgroupfs driver: /docker/<64 hex> and nothing below it. Last on purpose: a host that itself runs inside a container
	// (the dev target) has `/docker/<outer id>/system.slice/neo.service`, which is the unit, not the outer container.
	const at = segments.indexOf("docker");
	const bare = at >= 0 ? /^([0-9a-f]{64})$/.exec(segments[at + 1] ?? "") : null;
	if (bare?.[1]) return { kind: "container", name: bare[1].slice(0, 12) };
	return host;
}

/** Account names by number, from the text of /etc/passwd (the first entry of a number wins). */
export function parsePasswd(text: string): Map<number, string> {
	const names = new Map<number, string>();
	for (const line of text.split("\n")) {
		const parts = line.split(":");
		const name = parts[0];
		const uid = parts[2];
		if (!name || uid === undefined || !/^\d{1,10}$/.test(uid)) continue;
		if (!names.has(Number(uid))) names.set(Number(uid), name);
	}
	return names;
}

/** Runs `fn` over `items`, at most `width` at a time, results in order. */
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

interface Sample {
	pid: number;
	stat: StatFields;
	at: number;
}

async function sampleAll(
	deps: ProcDeps,
	pids: number[],
): Promise<Map<number, Sample>> {
	const found = await mapLimit(
		pids,
		deps.limits.procConcurrency,
		async (pid): Promise<Sample | null> => {
			const raw = await readBounded(
				join(deps.procRoot, String(pid), "stat"),
				deps.limits.procStatBytes,
			);
			if (raw === null) return null;
			const stat = parseStat(raw.toString("utf8"), pid);
			return stat === null ? null : { pid, stat, at: deps.monotonic() };
		},
	);
	const map = new Map<number, Sample>();
	for (const sample of found) if (sample) map.set(sample.pid, sample);
	return map;
}

/** `KernelPageSize: 4 kB` of the first mapping of this process, in bytes; 4096 when it cannot be read. */
async function pageSizeOf(deps: ProcDeps): Promise<number> {
	const raw = await readBounded(join(deps.procRoot, "self", "smaps"), 4096);
	const match = /KernelPageSize:\s+(\d{1,6}) kB/.exec(raw?.toString() ?? "");
	const kb = match?.[1] ? Number(match[1]) : 0;
	return kb > 0 ? kb * 1024 : 4096;
}

async function memTotalOf(deps: ProcDeps): Promise<number> {
	const raw = await readBounded(join(deps.procRoot, "meminfo"), 4096);
	const match = /^MemTotal:\s+(\d{1,15}) kB/m.exec(raw?.toString() ?? "");
	return match?.[1] ? Number(match[1]) * 1024 : 0;
}

interface Candidate {
	pid: number;
	stat: StatFields;
	cpuPct: number;
	rssBytes: number;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

export function createProcModule(
	deps: ProcDeps,
): OpsModule & { ops: Pick<Handlers, "proc.top"> } {
	async function top(args: ProcTopArgs): Promise<ProcTopResult> {
		const { limits } = deps;
		const entries = await readdir(deps.procRoot, { withFileTypes: true });
		const all = entries
			.filter((e) => e.isDirectory() && /^[1-9]\d{0,9}$/.test(e.name))
			.map((e) => Number(e.name))
			.sort((a, b) => a - b);
		const truncated = all.length > limits.procMaxExamined;
		const pids = all.slice(0, limits.procMaxExamined);

		const pageSize = await pageSizeOf(deps);
		const first = await sampleAll(deps, pids);
		await deps.sleep(limits.procSamplePauseMs);
		const second = await sampleAll(deps, [...first.keys()]);

		const candidates: Candidate[] = [];
		let windowMs = 0;
		for (const [pid, after] of second) {
			const before = first.get(pid);
			let cpuPct = 0;
			if (before && before.stat.startTime === after.stat.startTime) {
				const elapsed = after.at - before.at;
				windowMs = Math.max(windowMs, elapsed);
				const delta = Math.max(0, after.stat.ticks - before.stat.ticks);
				if (elapsed > 0)
					cpuPct = Math.min(
						100_000,
						round1((delta / CLOCK_TICKS / (elapsed / 1000)) * 100),
					);
			}
			candidates.push({
				pid,
				stat: after.stat,
				cpuPct,
				rssBytes: after.stat.rssPages * pageSize,
			});
		}
		// Largest first; a tie goes to the larger of the other measure and then to the lower number, so the order is stable.
		const key = (c: Candidate, sort: ProcSort) =>
			sort === "cpu" ? c.cpuPct : c.rssBytes;
		const other: ProcSort = args.sort === "cpu" ? "mem" : "cpu";
		candidates.sort(
			(a, b) =>
				key(b, args.sort) - key(a, args.sort) ||
				key(b, other) - key(a, other) ||
				a.pid - b.pid,
		);

		const passwdRaw = await readBounded(
			deps.passwdFile,
			limits.procPasswdBytes,
		);
		const users = parsePasswd(passwdRaw?.toString("utf8") ?? "");

		// A few more than asked for: a process that ended since the second read is skipped, not an error.
		const wanted = candidates.slice(0, args.limit + 10);
		const rows = await mapLimit(
			wanted,
			limits.procConcurrency,
			async (c): Promise<ProcessRow | null> => {
				const dir = join(deps.procRoot, String(c.pid));
				const uid = await deps.ownerOf(dir);
				if (uid === null) return null;
				const [cmd, cgroup] = await Promise.all([
					readBounded(join(dir, "cmdline"), limits.procCmdlineBytes),
					readBounded(join(dir, "cgroup"), limits.procCgroupBytes),
				]);
				const name = cleanText(c.stat.comm, 64);
				const words = cmd === null ? [] : cmd.toString("utf8").split("\0");
				// A program that rewrote its title pads it with NULs: every trailing empty string goes, so a one-word title
				// is still one word. An empty argument in the middle is real and stays.
				while (words.at(-1) === "") words.pop();
				// An empty command line is a kernel thread (or a zombie): the kernel's name in brackets, like `ps`.
				const command =
					words.length === 0 || words.every((w) => w === "")
						? cleanText(`[${c.stat.comm}]`, 200)
						: redactCommandLine(words);
				return {
					pid: c.pid,
					user: cleanText(users.get(uid) ?? String(uid), 32),
					name: name === "" ? "?" : name,
					command,
					cpuPct: c.cpuPct,
					rssBytes: c.rssBytes,
					scope: scopeOf(cgroup?.toString("utf8") ?? null),
				};
			},
		);
		return {
			sort: args.sort,
			sampledAt: deps.now(),
			windowMs: Math.round(windowMs),
			cpuCount: Math.max(1, deps.cpuCount()),
			memTotalBytes: await memTotalOf(deps),
			totalProcesses: second.size,
			truncated,
			processes: rows
				.filter((r): r is ProcessRow => r !== null)
				.slice(0, args.limit),
		};
	}
	return { ops: { "proc.top": top }, unitNames: [] };
}

export const defaultProcModule = (): ReturnType<typeof createProcModule> =>
	createProcModule(defaultProcDeps());
