import {
	type HistoryFile,
	type HistoryNas,
	type HolderCertainty,
	PROC_BRIEF_CHARS,
	PROC_SAMPLE_MAX,
	PROC_USE_FILES_MAX,
	PROCESS_HISTORY_BIGGEST,
	PROCESS_HISTORY_HOLDERS,
	PROCESS_HISTORY_SHARES_MAX,
	type ProcFilesResult,
	type ShareJudgement,
} from "@neo/shared";
import {
	type HistoryStore,
	PruneClock,
	type ShareRow,
	type UserRow,
} from "./history-store.js";
import { judge } from "./judge.js";
import { countsTcp, type Identity, NFS_CLIENT } from "./overview.js";
import type { SamplerTick } from "./sampler.js";
import type { ShareGroup } from "./share-groups.js";
import { sharePathOf } from "./share-path.js";
import {
	type ProgramFile,
	processId,
	RollingWindows,
	type WindowRead,
} from "./windows.js";

/**
 * The history of the process overview (design D4). The sampler's looks are added up by the minute of the wall clock; when
 * the next minute begins, the whole minute is judged once (`judge`, writes with the 35 s before it) and its rows are
 * written. Spans and ages are monotonic, as in the sampler; the wall clock only says which minute a look belongs to, so a
 * clock that steps leaves out minutes or repeats them, and the store takes each minute once.
 *
 * Kept per minute: the shares that had any request, and the biggest programs (`PROCESS_HISTORY_BIGGEST` by disk and
 * network bytes, `PROCESS_HISTORY_HOLDERS` more that only had files open on a share that moved). File names are those on
 * shares; no mount source, no name of a deleted file and no address of a connection. The kernel's own connection to the
 * NAS is one of the programs, without a process.
 */

const MINUTE_MS = 60_000;
const PRUNE_MS = 60 * MINUTE_MS;
/** A look that covers more than this is a gap: none of it counts as measured. */
const MAX_LOOK_MS = 25_000;
/** A process is remembered this long after its last look: the minute and the 35 s before it. */
const REMEMBER_MS = 120_000;
/** And no more processes than this, as the sampler; those of the newest look are always kept. */
const REMEMBER_MAX = 2 * PROC_SAMPLE_MAX;
/** A minute of which less was seen says too little: it is not written. */
const MIN_SECONDS = 10;
/** What a row keeps at most: characters of one path, bytes of its `nas` as stored. Its command is the helper's `brief`. */
const COMMAND_MAX = PROC_BRIEF_CHARS;
const PATH_MAX = 300;
const NAS_JSON_MAX = 1024;
/** The kernel's connection to the NAS gets a row from this many bytes in a minute: less is neod's check and the like. */
const NFS_ROW_MIN = 64 * 1024;
/** The kernel counts CPU time in hundredths of a second. */
const TICK_MS = 10;

export interface RecorderDeps {
	store: Pick<HistoryStore, "write" | "prune">;
	/** What the server's own drives read and write now, in bytes a second; 0 when not known. */
	diskBps?: () => number;
	/** Default `REMEMBER_MAX`; less for a second box, whose processes are what it says they are. */
	maxRemembered?: number;
	/** The most processes one minute adds up, the first to come; default `REMEMBER_MAX`. Less for a second box. */
	maxPerMinute?: number;
	onError?: (error: unknown) => void;
}

/** What was last seen of a process. */
interface Seen {
	who: Identity;
	command: string | null;
	at: number;
}

interface Used {
	readBytes: number;
	writeBytes: number;
	rxBytes: number;
	txBytes: number;
	ticks: number;
	/** By share: files the helper did not list. */
	more: Map<string, number>;
}

interface Minute {
	/** Its start by the wall clock. */
	start: number;
	/** The monotonic time its first look reaches back to: the looks after it are this minute's. */
	since: number;
	measuredMs: number;
	/** Of it: what the share counters cover, and what the processes were compared over. */
	shareMs: number;
	processMs: number;
	diskBytes: number;
	groups: readonly ShareGroup[];
	processes: Map<string, Used>;
	/** The processes of each look, to say how many of a program ran at once. */
	looks: string[][];
	/** What the kernel's connection to the NAS moved. */
	nfs: { rx: number; tx: number };
}

interface NasSum {
	certainty: HolderCertainty;
	/** By place and path: the file, how far it moved, and where its kind ranks. */
	files: Map<string, { file: HistoryFile; moved: number; rank: number }>;
	more: number;
}

interface Row {
	who: Identity;
	used: Omit<Used, "more">;
	processes: number;
	command: string | null;
	/** The bytes of the process the command is of. */
	commandBytes: number;
	nas: Map<string, NasSum>;
}

const RANK: Record<HolderCertainty, number> = {
	likely: 2,
	possible: 1,
	open: 0,
};
const KIND_RANK = { file: 0, folder: 1, cwd: 2 } as const;

/** A program of one app; one that lived too short to be described goes by its name, whatever its app was. */
const rowKey = (who: Identity) =>
	who.described ? who.program : JSON.stringify(["?", who.comm]);

export class ProcessRecorder {
	readonly #deps: RecorderDeps;
	// `since` says where a minute begins; the width only says what is kept, and a late first look reaches further back
	readonly #windows = new RollingWindows(MINUTE_MS + MAX_LOOK_MS);
	readonly #seen = new Map<string, Seen>();
	#minute: Minute | null = null;
	/** The shares of the last look at the files: what a path is in its share is worked out from these. */
	#shares: ProcFilesResult["shares"] = [];
	/** The monotonic time of the prune before: the interval does not go by a wall clock that may step. */
	#prunedAt: number | null = null;
	readonly #clock = new PruneClock();

	constructor(deps: RecorderDeps) {
		this.#deps = deps;
	}

	/** One look of the sampler. Never throws into it. */
	record(tick: SamplerTick): void {
		try {
			this.#record(tick);
		} catch (error) {
			// the text could quote a name: only what kind of error it was
			this.#deps.onError?.(
				new Error(
					`the process history could not be recorded (${error instanceof Error ? error.name : "unknown error"})`,
				),
			);
		}
	}

	#record(tick: SamplerTick): void {
		const { entry } = tick;
		const start = tick.at - (tick.at % MINUTE_MS);
		if (this.#minute && this.#minute.start !== start) {
			const done = this.#minute;
			this.#minute = null;
			// before the new look is added: the window ends with the last look of the minute
			this.#close(done, tick);
		}
		this.#minute ??= {
			start,
			since: entry.from,
			measuredMs: 0,
			shareMs: 0,
			processMs: 0,
			diskBytes: 0,
			groups: tick.groups,
			processes: new Map(),
			looks: [],
			nfs: { rx: 0, tx: 0 },
		};
		this.#add(this.#minute, tick);

		if (this.#prunedAt === null || entry.at - this.#prunedAt >= PRUNE_MS) {
			this.#prunedAt = entry.at;
			const may = this.#clock.check(tick.at, entry.at);
			if (may) this.#deps.store.prune(may.now, may);
		}
	}

	#add(minute: Minute, tick: SamplerTick): void {
		const { entry } = tick;
		this.#windows.add(entry);
		for (const probe of tick.probes) this.#windows.probe(probe.share, probe.at);
		if (entry.files) this.#shares = entry.files.shares;
		minute.groups = tick.groups;

		const ids: string[] = [];
		const perMinute = this.#deps.maxPerMinute ?? REMEMBER_MAX;
		for (const change of entry.changes ?? []) {
			const id = processId(change.pid, change.startTime);
			// processes that come and go without end: the minute holds so many, and the rest are not added up
			if (minute.processes.size >= perMinute && !minute.processes.has(id))
				continue;
			ids.push(id);
			this.#see(id, change.pid, change.startTime, tick);
			const used = this.#used(minute, id);
			used.readBytes += change.readBytes;
			used.writeBytes += change.writeBytes;
			used.ticks += change.ticks;
		}
		minute.looks.push(ids);
		for (const holder of entry.files?.holders ?? []) {
			const used = this.#used(minute, processId(holder.pid, holder.startTime));
			used.more.set(
				holder.share,
				Math.max(holder.more, used.more.get(holder.share) ?? 0),
			);
		}

		const ms = entry.at - entry.from;
		const compared = entry.changes !== null && !entry.gap;
		if ((entry.sharesMs > 0 || compared) && ms <= MAX_LOOK_MS) {
			minute.measuredMs += ms;
			minute.shareMs += entry.sharesMs;
			if (compared) minute.processMs += ms;
			minute.diskBytes += ((this.#deps.diskBps?.() ?? 0) * ms) / 1000;
		}
		if (!entry.gap && ms <= MAX_LOOK_MS)
			this.#addNetwork(minute, tick, ms / 1000);
		this.#addSockets(minute, tick);

		// in the order of the last sighting: the first that stays ends the search
		const max = this.#deps.maxRemembered ?? REMEMBER_MAX;
		for (const [id, seen] of this.#seen) {
			if (seen.at === entry.at) break;
			if (entry.at - seen.at <= REMEMBER_MS && this.#seen.size <= max) break;
			this.#seen.delete(id);
		}
	}

	#see(id: string, pid: number, startTime: number, tick: SamplerTick): void {
		const who = tick.identify(pid, startTime);
		let last = this.#seen.get(id);
		// it replaced itself with another program: nothing of before is its own
		if (last && last.who.comm !== who.comm) last = undefined;
		// set anew below, so that the map stays in the order of the last sighting
		this.#seen.delete(id);
		// what is known of a described process is not given up for less
		if (last?.who.described && !who.described) {
			last.at = tick.entry.at;
			this.#seen.set(id, last);
			return;
		}
		const details = tick.details(pid, startTime);
		const brief = details?.commandPending ? undefined : details?.brief;
		this.#seen.set(id, {
			who,
			command: brief ?? last?.command ?? null,
			at: tick.entry.at,
		});
	}

	#used(minute: Minute, id: string): Used {
		let used = minute.processes.get(id);
		if (!used) {
			used = {
				readBytes: 0,
				writeBytes: 0,
				rxBytes: 0,
				txBytes: 0,
				ticks: 0,
				more: new Map(),
			};
			minute.processes.set(id, used);
		}
		return used;
	}

	/**
	 * A machine's traffic is its qemu's. A container's is its program's when all its processes are one program; with
	 * several programs in it nobody gets it, as it cannot be split.
	 */
	#addNetwork(minute: Minute, tick: SamplerTick, seconds: number): void {
		const add = (id: string, net: { rxBps: number; txBps: number }) => {
			const used = this.#used(minute, id);
			used.rxBytes += net.rxBps * seconds;
			used.txBytes += net.txBps * seconds;
		};
		/** By container id: one process of each program in it. */
		const containers = new Map<string, Map<string, string>>();
		for (const { pid, startTime } of tick.entry.changes ?? []) {
			const scope = tick.details(pid, startTime)?.scope;
			// a process nobody has described may be in any container: its program is its own, and nothing is added to it
			if (!scope) continue;
			const who = tick.identify(pid, startTime);
			if (scope.kind === "container") {
				const programs = containers.get(scope.name) ?? new Map();
				programs.set(who.program, processId(pid, startTime));
				containers.set(scope.name, programs);
			} else if (scope.kind === "vm" && who.comm.startsWith("qemu")) {
				const net = tick.network.get(`vm:${scope.name}`);
				if (net) add(processId(pid, startTime), net);
			}
		}
		for (const [container, programs] of containers) {
			const found = tick.container(container);
			if (programs.size !== 1 || !found?.ownNetwork) continue;
			const net = tick.network.get(`container:${found.name}`);
			const [id] = programs.values();
			if (net && id !== undefined) add(id, net);
		}
	}

	/**
	 * TCP of the host's programs, and of the kernel's connection to the NAS. Already bytes, with their own time: a look
	 * that could not tell whose some of them are adds nothing to any program (`TcpEntry.partial`).
	 */
	#addSockets(minute: Minute, tick: SamplerTick): void {
		const { tcp } = tick.entry;
		if (!tcp) return;
		minute.nfs.rx += tcp.nfs?.rx ?? 0;
		minute.nfs.tx += tcp.nfs?.tx ?? 0;
		if (tcp.partial) return;
		for (const [id, use] of tcp.processes) {
			if (use.rx + use.tx === 0) continue;
			const [pid, startTime] = id.split(":").map(Number) as [number, number];
			const { comm } = tick.identify(pid, startTime);
			const scope = tick.details(pid, startTime)?.scope;
			if (!countsTcp(scope, comm, tick.container)) continue;
			this.#see(id, pid, startTime, tick);
			const used = this.#used(minute, id);
			used.rxBytes += use.rx;
			used.txBytes += use.tx;
		}
	}

	/** Judges the minute as a whole and writes it. `next` is the look that ended it. */
	#close(minute: Minute, next: SamplerTick): void {
		const seconds = Math.min(60, Math.round(minute.measuredMs / 1000));
		if (seconds < MIN_SECONDS) return;
		const known = new Map<string, Identity>();
		const memberOf = (pid: number, startTime: number): Identity => {
			const id = processId(pid, startTime);
			let who = known.get(id) ?? this.#seen.get(id)?.who;
			// described only now, with the look after. Without details there is nothing new to learn, and there may be
			// thousands of processes nobody has described.
			if (!who || (!who.described && next.details(pid, startTime))) {
				const later = next.identify(pid, startTime);
				if (later.described || !who) who = later;
			}
			known.set(id, who);
			return who;
		};
		const read = this.#windows.read(minute.groups, memberOf, {
			since: minute.since,
			sums: false,
		});
		if (!read) return;
		const judgements = judge(read.window);
		const shares = read.window.shares.flatMap((s, i): ShareRow[] =>
			s.readBytes + s.writeBytes + s.dataOps + s.listOps + s.checkOps > 0
				? [
						{
							share: s.share,
							readBytes: s.readBytes,
							writeBytes: s.writeBytes,
							dataOps: s.dataOps,
							listOps: s.listOps,
							checkOps: s.checkOps,
							// a probe at the edge is in two windows; no more of them than the share was asked
							neodChecks: Math.min(s.neodChecks, s.checkOps),
							named: judgements[i]?.named ?? "nobody",
							partial: judgements[i]?.partial ?? true,
						},
					]
				: [],
		);
		this.#deps.store.write({
			minute: minute.start,
			seconds,
			shareSeconds: Math.min(seconds, Math.round(minute.shareMs / 1000)),
			processSeconds: Math.min(seconds, Math.round(minute.processMs / 1000)),
			processesPartial: read.window.partial || read.window.ioHeldUp === true,
			diskBytes: Math.round(minute.diskBytes),
			shares,
			users: this.#users(minute, memberOf, read, judgements),
		});
	}

	#users(
		minute: Minute,
		memberOf: (pid: number, startTime: number) => Identity,
		read: WindowRead,
		judgements: readonly ShareJudgement[],
	): UserRow[] {
		const rows = new Map<string, Row>();
		/** By the program key the judgement names holders with, and the files the helper left out. */
		const programs = new Map<string, { row: Row; more: Map<string, number> }>();
		/** Worked out once a process: it is asked for again for every look the process was in. */
		const members = new Map<string, ReturnType<typeof place>>();
		const member = (id: string): ReturnType<typeof place> => {
			let found = members.get(id);
			if (!found) {
				found = place(id);
				members.set(id, found);
			}
			return found;
		};
		const place = (id: string) => {
			const [pid, startTime] = id.split(":").map(Number) as [number, number];
			const who = memberOf(pid, startTime);
			const key = rowKey(who);
			let row = rows.get(key);
			if (!row) {
				row = {
					who,
					used: {
						readBytes: 0,
						writeBytes: 0,
						rxBytes: 0,
						txBytes: 0,
						ticks: 0,
					},
					processes: 0,
					command: null,
					commandBytes: -1,
					nas: new Map(),
				};
				rows.set(key, row);
			}
			let program = programs.get(who.program);
			if (!program) {
				program = { row, more: new Map() };
				programs.set(who.program, program);
			}
			return { row, program };
		};
		const describe = (row: Row, id: string, bytes: number) => {
			const command = this.#seen.get(id)?.command ?? null;
			if (command === null || !row.who.described) return;
			if (bytes <= row.commandBytes) return;
			row.command = [...command].slice(0, COMMAND_MAX).join("");
			row.commandBytes = bytes;
		};

		for (const [id, used] of minute.processes) {
			const { row, program } = member(id);
			row.used.readBytes += used.readBytes;
			row.used.writeBytes += used.writeBytes;
			row.used.rxBytes += used.rxBytes;
			row.used.txBytes += used.txBytes;
			row.used.ticks += used.ticks;
			describe(row, id, used.readBytes + used.writeBytes);
			for (const [share, more] of used.more)
				program.more.set(share, Math.max(more, program.more.get(share) ?? 0));
		}
		for (const look of minute.looks) {
			const running = new Map<Row, number>();
			for (const id of look) {
				const { row } = member(id);
				running.set(row, (running.get(row) ?? 0) + 1);
			}
			for (const [row, n] of running)
				row.processes = Math.max(row.processes, n);
		}

		for (const judgement of judgements) {
			// a share that only neod's own check touched says nothing about who has its files open
			if (judgement.traffic !== "data" && judgement.traffic !== "requests")
				continue;
			for (const holder of judgement.holders) {
				// named for a write that is still going out, and gone before this minute began
				if (!programs.has(holder.key))
					for (const [id, seen] of this.#seen)
						if (seen.who.program === holder.key) {
							describe(member(id).row, id, 0);
							break;
						}
				const program = programs.get(holder.key);
				if (!program) continue;
				this.#addHeld(
					program.row,
					judgement.share,
					holder.certainty,
					read.files.get(judgement.share)?.get(holder.key) ?? [],
					program.more.get(judgement.share) ?? 0,
				);
			}
		}
		const { rx, tx } = minute.nfs;
		if (rx + tx >= NFS_ROW_MIN)
			rows.set(NFS_CLIENT.program, {
				who: NFS_CLIENT,
				used: {
					readBytes: 0,
					writeBytes: 0,
					rxBytes: rx,
					txBytes: tx,
					ticks: 0,
				},
				processes: 1,
				command: null,
				commandBytes: -1,
				nas: new Map(),
			});
		return pick([...rows.values()]);
	}

	#addHeld(
		row: Row,
		share: string,
		certainty: HolderCertainty,
		files: readonly ProgramFile[],
		more: number,
	): void {
		let sum = row.nas.get(share);
		if (!sum) {
			sum = { certainty, files: new Map(), more: 0 };
			row.nas.set(share, sum);
		}
		if (RANK[certainty] > RANK[sum.certainty]) sum.certainty = certainty;
		sum.more = Math.max(sum.more, more);
		for (const { held, movedBytesSpan } of files) {
			// a deleted file has no name any more
			if (held.deleted) continue;
			const { path, place } = sharePathOf(held, this.#shares);
			if (!path) continue;
			const id = `${place} ${path}`;
			const known = sum.files.get(id);
			sum.files.set(id, {
				file: { path, place },
				moved: Math.max(movedBytesSpan, known?.moved ?? 0),
				rank: Math.min(KIND_RANK[held.kind], known?.rank ?? KIND_RANK.cwd),
			});
		}
	}
}

/** `text` in at most `max` characters; the middle goes, as a path says the most at its ends. */
function cutMiddle(text: string, max: number): string {
	const chars = [...text];
	if (chars.length <= max) return text;
	const head = Math.ceil((max - 1) / 2);
	return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - (max - 1 - head)).join("")}`;
}

/**
 * The files that moved first, then regular files, folders, working folders; at most five a share, and `NAS_JSON_MAX`
 * bytes as stored: every share gets its first file before any gets its second, and what does not fit is counted.
 */
function nasOf(row: Row): HistoryNas[] {
	const shares = [...row.nas]
		.sort(
			([a, x], [b, y]) =>
				RANK[y.certainty] - RANK[x.certainty] || a.localeCompare(b),
		)
		.slice(0, PROCESS_HISTORY_SHARES_MAX)
		.map(([share, sum]) => ({
			entry: {
				share,
				certainty: sum.certainty,
				files: [] as HistoryFile[],
				more: sum.files.size + sum.more,
			},
			files: [...sum.files.values()]
				.sort((a, b) => b.moved - a.moved || a.rank - b.rank)
				.slice(0, PROC_USE_FILES_MAX)
				.map(({ file }) => ({
					...file,
					path: cutMiddle(file.path, PATH_MAX),
				})),
		}));
	const nas = shares.map((s) => s.entry);
	const over = () => Buffer.byteLength(JSON.stringify(nas)) > NAS_JSON_MAX;
	// long names of share groups alone could fill it
	while (nas.length > 0 && over()) nas.pop();
	for (let i = 0; i < PROC_USE_FILES_MAX; i += 1)
		for (const [j, entry] of nas.entries()) {
			const file = shares[j]?.files[i];
			if (!file) continue;
			entry.files.push(file);
			entry.more -= 1;
			if (!over()) continue;
			entry.files.pop();
			entry.more += 1;
		}
	return nas;
}

const total = ({ used }: Row) =>
	used.readBytes + used.writeBytes + used.rxBytes + used.txBytes;
const surest = (row: Row) =>
	Math.max(-1, ...[...row.nas.values()].map((n) => RANK[n.certainty]));

/** The biggest by disk and network bytes, and beside them holders of a moved share, the surest first. */
function pick(rows: Row[]): UserRow[] {
	const biggest = rows
		.filter((row) => total(row) >= 1)
		.sort((a, b) => total(b) - total(a) || surest(b) - surest(a))
		.slice(0, PROCESS_HISTORY_BIGGEST);
	const taken = new Set(biggest);
	const holders = rows
		.filter((row) => row.nas.size > 0 && !taken.has(row))
		.sort((a, b) => surest(b) - surest(a) || total(b) - total(a))
		.slice(0, PROCESS_HISTORY_HOLDERS);
	return [...biggest, ...holders].map((row) => {
		const { who, used } = row;
		const nas = nasOf(row);
		return {
			appKind: who.described ? who.app.kind : "unknown",
			app: who.described ? who.app.name : "",
			service: who.described ? who.app.service : null,
			program: who.comm,
			// a writer that ended before the minute ran in none of its looks
			processes: Math.max(1, row.processes),
			command: row.command,
			readBytes: Math.round(used.readBytes),
			writeBytes: Math.round(used.writeBytes),
			netRxBytes: Math.round(used.rxBytes),
			netTxBytes: Math.round(used.txBytes),
			cpuMs: used.ticks * TICK_MS,
			nas: nas.length > 0 ? nas : null,
		};
	});
}
