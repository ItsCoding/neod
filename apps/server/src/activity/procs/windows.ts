import type { HeldFile, MountName, ProcFilesResult } from "@neo/shared";
import type { ShareDelta } from "../../storage/nfs-activity.js";
import type { ProcessChange } from "./ended.js";
import {
	type JudgeProgram,
	type JudgeShare,
	type JudgeWindow,
	type MovedFile,
	oncePerPath,
	WRITE_BACK_MS,
} from "./judge.js";
import type { ShareGroup } from "./share-groups.js";
import type { TcpEntry, TcpUse } from "./tcp.js";

/**
 * The looks of the sampler, kept as long as a judgement needs them, and summed into what `judge` reads: the window itself,
 * and for writes the `WRITE_BACK_MS` before it. The live view uses a window of `LIVE_WINDOW_MS`, the history a minute.
 */

export const LIVE_WINDOW_MS = 6000;
/** Looks are not exactly on time: one this close to where the window begins belongs before it. */
const EDGE_MS = 500;
/** neod's probe is reported as it starts; the request it raises is counted a moment later, perhaps a look later. */
export const CHECK_SLACK_MS = 2000;

/** What one process holds on one share group at a look at the files. */
export interface LookHolder {
	pid: number;
	startTime: number;
	/** The share group's label. */
	share: string;
	held: (HeldFile & { device: string })[];
	/** How far the positions moved since the look before (`movedBytes`). */
	moved: MovedFile[];
	/** The paths (mount point and path below) that the look before had too: their movement is known. */
	seen: ReadonlySet<string>;
	/** Files that are not in `held`. */
	more: number;
}

export interface FilesLook {
	at: number;
	holders: LookHolder[];
	/** Of the `proc.files` answer: what a path is in its share is worked out from these (`sharePathOf`). */
	shares: ProcFilesResult["shares"];
	truncated: boolean;
}

/** What happened between one look and the next. */
export interface SamplerEntry {
	/** Monotonic time, like every time in here. */
	from: number;
	at: number;
	/** The time the bytes and ticks of `changes` cover. */
	procMs: number;
	/** The time the numbers of `shares` cover; 0 when there are none. */
	sharesMs: number;
	/** There was no process look to compare with: no process rate reaches back to here. */
	gap: boolean;
	shares: ReadonlyMap<string, ShareDelta>;
	/** Null: the processes could not be read. */
	changes: readonly ProcessChange[] | null;
	/** Of the process look. */
	truncated: boolean;
	/** A process of that look has no disk counters because the read did not come back. */
	ioHeldUp?: boolean;
	files: FilesLook | null;
	/** A call of the helper failed. */
	failed: boolean;
	/** What the TCP sockets moved; null or absent when they were not listed. */
	tcp?: TcpEntry | null;
}

export interface Probe {
	share: MountName;
	at: number;
}

export interface ProgramFile {
	held: HeldFile & { device: string };
	access: HeldFile["access"];
	inWindow: boolean;
	movedBytes: number;
	movedBytesSpan: number;
}

/** A process as the window groups it. */
export interface Member {
	/** The key of its program. */
	program: string;
	/** The process name the kernel keeps. */
	comm: string;
	/** Its app is known. One that is not stands alone, and could belong to any program of its name. */
	described: boolean;
}

export interface WindowRead {
	/** The time the window covers, by the server's clock. */
	ms: number;
	/** The time the process numbers cover. */
	procMs: number;
	/** The time the share numbers cover. */
	sharesMs: number;
	window: JudgeWindow;
	/** By `processId`, summed over the window. */
	processes: Map<
		string,
		{ readBytes: number; writeBytes: number; ticks: number }
	>;
	/** TCP of the window; see `TcpEntry`. */
	tcp: {
		ms: number;
		/** By `processId`. */
		processes: Map<string, TcpUse>;
		nfs: TcpUse | null;
		partial: boolean;
	};
	/** By share label, then by program: the files it had open in the span. */
	files: Map<string, Map<string, ProgramFile[]>>;
}

export const processId = (pid: number, startTime: number): string =>
	`${pid}:${startTime}`;

export const pathId = (f: { mountPoint: string; below: string }): string =>
	`${f.mountPoint} ${f.below}`;

/** Whether files may be missing that could be read or written: the helper lists the regular files first. */
const cut = (h: LookHolder): boolean =>
	h.more > 0 && h.held.at(-1)?.kind === "file";

export class RollingWindows {
	#entries: SamplerEntry[] = [];
	#probes: Probe[] = [];

	constructor(readonly windowMs: number = LIVE_WINDOW_MS) {}

	add(entry: SamplerEntry): void {
		this.#entries.push(entry);
		const oldest = entry.at - this.windowMs - WRITE_BACK_MS;
		this.#entries = this.#entries.filter((e) => e.at > oldest);
		this.#probes = this.#probes.filter((p) => p.at > oldest - CHECK_SLACK_MS);
	}

	probe(share: MountName, at: number): void {
		this.#probes.push({ share, at });
	}

	/**
	 * The window that ends with the newest look; null before there is one. `memberOf` names the program of a process.
	 * `down`: the processes could not be read just now, so what was held before is not offered as held.
	 * `since`: the window is the looks after this time, not the last `windowMs`: the history's minute is the looks of that
	 * minute, however many there were.
	 */
	read(
		groups: readonly ShareGroup[],
		memberOf: (pid: number, startTime: number) => Member,
		{
			down = false,
			since,
			sums = true,
		}: { down?: boolean; since?: number; sums?: boolean } = {},
	): WindowRead | null {
		const end = this.#entries.at(-1)?.at;
		if (end === undefined) return null;
		const start = since ?? end - this.windowMs;
		const span = this.#entries.filter(
			(e) => e.at > start - WRITE_BACK_MS + EDGE_MS,
		);
		const inWindow = new Set(
			span.filter((e) => e.at > start + (since === undefined ? EDGE_MS : 0)),
		);
		const recent = [...inWindow];

		const shares = groups.map((group): JudgeShare => {
			const sum = (entries: SamplerEntry[], of: keyof ShareDelta) =>
				entries.reduce((n, e) => n + (e.shares.get(group.label)?.[of] ?? 0), 0);
			return {
				share: group.label,
				readBytes: sum(recent, "readBytes"),
				writeBytes: sum(recent, "writeBytes"),
				writeBytesSpan: sum(span, "writeBytes"),
				dataOps: sum(recent, "dataOps"),
				listOps: sum(recent, "listOps"),
				checkOps: sum(recent, "checkOps"),
				neodChecks: this.#probes.filter(
					(p) =>
						group.members.includes(p.share) &&
						p.at > start - CHECK_SLACK_MS &&
						p.at <= end,
				).length,
			};
		});

		// after a look with nothing to compare with, the rates start again: none of them is averaged over it
		const counted = recent.slice(recent.findLastIndex((e) => e.gap) + 1);
		const processes: WindowRead["processes"] = new Map();
		// per process: not for a reader that only judges the shares (`sums`), as it takes every process of every look
		for (const entry of sums ? counted : [])
			for (const c of entry.changes ?? []) {
				const id = processId(c.pid, c.startTime);
				const sum = processes.get(id) ?? {
					readBytes: 0,
					writeBytes: 0,
					ticks: 0,
				};
				sum.readBytes += c.readBytes;
				sum.writeBytes += c.writeBytes;
				sum.ticks += c.ticks;
				processes.set(id, sum);
			}

		const { programs, files } = down
			? { programs: [], files: new Map() }
			: programsOf(span, inWindow, memberOf);
		const partial =
			down ||
			span.some(
				(e) =>
					e.failed ||
					e.truncated ||
					e.files?.truncated === true ||
					e.files?.holders.some(cut) === true,
			) ||
			// data moved and nobody looked at the files
			(shares.some((s) => s.readBytes > 0 || s.writeBytes > 0) &&
				!recent.some((e) => e.files !== null));

		return {
			ms: recent.reduce((n, e) => n + (e.at - e.from), 0),
			procMs: counted.reduce(
				(n, e) => n + (e.changes === null ? 0 : e.procMs),
				0,
			),
			sharesMs: recent.reduce((n, e) => n + e.sharesMs, 0),
			window: {
				shares,
				programs,
				partial,
				ioHeldUp: span.some((e) => e.ioHeldUp === true),
			},
			processes,
			tcp: tcpOf(sums ? recent : []),
			files,
		};
	}
}

/** The TCP bytes of the looks of a window, added up. */
function tcpOf(entries: readonly SamplerEntry[]): WindowRead["tcp"] {
	const sum: WindowRead["tcp"] = {
		ms: 0,
		processes: new Map(),
		nfs: null,
		partial: false,
	};
	const add = (to: TcpUse, more: TcpUse) => {
		to.rx += more.rx;
		to.tx += more.tx;
		return to;
	};
	for (const { tcp } of entries) {
		if (!tcp) continue;
		sum.ms += tcp.ms;
		sum.partial ||= tcp.partial;
		if (tcp.nfs) sum.nfs = add(sum.nfs ?? { rx: 0, tx: 0 }, tcp.nfs);
		for (const [id, use] of tcp.processes)
			sum.processes.set(
				id,
				add(sum.processes.get(id) ?? { rx: 0, tx: 0 }, use),
			);
	}
	return sum;
}

/** The programs that held something on a share in the span, with all their processes' bytes (see `JudgeProgram`). */
function programsOf(
	span: readonly SamplerEntry[],
	inWindow: ReadonlySet<SamplerEntry>,
	memberOf: (pid: number, startTime: number) => Member,
): { programs: JudgeProgram[]; files: WindowRead["files"] } {
	// Programs are those that held something: with nobody, going through every process of every look finds nothing. That
	// is every look of a second box, which has no shares.
	if (!span.some((e) => (e.files?.holders.length ?? 0) > 0))
		return { programs: [], files: new Map() };
	const changed = span.map(
		(e) => new Set((e.changes ?? []).map((c) => processId(c.pid, c.startTime))),
	);
	const holding = new Map<
		string,
		{
			comm: string;
			unknown: boolean;
			shares: Map<string, Map<string, ProgramFile>>;
		}
	>();
	span.forEach((entry, index) => {
		if (!entry.files) return;
		const looked = new Map<
			string,
			{ key: string; share: string; holders: LookHolder[] }
		>();
		for (const holder of entry.files.holders) {
			const { program: key, comm } = memberOf(holder.pid, holder.startTime);
			const program = holding.get(key) ?? {
				comm,
				unknown: false,
				shares: new Map(),
			};
			holding.set(key, program);
			// never in a process look: what it read or wrote is not known
			const id = processId(holder.pid, holder.startTime);
			if (!changed.slice(index).some((ids) => ids.has(id)))
				program.unknown = true;
			const at = `${key}\n${holder.share}`;
			const group = looked.get(at) ?? {
				key,
				share: holder.share,
				holders: [],
			};
			group.holders.push(holder);
			looked.set(at, group);
		}
		const now = inWindow.has(entry);
		for (const { key, share, holders } of looked.values()) {
			const program = holding.get(key);
			if (!program) continue;
			const paths = program.shares.get(share) ?? new Map<string, ProgramFile>();
			program.shares.set(share, paths);
			const held = new Map(
				holders.flatMap((h) => h.held.map((f) => [pathId(f), f] as const)),
			);
			for (const moved of oncePerPath(holders.flatMap((h) => h.moved))) {
				const file = held.get(pathId(moved));
				if (!file) continue;
				const id = `${moved.kind} ${moved.access} ${pathId(moved)}`;
				const sum = paths.get(id) ?? {
					held: file,
					access: moved.access,
					inWindow: false,
					movedBytes: 0,
					movedBytesSpan: 0,
				};
				sum.held = file;
				sum.movedBytesSpan += moved.movedBytes;
				if (now) {
					sum.inWindow = true;
					sum.movedBytes += moved.movedBytes;
				}
				paths.set(id, sum);
			}
		}
	});

	const programs = new Map<string, JudgeProgram>();
	const files: WindowRead["files"] = new Map();
	for (const [key, program] of holding) {
		programs.set(key, {
			key,
			readBytes: 0,
			readOfChildren: 0,
			writeBytes: 0,
			writeBytesSpan: 0,
			writeOfChildrenSpan: 0,
			unknownBytes: program.unknown,
			holds: [...program.shares].map(([share, paths]) => ({
				share,
				files: [...paths.values()].map((f) => ({
					kind: f.held.kind,
					access: f.access,
					inWindow: f.inWindow,
					movedBytes: f.movedBytes,
					movedBytesSpan: f.movedBytesSpan,
				})),
			})),
		});
		for (const [share, paths] of program.shares) {
			const byProgram = files.get(share) ?? new Map<string, ProgramFile[]>();
			files.set(share, byProgram);
			byProgram.set(key, [...paths.values()]);
		}
	}
	// Names of processes that moved bytes and that nobody has described yet: each may belong to a program of its name.
	const loose = new Set<string>();
	for (const entry of span)
		for (const c of entry.changes ?? []) {
			const member = memberOf(c.pid, c.startTime);
			const program = programs.get(member.program);
			if (!program) {
				if (!member.described && c.readBytes + c.writeBytes > 0)
					loose.add(member.comm);
				continue;
			}
			program.writeBytesSpan += c.writeBytes;
			if (c.ofChildren) program.writeOfChildrenSpan += c.writeBytes;
			if (c.unknownBytes) program.unknownBytes = true;
			if (!inWindow.has(entry)) continue;
			program.readBytes += c.readBytes;
			program.writeBytes += c.writeBytes;
			if (c.ofChildren) program.readOfChildren += c.readBytes;
		}
	for (const [key, { comm }] of holding)
		if (loose.has(comm))
			(programs.get(key) as JudgeProgram).unknownBytes = true;
	return { programs: [...programs.values()], files };
}
