import { open, readdir, stat } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";
import {
	NeoError,
	PROC_BRIEF_CHARS,
	PROC_COMMAND_CHARS,
	type ProcCounters,
	type ProcDetails,
	type ProcessRow,
	type ProcessScope,
	type ProcIo,
	type ProcSampleArgs,
	type ProcSampleResult,
	type ProcSort,
	type ProcTopArgs,
	type ProcTopResult,
} from "@neo/shared";
import { HeldUpReads } from "./held-up.js";
import { FIXED, LIMITS } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import {
	briefCommandLine,
	cleanText,
	redactCommandLine,
} from "./proc-redact.js";

/**
 * `proc.top`: the busiest processes of the host, for the Processes tab of the Activity app. `proc.sample`: the counters of
 * every process, for the process overview (the server compares two looks). Both READ-ONLY and parameter-poor (a sort order
 * and a count, or a list of process numbers, all checked by the schema): they never signal, renice or write anything, and no
 * part of a request reaches a path or a program.
 *
 * What is read, per process, from /proc (never `environ`, `fd`, `maps`, `mem` or `root`): `stat` (name, parent, flags, page
 * faults, CPU times, resident pages, start time), `io` (`proc.sample` only: bytes read and written), and for the rows of
 * `proc.top` or the described processes of `proc.sample` the owner of the `/proc/<pid>` folder (the user), `cmdline`
 * (redacted) and `cgroup` (the scope). Process numbers come from listing /proc and only a plain decimal name of a real
 * directory counts, so a link or a name with other characters is never opened. The unit keeps `ProtectProc=invisible` like
 * every other unit: hidepid exempts the group of the mount (gid 0) and the helper runs as Group=root, so it sees every
 * process. `io` of another user's process needs CAP_SYS_PTRACE, which the helper has since the busy-share refusal of
 * mount.stop (see mounts.ts findHolders). With it the helper could read the `environ` and `maps` of any process; this code
 * never asks for them, and the file-name tests in proc.test.ts and proc-access.test.ts are now the only barrier.
 *
 * `cmdline` and `io` can wait for as long as a NAS is gone (a process that maps a file of a hung share keeps its memory
 * map locked), so both are read through `HeldUpReads`: never more than two `cmdline` and eight `io` out, and an answer goes without what
 * did not come back.
 *
 * CPU share of `proc.top`: the helper holds no state, so one call reads every `stat` twice, `procSamplePauseMs` apart, and
 * reports the share of one core used in between (100 = one core; several threads can exceed it). A process that began or
 * was replaced by one with the same number between the reads (its start time differs) shows 0.
 */

/** Ticks per second of the CPU times in `stat`. Fixed at 100 on every Linux the installer supports. */
const CLOCK_TICKS = 100;
/** `stat` field 9: a kernel thread. */
const PF_KTHREAD = 0x0020_0000;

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
	/** The process numbers `<procRoot>` lists now. */
	listPids: (procRoot: string) => Promise<number[]>;
	limits: {
		procMaxExamined: number;
		procStatBytes: number;
		procCgroupBytes: number;
		procCmdlineBytes: number;
		procPasswdBytes: number;
		procSamplePauseMs: number;
		procConcurrency: number;
		procIoBytes: number;
		procSampleMinGapMs: number;
		procDeadlineMs: number;
	};
}

/** The processes of /proc in order. Only a plain decimal name of a real directory counts: no link, no other name. */
export async function listPids(procRoot: string): Promise<number[]> {
	const entries = await readdir(procRoot, { withFileTypes: true });
	return entries
		.filter((e) => e.isDirectory() && /^[1-9]\d{0,9}$/.test(e.name))
		.map((e) => Number(e.name))
		.sort((a, b) => a - b);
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
	listPids,
	limits: LIMITS,
});

/** The first `max` bytes of a file; null when it cannot be read (a process that ended is not an error). */
export async function readBounded(
	path: string,
	max: number,
): Promise<Buffer | null> {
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
	/** What `proc.sample` needs on top; null when the field is not a number (`proc.top` does not ask for them). */
	ppid: number | null;
	flags: number | null;
	minflt: number | null;
	cminflt: number | null;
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
		ppid: num(4),
		flags: num(9),
		minflt: num(10),
		cminflt: num(11),
	};
}

/**
 * `read_bytes` and `write_bytes` of an `io` text; null unless both are there as exact numbers. Anchored: the line
 * `cancelled_write_bytes` ends the same way.
 */
export function parseIo(text: string): ProcIo | null {
	const read = /^read_bytes: (\d{1,16})$/m.exec(text)?.[1];
	const written = /^write_bytes: (\d{1,16})$/m.exec(text)?.[1];
	if (read === undefined || written === undefined) return null;
	const io = { readBytes: Number(read), writeBytes: Number(written) };
	return Number.isSafeInteger(io.readBytes) &&
		Number.isSafeInteger(io.writeBytes)
		? io
		: null;
}

/** The arguments of the bytes of `cmdline`; empty for a kernel thread (or a zombie) and what could not be read. */
function argumentsOf(cmdline: Buffer | null): string[] {
	const words = cmdline === null ? [] : cmdline.toString("utf8").split("\0");
	// A program that rewrote its title pads it with NULs: every trailing empty string goes, so a one-word title
	// is still one word. An empty argument in the middle is real and stays.
	while (words.at(-1) === "") words.pop();
	return words.every((w) => w === "") ? [] : words;
}

/** The command line of the answer: redacted, or the kernel's name in brackets, like `ps`. */
function commandOf(words: string[], comm: string, cut: boolean): string {
	return words.length === 0
		? cleanText(`[${comm}]`, PROC_COMMAND_CHARS)
		: redactCommandLine(words, PROC_COMMAND_CHARS, cut);
}

/** What the history keeps of it: see `briefCommandLine`. */
function briefOf(words: string[], comm: string): string {
	return words.length === 0
		? cleanText(`[${comm}]`, PROC_BRIEF_CHARS)
		: briefCommandLine(words);
}

/**
 * Runs a read-only operation whose data is private (command lines, file names): an unexpected error leaves as a fixed
 * sentence, so nothing it could quote reaches the caller or the journal.
 */
export async function withoutDetail<T>(
	message: string,
	run: () => Promise<T>,
): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof NeoError) throw error;
		throw new NeoError("INTERNAL", message);
	}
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
export async function mapLimit<T, R>(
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

/** What one look of `proc.sample` holds before the details of a call are added. */
type Look = Omit<ProcSampleResult, "details">;

export function createProcModule(
	deps: ProcDeps,
): OpsModule & { ops: Pick<Handlers, "proc.top" | "proc.sample"> } {
	// `io` is read of every process: more places, so that the look is not read two by two
	const held = { cmdline: new HeldUpReads(2), io: new HeldUpReads(8) };
	/** A file of a process that can wait; null when it was not read by `until` or cannot be read. */
	async function guarded(
		kind: keyof typeof held,
		path: string,
		max: number,
		until: number,
	): Promise<{ value: Buffer | null } | null> {
		return held[kind].run(
			path,
			() => readBounded(path, max),
			() => until - deps.monotonic(),
		);
	}
	// once, when the helper starts: os.cpus() reads the frequency files of every processor under /sys on each call
	const cpuCount = Math.max(1, deps.cpuCount());
	const usersByUid = async (): Promise<Map<number, string>> => {
		const raw = await readBounded(deps.passwdFile, deps.limits.procPasswdBytes);
		return parsePasswd(raw?.toString("utf8") ?? "");
	};

	async function takeLook(): Promise<Look> {
		const { limits } = deps;
		const started = deps.monotonic();
		const late = () => deps.monotonic() >= started + limits.procDeadlineMs;
		const listed = await deps.listPids(deps.procRoot);
		const pids = listed.slice(0, limits.procMaxExamined);
		let truncated = listed.length > pids.length;
		let ioHeldUp = false;
		const pageSize = await pageSizeOf(deps);

		const read = await mapLimit(
			pids,
			limits.procConcurrency,
			async (pid): Promise<ProcCounters | null> => {
				if (late()) {
					truncated = true;
					return null;
				}
				const dir = join(deps.procRoot, String(pid));
				const raw = await readBounded(join(dir, "stat"), limits.procStatBytes);
				if (raw === null) return null;
				const stat = parseStat(raw.toString("utf8"), pid);
				if (stat === null) return null;
				const { ppid, flags, minflt, cminflt } = stat;
				if (
					ppid === null ||
					flags === null ||
					minflt === null ||
					cminflt === null
				)
					return null;
				const rssBytes = stat.rssPages * pageSize;
				const faults = minflt + cminflt;
				if (
					![ppid, rssBytes, faults, stat.ticks, stat.startTime].every(
						Number.isSafeInteger,
					)
				)
					return null;
				const read = await guarded(
					"io",
					join(dir, "io"),
					limits.procIoBytes,
					started + limits.procDeadlineMs,
				);
				// held up is not the same as unreadable: neod could not look at this one. Not `truncated`: the list is whole
				if (read === null) ioHeldUp = true;
				const io = read?.value ?? null;
				const name = cleanText(stat.comm, 64);
				return {
					pid,
					startTime: stat.startTime,
					ppid,
					name: name === "" ? "?" : name,
					ticks: stat.ticks,
					rssBytes,
					kernel: Math.floor(flags / PF_KTHREAD) % 2 === 1,
					faults,
					childFaults: cminflt,
					ended: false,
					io: io === null ? null : parseIo(io.toString("utf8")),
				};
			},
		);
		// Listed again after the reads: a child that was read and then reaped is told apart from one that lives, so the
		// server does not count its bytes twice when the parent's counters were read after.
		const still = new Set(await deps.listPids(deps.procRoot));
		const processes = read
			.filter((p): p is ProcCounters => p !== null)
			.map((p) => ({ ...p, ended: !still.has(p.pid) }));
		return {
			sampledAt: deps.now(),
			monotonicMs: Math.round(started),
			cpuCount,
			memTotalBytes: await memTotalOf(deps),
			totalProcesses: processes.length,
			truncated,
			...(ioHeldUp ? { ioHeldUp } : {}),
			processes,
		};
	}

	/** The last look; one that is younger than the gap answers the next call, also one that is still being taken. */
	let last: { at: number; look: Promise<Look> } | null = null;
	function look(): Promise<Look> {
		const at = deps.monotonic();
		if (last && at - last.at < deps.limits.procSampleMinGapMs) return last.look;
		const next = { at, look: takeLook() };
		last = next;
		next.look.catch(() => {
			if (last === next) last = null;
		});
		return next.look;
	}

	/**
	 * User, command line and scope of the asked processes that are still the ones of the look. Past the call's deadline a
	 * process goes without (the server asks again). One whose command line did not come back has user and scope, which do
	 * not wait, and `commandPending`.
	 */
	/** The read filled its whole size, so the command line may go on behind it. */
	const filled = (cmdline: Buffer | null): boolean =>
		cmdline !== null && cmdline.length >= deps.limits.procCmdlineBytes;

	async function detailsOf(
		pids: number[],
		processes: ProcCounters[],
		until: number,
	): Promise<ProcDetails[]> {
		const { limits } = deps;
		const byPid = new Map(processes.map((p) => [p.pid, p]));
		const wanted = [...new Set(pids)].flatMap((pid) => byPid.get(pid) ?? []);
		if (wanted.length === 0) return [];
		const users = await usersByUid();
		const found = await mapLimit(
			wanted,
			limits.procConcurrency,
			async (p): Promise<ProcDetails | null> => {
				if (deps.monotonic() >= until) return null;
				const dir = join(deps.procRoot, String(p.pid));
				const uid = await deps.ownerOf(dir);
				if (uid === null) return null;
				const [line, cgroup] = await Promise.all([
					guarded(
						"cmdline",
						join(dir, "cmdline"),
						limits.procCmdlineBytes,
						until,
					),
					readBounded(join(dir, "cgroup"), limits.procCgroupBytes),
				]);
				// Read again, after the two files: they belong to this process only when the number was not used again.
				const raw = await readBounded(join(dir, "stat"), limits.procStatBytes);
				const stat = raw && parseStat(raw.toString("utf8"), p.pid);
				if (stat?.startTime !== p.startTime) return null;
				const words = argumentsOf(line?.value ?? null);
				return {
					pid: p.pid,
					startTime: p.startTime,
					user: cleanText(users.get(uid) ?? String(uid), 32),
					command:
						line === null
							? ""
							: commandOf(words, stat.comm, filled(line.value)),
					brief: line === null ? "" : briefOf(words, stat.comm),
					scope: scopeOf(cgroup?.toString("utf8") ?? null),
					...(line === null ? { commandPending: true } : {}),
				};
			},
		);
		return found.filter((d): d is ProcDetails => d !== null);
	}

	function sample(args: ProcSampleArgs): Promise<ProcSampleResult> {
		return withoutDetail("The processes could not be read", async () => {
			const until = deps.monotonic() + deps.limits.procDeadlineMs;
			const taken = await look();
			return {
				...taken,
				details: await detailsOf(args.describe, taken.processes, until),
			};
		});
	}

	async function top(args: ProcTopArgs): Promise<ProcTopResult> {
		const { limits } = deps;
		const all = await deps.listPids(deps.procRoot);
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

		const users = await usersByUid();

		// A few more than asked for: a process that ended since the second read is skipped, not an error.
		const wanted = candidates.slice(0, args.limit + 10);
		const until = deps.monotonic() + limits.procDeadlineMs;
		const rows = await mapLimit(
			wanted,
			limits.procConcurrency,
			async (c): Promise<ProcessRow | null> => {
				const dir = join(deps.procRoot, String(c.pid));
				const uid = await deps.ownerOf(dir);
				if (uid === null) return null;
				const [line, cgroup] = await Promise.all([
					guarded(
						"cmdline",
						join(dir, "cmdline"),
						limits.procCmdlineBytes,
						until,
					),
					readBounded(join(dir, "cgroup"), limits.procCgroupBytes),
				]);
				const name = cleanText(c.stat.comm, 64);
				return {
					pid: c.pid,
					user: cleanText(users.get(uid) ?? String(uid), 32),
					name: name === "" ? "?" : name,
					// a command line that did not come back: the name in brackets, as for one that cannot be read
					command: commandOf(
						argumentsOf(line?.value ?? null),
						c.stat.comm,
						filled(line?.value ?? null),
					),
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
			cpuCount,
			memTotalBytes: await memTotalOf(deps),
			totalProcesses: second.size,
			truncated,
			processes: rows
				.filter((r): r is ProcessRow => r !== null)
				.slice(0, args.limit),
		};
	}
	return { ops: { "proc.top": top, "proc.sample": sample }, unitNames: [] };
}

export const defaultProcModule = (): ReturnType<typeof createProcModule> =>
	createProcModule(defaultProcDeps());
