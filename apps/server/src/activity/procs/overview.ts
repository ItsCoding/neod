import {
	type NasAnswer,
	NeoError,
	NFS_CLIENT_NAME,
	NFS_CLIENT_PROGRAM,
	PROC_USE_FILES_MAX,
	PROCESSES_LEASE_MS,
	PROCESSES_OVERVIEW_MAX,
	type ProcDetails,
	type ProcessesOverviewEvent,
	type ProcessesOverviewInput,
	type ProcessUse,
	type ProcSampleResult,
	type ShareJudgement,
	type ShareLive,
} from "@neo/shared";
import { answerOf } from "./answer.js";
import { couldBeTraffic, judge } from "./judge.js";
import type { ProcessSampler, SamplerTick, SamplerTimers } from "./sampler.js";
import type { ShareGroup } from "./share-groups.js";
import { sharePathOf } from "./share-path.js";
import {
	type FilesLook,
	type LookHolder,
	type Member,
	type ProgramFile,
	pathId,
	processId,
	type RollingWindows,
	type WindowRead,
} from "./windows.js";

/**
 * What the Processes tab and the NAS part are told: the rows, the shares and the one answer, put together from the
 * sampler's looks. And who may listen: a session holds at most `MAX_PER_SESSION` subscriptions, each with a lease.
 *
 * File names and command lines are in what leaves here: nothing of it goes into a log or an error.
 */

/** What the server knows about a container: names, and whether its network numbers are its own. No mounts. */
export interface ContainerName {
	name: string;
	stack: string | null;
	service: string | null;
	ownNetwork: boolean;
	/** It is in the host's network: what its programs send is read from their sockets. */
	hostNetwork?: boolean;
}

export interface Identity extends Member {
	app: ProcessUse["app"];
	/** What the answer calls it: a machine by its own name. */
	name: string;
}

const HOST: ProcessUse["app"] = { kind: "host", name: "Host", service: null };
/** The kernel's connection to the NAS: no process, but a row and a program of its own. */
export const NFS_CLIENT: Identity = {
	app: { kind: "kernel", name: "Kernel", service: null },
	program: NFS_CLIENT_PROGRAM,
	comm: NFS_CLIENT_NAME,
	described: true,
	name: NFS_CLIENT_NAME,
};
const KERNEL: Identity = {
	app: { kind: "kernel", name: "Kernel", service: null },
	program: "kernel",
	comm: "Kernel",
	described: true,
	name: "Kernel",
};

export function identify(
	process: { pid: number; startTime: number; name: string; kernel: boolean },
	details: ProcDetails | undefined,
	container: (id: string) => ContainerName | undefined,
): Identity {
	if (process.kernel) return KERNEL;
	// Not described yet: on its own, so that it is never added to another program's bytes.
	if (!details)
		return {
			app: HOST,
			program: JSON.stringify([process.pid, process.startTime]),
			comm: process.name,
			described: false,
			name: process.name,
		};
	const { scope } = details;
	let app: ProcessUse["app"] = HOST;
	if (scope.kind === "vm")
		app = { kind: "vm", name: scope.name, service: null };
	else if (scope.kind === "unit" && scope.name.endsWith(".service"))
		app = {
			kind: "service",
			name: scope.name.slice(0, -".service".length),
			service: null,
		};
	else if (scope.kind === "container") {
		const found = container(scope.name);
		app = found?.stack
			? {
					kind: "stack",
					name: found.stack,
					service: found.service ?? found.name,
				}
			: { kind: "container", name: found?.name ?? scope.name, service: null };
	}
	return {
		app,
		program: JSON.stringify([app.kind, app.name, app.service, process.name]),
		comm: process.name,
		described: true,
		name: app.kind === "vm" ? app.name : process.name,
	};
}

/**
 * Whether a process's network is what its own TCP sockets say. Not so inside a container (its totals are the container's,
 * or its sockets are in a network `ss` does not list), except on the host's network; and not for a machine's qemu, which
 * has the machine's totals.
 */
export function countsTcp(
	scope: ProcDetails["scope"] | undefined,
	name: string,
	container: (id: string) => ContainerName | undefined,
): boolean {
	if (scope?.kind === "container")
		return container(scope.name)?.hostNetwork === true;
	return !(scope?.kind === "vm" && name.startsWith("qemu"));
}

export interface OverviewState {
	at: number;
	windowMs: number;
	/** Null while the helper has never answered. */
	list: {
		processes: ProcessUse[];
		totalProcesses: number;
		truncated: boolean;
	} | null;
	stale: boolean;
	/** Why there is no list. */
	message: string;
	answer: NasAnswer;
	shares: ShareLive[];
}

export interface AssembleInput {
	at: number;
	groups: readonly ShareGroup[];
	/** The NFS tables were read at least once: until then an empty `groups` says nothing about what is set up. */
	tablesRead: boolean;
	windows: RollingWindows;
	identify: (pid: number, startTime: number) => Identity;
	/** The look of this tick; null when the helper did not answer. */
	sample: ProcSampleResult | null;
	/** Why it did not, in words that are safe to show. */
	message: string;
	details: (id: string) => ProcDetails | undefined;
	container: (id: string) => ContainerName | undefined;
	network: ReadonlyMap<string, { rxBps: number; txBps: number }>;
	/** The last look at the files, when it is recent enough to say who holds what. */
	files: FilesLook | null;
	/** The state of the tick before: its list is kept when this one has none. */
	before: OverviewState | null;
}

/** `identify` answered once per process: the window asks again for every look it holds. */
function once(identify: AssembleInput["identify"]): AssembleInput["identify"] {
	const known = new Map<string, Identity>();
	return (pid, startTime) => {
		const id = processId(pid, startTime);
		let who = known.get(id);
		if (!who) {
			who = identify(pid, startTime);
			known.set(id, who);
		}
		return who;
	};
}

export function assemble(given: AssembleInput): OverviewState {
	const input = { ...given, identify: once(given.identify) };
	const down = input.sample === null;
	const names = new Map<string, string>();
	const read = input.windows.read(
		input.groups,
		(pid, startTime) => {
			const who = input.identify(pid, startTime);
			names.set(who.program, who.name);
			return who;
		},
		{ down },
	);
	const judgements = judge(
		read?.window ?? {
			shares: input.groups.map((g) => ({
				share: g.label,
				readBytes: 0,
				writeBytes: 0,
				writeBytesSpan: 0,
				dataOps: 0,
				listOps: 0,
				checkOps: 0,
				neodChecks: 0,
			})),
			programs: [],
			partial: down,
		},
	);
	const shares = input.groups.map((group, i) =>
		shareLive(group, judgements[i] as ShareJudgement, read),
	);
	const answer = answerOf(
		shares.map((share) => ({
			share: share.share,
			mounted: share.mounted,
			readBps: share.readBps,
			writeBps: share.writeBps,
			requestsPerSec: share.requestsPerSec,
			programs: new Map(
				share.judgement.holders.map((h) => [
					h.key,
					{
						name: names.get(h.key) ?? "?",
						file: movedFileOf(share, h.key, read, input.files),
					},
				]),
			),
		})),
		judgements,
		// without share counters in the window nothing is known of the shares: not "idle"
		{
			helper: down ? "down" : "ok",
			looked: read !== null && read.sharesMs > 0,
			tablesRead: input.tablesRead,
		},
	);
	return {
		at: input.at,
		windowMs: read?.ms ?? 0,
		list: input.sample
			? {
					processes: rows(input, input.sample, read, judgements),
					totalProcesses: input.sample.totalProcesses,
					truncated: input.sample.truncated,
				}
			: (input.before?.list ?? null),
		stale: down,
		message: input.message,
		answer,
		shares,
	};
}

function shareLive(
	group: ShareGroup,
	judgement: ShareJudgement,
	read: WindowRead | null,
): ShareLive {
	const sums = read?.window.shares.find((s) => s.share === group.label);
	const seconds = (read?.sharesMs ?? 0) / 1000;
	const rate = (n: number) => (seconds > 0 ? n / seconds : 0);
	const ops = {
		data: sums?.dataOps ?? 0,
		list: sums?.listOps ?? 0,
		check: sums?.checkOps ?? 0,
	};
	return {
		share: group.label,
		members: group.members,
		mounted: group.device !== null,
		readBps: rate(sums?.readBytes ?? 0),
		writeBps: rate(sums?.writeBytes ?? 0),
		requestsPerSec: rate(ops.data + ops.list + ops.check),
		ops,
		neodChecks: sums?.neodChecks ?? 0,
		judgement,
	};
}

/**
 * The file of a program that moved most in the direction the share moves most. One that moved further than the program's
 * own bytes allow was sought, not read, and is not named.
 */
function movedFileOf(
	share: ShareLive,
	program: string,
	read: WindowRead | null,
	latest: FilesLook | null,
): string | null {
	const way = share.readBps >= share.writeBps ? "read" : "write";
	const of = read?.window.programs.find((p) => p.key === program);
	const files = read?.files.get(share.share)?.get(program);
	if (!of || !files || !latest) return null;
	const own =
		way === "read"
			? of.readBytes - of.readOfChildren
			: of.writeBytesSpan - of.writeOfChildrenSpan;
	const moved = (f: ProgramFile) =>
		way === "read" ? f.movedBytes : f.movedBytesSpan;
	const [first] = files
		.filter(
			(f) =>
				f.held.kind === "file" &&
				(f.access === way || f.access === "readwrite") &&
				moved(f) > 0 &&
				couldBeTraffic(moved(f), own),
		)
		.sort((a, b) => moved(b) - moved(a));
	return first ? sharePathOf(first.held, latest.shares).path || null : null;
}

const KIND_RANK = { file: 0, folder: 1, cwd: 2 } as const;

/** What a process holds on one share group, as its row says it. */
function nasOf(
	holder: LookHolder,
	program: string,
	judgements: readonly ShareJudgement[],
	files: FilesLook,
): ProcessUse["nas"][number] {
	const paths = new Map<string, (typeof holder.held)[number]>();
	holder.held.forEach((file, i) => {
		// deleted ones have no path to be the same by
		const id = file.deleted ? `deleted ${i}` : pathId(file);
		if (!paths.has(id)) paths.set(id, file);
	});
	const all = [...paths.values()].map((file) => {
		const moved = Math.max(
			0,
			...holder.moved
				.filter((m) => !file.deleted && pathId(m) === pathId(file))
				.map((m) => m.movedBytes),
		);
		const where = sharePathOf(file, files.shares);
		return {
			path: file.deleted ? null : where.path,
			place: where.place,
			inside: where.inside,
			kind: file.kind,
			movedBytes:
				file.kind !== "file"
					? null
					: moved > 0
						? moved
						: holder.seen.has(pathId(file))
							? 0
							: null,
			deleted: file.deleted,
		};
	});
	all.sort(
		(a, b) =>
			(b.movedBytes ?? 0) - (a.movedBytes ?? 0) ||
			KIND_RANK[a.kind] - KIND_RANK[b.kind],
	);
	const judgement = judgements.find((j) => j.share === holder.share);
	return {
		share: holder.share,
		certainty:
			judgement?.holders.find((h) => h.key === program)?.certainty ?? "open",
		files: all.slice(0, PROC_USE_FILES_MAX),
		folders: all.every((f) => f.kind !== "file"),
		more: all.length - Math.min(all.length, PROC_USE_FILES_MAX) + holder.more,
	};
}

/** Every process of the look that still runs; all kernel threads together in one row. */
function rows(
	input: AssembleInput,
	sample: ProcSampleResult,
	read: WindowRead | null,
	judgements: readonly ShareJudgement[],
): ProcessUse[] {
	const seconds = (read?.procMs ?? 0) / 1000;
	const rate = (n: number) => (seconds > 0 ? n / seconds : 0);
	const tcp = read?.tcp;
	const tcpNet = (use: { rx: number; tx: number }): ProcessUse["net"] => {
		const over = (n: number) => (tcp?.ms ? (n * 1000) / tcp.ms : 0);
		return { rxBps: over(use.rx), txBps: over(use.tx), basis: "tcp" };
	};
	const running = sample.processes.filter((p) => !p.ended);
	const inContainer = new Map<string, number>();
	for (const p of running) {
		const scope = input.details(processId(p.pid, p.startTime))?.scope;
		if (scope?.kind === "container")
			inContainer.set(scope.name, (inContainer.get(scope.name) ?? 0) + 1);
	}

	let kernel: ProcessUse | null = null;
	const out: ProcessUse[] = [];
	for (const p of running) {
		const id = processId(p.pid, p.startTime);
		const details = input.details(id);
		const who = input.identify(p.pid, p.startTime);
		const sums = read?.processes.get(id);
		const nas = input.files
			? input.files.holders
					.filter((h) => h.pid === p.pid && h.startTime === p.startTime)
					.map((h) =>
						nasOf(h, who.program, judgements, input.files as FilesLook),
					)
			: [];
		const row: ProcessUse = {
			pid: p.pid,
			startTime: p.startTime,
			name: p.name,
			program: who.program,
			command: details?.command ?? "",
			user: details?.user ?? "",
			app: who.app,
			kernel: p.kernel,
			cpuPct: rate(sums?.ticks ?? 0),
			rssBytes: p.rssBytes,
			readBps: rate(sums?.readBytes ?? 0),
			writeBps: rate(sums?.writeBytes ?? 0),
			net: null,
			netSharedWith: 0,
			nas,
		};
		const scope = details?.scope;
		if (scope?.kind === "container") {
			const found = input.container(scope.name);
			if (found?.ownNetwork) {
				// The container's totals are all there is: a process has them for itself only when it is the only one.
				row.netSharedWith = (inContainer.get(scope.name) ?? 1) - 1;
				const net = input.network.get(`container:${found.name}`);
				if (net)
					row.net = { ...net, basis: row.netSharedWith > 0 ? "app" : "own" };
			}
		} else if (scope?.kind === "vm" && p.name.startsWith("qemu")) {
			const net = input.network.get(`vm:${scope.name}`);
			if (net) row.net = { ...net, basis: "own" };
		}
		// A program whose sockets were never looked up has no number, and none has one while bytes could be anybody's.
		const use = tcp && !tcp.partial ? tcp.processes.get(id) : undefined;
		if (use && countsTcp(scope, p.name, input.container)) row.net = tcpNet(use);
		if (!p.kernel) out.push(row);
		else if (!kernel)
			kernel = { ...row, name: KERNEL.name, command: "", user: "" };
		else {
			kernel.cpuPct += row.cpuPct;
			kernel.rssBytes += row.rssBytes;
			kernel.readBps += row.readBps;
			kernel.writeBps += row.writeBps;
			kernel.nas.push(...row.nas);
		}
	}
	if (kernel) out.push(kernel);
	if (tcp?.nfs)
		out.push({
			pid: 0,
			startTime: 0,
			name: NFS_CLIENT.name,
			program: NFS_CLIENT.program,
			command: "",
			user: "",
			app: NFS_CLIENT.app,
			kernel: true,
			cpuPct: 0,
			rssBytes: 0,
			readBps: 0,
			writeBps: 0,
			net: tcpNet(tcp.nfs),
			netSharedWith: 0,
			nas: [],
		});
	// Holders first, then the busiest: what a long list loses is the least telling.
	return out.sort(
		(a, b) =>
			Number(b.nas.length > 0) - Number(a.nas.length > 0) ||
			b.readBps + b.writeBps - (a.readBps + a.writeBps) ||
			b.cpuPct - a.cpuPct ||
			a.pid - b.pid,
	);
}

/** The message one view gets for a state. */
export function eventOf(
	state: OverviewState,
	view: ProcessesOverviewInput["view"],
): ProcessesOverviewEvent {
	const { list, answer, shares } = state;
	if (!list)
		return { kind: "unavailable", message: state.message, answer, shares };
	let processes = list.processes;
	if (view === "nas") {
		// every process of a program that holds something, so a card can add its numbers up
		const holding = new Set(
			shares.flatMap((s) => s.judgement.holders.map((h) => h.key)),
		);
		processes = processes.filter(
			(p) => p.nas.length > 0 || holding.has(p.program),
		);
	}
	return {
		kind: "sample",
		at: state.at,
		windowMs: Math.round(state.windowMs),
		stale: state.stale,
		answer,
		processes: processes.slice(0, PROCESSES_OVERVIEW_MAX),
		totalProcesses: list.totalProcesses,
		truncated: list.truncated || processes.length > PROCESSES_OVERVIEW_MAX,
		shares,
	};
}

/** Most subscriptions one session may hold, over both views. */
const MAX_PER_SESSION = 3;

export interface ProcessOverviewDeps {
	sampler: Pick<
		ProcessSampler,
		"latest" | "start" | "stop" | "watch" | "onTick"
	>;
	timers?: SamplerTimers;
	/**
	 * The open subscriptions of each session, when several computers share the limit (this server and its boxes). Default:
	 * a count of its own.
	 */
	perSession?: Map<string, number> | undefined;
}

/** The subscriptions of `processes.overview`. */
export class ProcessOverview {
	readonly #perSession: Map<string, number>;
	readonly #closeListeners = new Set<() => void>();

	constructor(private readonly deps: ProcessOverviewDeps) {
		this.#perSession = deps.perSession ?? new Map();
	}

	start(): void {
		this.deps.sampler.start();
	}

	stop(): void {
		this.deps.sampler.stop();
	}

	/** Calls `listener` when this overview ends for good (its box was removed); returns the unsubscribe function. */
	onClose(listener: () => void): () => void {
		this.#closeListeners.add(listener);
		return () => {
			this.#closeListeners.delete(listener);
		};
	}

	/** Stops for good, and tells who follows it. */
	close(): void {
		this.stop();
		for (const listener of this.#closeListeners) listener();
		this.#closeListeners.clear();
	}

	/** Every look of the sampler, for a recorder; returns what ends it. */
	onTick(listener: (tick: SamplerTick) => void): () => void {
		return this.deps.sampler.onTick(listener);
	}

	/** A timer that fires once after the lease; the router races it with the next event. */
	lease(): { expired: Promise<void>; cancel(): void } {
		const timers = this.deps.timers ?? {
			setTimeout: (callback: () => void, ms: number) =>
				setTimeout(callback, ms),
			clearTimeout: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout),
		};
		let handle: unknown;
		const expired = new Promise<void>((resolve) => {
			handle = timers.setTimeout(resolve, PROCESSES_LEASE_MS);
		});
		return { expired, cancel: () => timers.clearTimeout(handle) };
	}

	/**
	 * Sends `view` events to `listener`, the latest at once, until the returned function is called. While anybody listens
	 * the sampler looks more often. Throws UNAVAILABLE when the session has too many open.
	 */
	watch(
		session: string,
		view: ProcessesOverviewInput["view"],
		listener: (event: ProcessesOverviewEvent) => void,
	): () => void {
		const open = this.#perSession.get(session) ?? 0;
		if (open >= MAX_PER_SESSION)
			throw new NeoError(
				"UNAVAILABLE",
				"Too many process lists are open. Close one and try again.",
			);
		this.#perSession.set(session, open + 1);
		const send = (state: OverviewState) => listener(eventOf(state, view));
		const stop = this.deps.sampler.watch(send);
		if (this.deps.sampler.latest) send(this.deps.sampler.latest);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			stop();
			const left = (this.#perSession.get(session) ?? 1) - 1;
			if (left <= 0) this.#perSession.delete(session);
			else this.#perSession.set(session, left);
		};
	}
}
