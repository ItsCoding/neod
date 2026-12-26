import type {
	ContainerRecord,
	ContainerSecurity,
	HelperClient,
	NfsTables,
	TcpSockets,
} from "@neo/host";
import {
	MOUNT_ROOT,
	type MountName,
	mountPointOf,
	NeoError,
	PROC_DESCRIBE_MAX,
	PROC_SAMPLE_MAX,
	PROC_SHARES_MAX,
	type ProcDetails,
	type ProcFilesResult,
	type ProcSampleResult,
} from "@neo/shared";
import {
	type NfsStats,
	parseMountstats,
	type ShareDelta,
	shareDelta,
} from "../../storage/nfs-activity.js";
import { type Credit, settleEnded } from "./ended.js";
import { movedBytes } from "./judge.js";
import {
	assemble,
	type ContainerName,
	type Identity,
	identify,
	type OverviewState,
} from "./overview.js";
import { type ShareGroup, shareGroups } from "./share-groups.js";
import { nasAddresses, type TcpEntry, TcpLedger } from "./tcp.js";
import {
	CHECK_SLACK_MS,
	type FilesLook,
	LIVE_WINDOW_MS,
	type Probe,
	pathId,
	processId,
	RollingWindows,
	type SamplerEntry,
} from "./windows.js";

/**
 * The one loop of the process overview (design D2). Every `SAMPLE_IDLE_MS`, or every `SAMPLE_WATCHED_MS` while a page
 * watches, it reads the NFS counters itself and asks the helper for the counters of every process. Who has which files of
 * a share open (`proc.files`) is asked every `FILES_WATCHED_MS` while watched, and otherwise only after a share moved by
 * more than neod's own check: an idle server scans no descriptors. Nothing here touches a share.
 */

export const SAMPLE_IDLE_MS = 10_000;
export const SAMPLE_WATCHED_MS = 3000;
export const FILES_WATCHED_MS = 6000;
/** How much more time the process bytes may cover than the share bytes before the look before counts as none. */
const COVER_SLACK_MS = 1500;
/** And no look further back than this is one to compare with. */
const MAX_LOOK_GAP_MS = 25_000;
/**
 * A process that ended, and a container that is gone, keep their names this long: every window still sums their looks.
 * The history's looks back furthest, a minute and `WRITE_BACK_MS` before it (95 s).
 */
const REMEMBER_MS = 120_000;
/** And no more processes than this, however fast they come and go; those of the newest look are always kept. */
const REMEMBER_MAX = 2 * PROC_SAMPLE_MAX;
const NAMES_TTL_MS = 30_000;
const NAMES_RETRY_MS = 5000;

export interface SamplerTimers {
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

/** What the sampler reads of a container: its names, and whose network it uses. */
export type SamplerContainer = Pick<
	ContainerRecord,
	"id" | "name" | "stack" | "project" | "service"
> & { security?: Pick<ContainerSecurity, "networkMode"> | undefined };

export interface SamplerDeps {
	helper: Pick<HelperClient, "call">;
	/** The wall clock: only what is shown and recorded as a time of day. */
	clock: () => number;
	/** Never steps: every span, age and gap is measured with this. */
	monotonic?: () => number;
	timers?: SamplerTimers;
	/** The shares neod has set up. */
	shares: () => readonly MountName[];
	/** Absent for a computer with no NAS part (a second box): no share counters are read or counted. */
	nfsTables?: (() => Promise<NfsTables>) | undefined;
	/** `ss`; absent: programs of the host get no network numbers. */
	tcpSockets?: (nas: readonly string[]) => Promise<TcpSockets>;
	/** Absent without the `docker` feature: a container keeps its id. */
	containers?: () => Promise<readonly SamplerContainer[]>;
	/** `REMEMBER_MAX`, for a test. */
	maxRemembered?: number;
	/** Network rates by `container:<name>` and `vm:<name>`. */
	appNetwork?: () => ReadonlyMap<string, { rxBps: number; txBps: number }>;
	/** Keeps those rates fresh until the returned function is called; held while anybody watches. */
	followNetwork?: () => () => void;
	onError?: (error: unknown) => void;
}

/** One look, for whoever records it. */
export interface SamplerTick {
	/** The wall clock at this look; `entry.from` and `entry.at` are monotonic. */
	at: number;
	entry: SamplerEntry;
	/** neod's share probes since the tick before. */
	probes: Probe[];
	groups: readonly ShareGroup[];
	identify: (pid: number, startTime: number) => Identity;
	details: (pid: number, startTime: number) => ProcDetails | undefined;
	/** By the id a process's scope carries: its names, and whether the network numbers under them are its own. */
	container: (id: string) => ContainerName | undefined;
	/** As `appNetwork` gave it at this look. */
	network: ReadonlyMap<string, { rxBps: number; txBps: number }>;
}

const realTimers: SamplerTimers = {
	// never what keeps the process alive
	setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** Never the error's own text unless it is the helper saying it is not there: others can name paths. */
const messageOf = (error: unknown): string =>
	error instanceof NeoError && error.code === "UNAVAILABLE"
		? error.message.slice(0, 300)
		: "The process list could not be read. Look at the journal of neo-helper.";

interface Known {
	name: string;
	kernel: boolean;
	seenAt: number;
}

export class ProcessSampler {
	readonly #deps: SamplerDeps;
	readonly #timers: SamplerTimers;
	readonly #now: () => number;
	#windows = new RollingWindows();
	readonly #watchers = new Set<(state: OverviewState) => void>();
	readonly #recorders = new Set<(tick: SamplerTick) => void>();

	#timer: unknown;
	#unfollow: (() => void) | undefined;
	#stopped = true;
	#running = false;
	#lastStart = Number.NEGATIVE_INFINITY;

	/** The last process look that was answered. */
	#good: { sample: ProcSampleResult; at: number } | null = null;
	#pending: Credit[] = [];
	/** When the look before started, whether or not it could read anything. */
	#readAt: number | null = null;
	/** When the share counters were last read, and what they were, by mount point. */
	#statsAt: number | null = null;
	#stats = new Map<string, NfsStats>();
	#groups: ShareGroup[] = [];
	/** The last look at the files: its holders are what the next one is compared with. */
	#files: (FilesLook & { raw: ProcFilesResult; recorded: boolean }) | null =
		null;
	#probes: Probe[] = [];
	#sockets = new TcpLedger();
	/** Goes up with `reset`. */
	#epoch = 0;
	/** `ss` failed the last time it was asked: said once, not at every look. */
	#ssDown = false;

	readonly #known = new Map<string, Known>();
	readonly #details = new Map<string, ProcDetails>();
	readonly #asked = new Map<string, number>();
	/** By container id, as Docker last gave each, and when a process of it was last seen. */
	readonly #names = new Map<string, { name: ContainerName; usedAt: number }>();
	/** The ids of `#names` in order, for finding one by its beginning; null after they changed. */
	#order: string[] | null = null;
	#namesAt = Number.NEGATIVE_INFINITY;
	/** The ids there were at the last request: one that is not among them has not been asked about. */
	#namesFor = new Set<string>();
	/** One request at a time: a slow Docker is not piled onto. */
	#namesAsked = false;

	#latest: OverviewState | null = null;

	constructor(deps: SamplerDeps) {
		this.#deps = deps;
		this.#timers = deps.timers ?? realTimers;
		this.#now = deps.monotonic ?? (() => performance.now());
	}

	/** What the newest look says; null before the first and after `stop`. */
	get latest(): OverviewState | null {
		return this.#stopped ? null : this.#latest;
	}

	get watcherCount(): number {
		return this.#watchers.size;
	}

	start(): void {
		if (!this.#stopped) return;
		this.#stopped = false;
		this.#schedule(0);
	}

	stop(): void {
		this.#stopped = true;
		this.#timers.clearTimeout(this.#timer);
		this.#letGo();
	}

	/**
	 * Forgets everything that was read, so that the next look counts from nothing (the computer was away). Who watches
	 * goes on watching.
	 */
	reset(): void {
		this.#windows = new RollingWindows();
		this.#sockets = new TcpLedger();
		this.#good = null;
		this.#pending = [];
		this.#readAt = null;
		this.#statsAt = null;
		this.#stats = new Map();
		this.#groups = [];
		this.#files = null;
		this.#probes = [];
		this.#known.clear();
		this.#details.clear();
		this.#asked.clear();
		this.#names.clear();
		this.#order = null;
		this.#namesAt = Number.NEGATIVE_INFINITY;
		this.#namesFor = new Set();
		this.#latest = null;
		// a look that is out when this happens brings nothing
		this.#epoch += 1;
	}

	/** While anybody watches, the sampler looks every few seconds and keeps looking at who has files open. */
	watch(listener: (state: OverviewState) => void): () => void {
		this.#watchers.add(listener);
		this.#unfollow ??= this.#deps.followNetwork?.();
		if (!this.#stopped && !this.#running)
			this.#schedule(
				Math.max(0, this.#lastStart + SAMPLE_WATCHED_MS - this.#now()),
			);
		return () => {
			if (this.#watchers.delete(listener) && this.#watchers.size === 0)
				this.#letGo();
		};
	}

	onTick(listener: (tick: SamplerTick) => void): () => void {
		this.#recorders.add(listener);
		return () => void this.#recorders.delete(listener);
	}

	/** neod is probing a share: one request to the NAS that no other program sent. */
	shareChecked(share: MountName): void {
		const at = this.#now();
		this.#windows.probe(share, at);
		this.#probes.push({ share, at });
		// without a look to drop them, only the newest matter
		if (this.#probes.length > 100) this.#probes.shift();
	}

	#letGo(): void {
		const unfollow = this.#unfollow;
		this.#unfollow = undefined;
		unfollow?.();
	}

	#schedule(delay: number): void {
		this.#timers.clearTimeout(this.#timer);
		this.#timer = this.#timers.setTimeout(() => void this.#run(), delay);
	}

	async #run(): Promise<void> {
		if (this.#running || this.#stopped) return;
		this.#running = true;
		this.#lastStart = this.#now();
		try {
			await this.#look();
		} catch (error) {
			this.#deps.onError?.(error);
		}
		this.#running = false;
		if (this.#stopped) return;
		const interval =
			this.#watchers.size > 0 ? SAMPLE_WATCHED_MS : SAMPLE_IDLE_MS;
		this.#schedule(Math.max(0, this.#lastStart + interval - this.#now()));
	}

	async #look(): Promise<void> {
		// One time for the whole look, taken before anything is read: a slow answer moves the next look, not this one.
		const at = this.#now();
		const wall = this.#deps.clock();
		const epoch = this.#epoch;
		const { nfsTables } = this.#deps;
		const tables = nfsTables ? await nfsTables().catch(() => null) : undefined;
		// Beside the helper, not before it: a slow `ss` must not move the look at the processes. The sockets have their
		// own time: their counts are compared from one listing to the next.
		const listedAt = this.#now();
		const listed = this.#listSockets(tables);
		let sample: ProcSampleResult | null = null;
		let message = "";
		try {
			sample = await this.#deps.helper.call("proc.sample", {
				describe: this.#toDescribe(),
			});
		} catch (error) {
			message = messageOf(error);
		}
		// stopped while the helper was out: what a listener would write to may be closing
		if (this.#stopped || epoch !== this.#epoch) return;
		const last = this.#good;
		// The helper gave the look it gave before: nothing happened that could be counted.
		if (sample && last && sample.monotonicMs === last.sample.monotonicMs) {
			this.#learn(sample, at);
			return;
		}

		const from = this.#readAt;
		let shares = new Map<string, ShareDelta>();
		// the time the share numbers cover: longer than one look after the tables could not be read
		let sharesMs = 0;
		if (tables) {
			shares = this.#shareDeltas(tables);
			sharesMs = this.#statsAt === null ? 0 : at - this.#statsAt;
			this.#statsAt = at;
			// nothing is averaged over a gap
			if (sharesMs > MAX_LOOK_GAP_MS) {
				shares = new Map();
				sharesMs = 0;
			}
		}
		this.#readAt = at;
		const covered = from === null ? 0 : at - from;

		let procMs = covered;
		let noBefore = false;
		let changes: SamplerEntry["changes"] = null;
		if (sample) {
			const cover = last ? sample.monotonicMs - last.sample.monotonicMs : 0;
			// A look long after the one before covers more than the share numbers do: it is no look before.
			const gap =
				last !== null &&
				(cover <= 0 ||
					cover > covered + COVER_SLACK_MS ||
					cover > MAX_LOOK_GAP_MS);
			if (gap) this.#files = null;
			noBefore = last === null || gap;
			const settled = settleEnded(
				gap ? null : (last?.sample ?? null),
				sample,
				gap ? [] : this.#pending,
			);
			this.#pending = settled.pending;
			changes = settled.changes;
			if (last && !gap) procMs = cover;
			this.#good = { sample, at };
			this.#learn(sample, at);
			this.#nameContainers(sample, at);
		}

		let files: FilesLook | null = null;
		let filesFailed = false;
		if (sample && this.#filesDue(shares, from, at)) {
			try {
				files = await this.#lookAtFiles(at, covered, from !== null);
			} catch {
				filesFailed = true;
			}
			if (this.#stopped) return;
		}

		let tcp: TcpEntry | null = null;
		const listing = await listed;
		if (this.#stopped || epoch !== this.#epoch) return;
		if (sample && listing) {
			tcp = await this.#countSockets(listing, listedAt, sample);
			// the box is asked about its sockets here, which can take seconds
			if (this.#stopped || epoch !== this.#epoch) return;
		}

		const network = this.#deps.appNetwork?.() ?? new Map();
		if (from !== null) {
			const entry: SamplerEntry = {
				from,
				at,
				procMs,
				sharesMs,
				gap: noBefore,
				shares,
				changes,
				truncated: sample?.truncated ?? false,
				ioHeldUp: sample?.ioHeldUp ?? false,
				files,
				failed: sample === null || tables === null || filesFailed,
				tcp,
			};
			this.#windows.add(entry);
			const tick: SamplerTick = {
				at: wall,
				entry,
				probes: this.#probes.filter((p) => p.at > from && p.at <= at),
				groups: this.#groups,
				identify: (pid, startTime) => this.#identify(pid, startTime),
				details: (pid, startTime) =>
					this.#details.get(processId(pid, startTime)),
				container: (id) => this.#container(id),
				network,
			};
			for (const listener of this.#recorders) this.#tell(listener, tick);
		}
		// A probe can still explain a request of the next look: it is kept that long.
		this.#probes = this.#probes.filter(
			(p) => p.at > (from ?? at) - CHECK_SLACK_MS,
		);

		const latestFiles =
			this.#files && at - this.#files.at <= 2 * FILES_WATCHED_MS
				? this.#files
				: null;
		this.#latest = assemble({
			at: wall,
			groups: this.#groups,
			tablesRead: this.#statsAt !== null,
			windows: this.#windows,
			identify: (pid, startTime) => this.#identify(pid, startTime),
			sample,
			message,
			details: (id) => this.#details.get(id),
			container: (id) => this.#container(id),
			network,
			files: latestFiles,
			before: this.#latest,
		});
		for (const listener of this.#watchers) this.#tell(listener, this.#latest);
	}

	/** The TCP sockets of the host's network, at every look: the history records what programs send and receive. */
	async #listSockets(
		tables: NfsTables | null | undefined,
	): Promise<TcpSockets | null> {
		if (!this.#deps.tcpSockets) return null;
		try {
			const listing = await this.#deps.tcpSockets(
				nasAddresses(tables?.mountinfo ?? ""),
			);
			this.#ssDown = false;
			return listing;
		} catch (error) {
			if (!this.#ssDown) this.#deps.onError?.(error);
			this.#ssDown = true;
			return null;
		}
	}

	#countSockets(
		listing: TcpSockets,
		at: number,
		sample: ProcSampleResult,
	): Promise<TcpEntry> {
		const running = new Set(
			sample.processes
				.filter((p) => !p.ended)
				.map((p) => processId(p.pid, p.startTime)),
		);
		return this.#sockets.look(
			listing,
			at,
			// a cut list of processes says nothing about one that is not in it
			(pid, startTime) =>
				sample.truncated || running.has(processId(pid, startTime)),
			(inodes) => this.#deps.helper.call("proc.sockets", { inodes }),
		);
	}

	/** A listener that throws does not stop the loop or the others; after `stop` nobody is told. */
	#tell<T>(listener: (value: T) => void, value: T): void {
		if (this.#stopped) return;
		try {
			listener(value);
		} catch (error) {
			this.#deps.onError?.(error);
		}
	}

	/** The share groups as mounted now, and what each did since the counters were read before. */
	#shareDeltas(tables: NfsTables): Map<string, ShareDelta> {
		const names = [
			...new Set([
				...this.#deps.shares(),
				...((tables.shares ?? []) as MountName[]),
			]),
		];
		this.#groups = shareGroups(tables.mountinfo, names);
		const now = parseMountstats(tables.mountstats, MOUNT_ROOT);
		const deltas = new Map<string, ShareDelta>();
		for (const group of this.#groups) {
			// The members of a group print the same counters: one of them is read.
			const point = group.members
				.map(mountPointOf)
				.find((p) => now.has(p) && this.#stats.has(p));
			const stats = point === undefined ? undefined : now.get(point);
			if (point !== undefined && stats)
				deltas.set(group.label, shareDelta(this.#stats.get(point), stats));
		}
		this.#stats = now;
		return deltas;
	}

	#filesDue(
		shares: ReadonlyMap<string, ShareDelta>,
		from: number | null,
		at: number,
	): boolean {
		if (this.#watchers.size > 0)
			return (
				this.#files === null ||
				// a look before the first entry is in no window: the first window gets its own
				!this.#files.recorded ||
				at - this.#files.at >= FILES_WATCHED_MS - 500
			);
		if (from === null) return false;
		return this.#groups.some((group) => {
			const delta = shares.get(group.label);
			if (!delta) return false;
			const probes = this.#probes.filter(
				(p) => group.members.includes(p.share) && p.at > from - CHECK_SLACK_MS,
			).length;
			return (
				delta.readBytes + delta.writeBytes + delta.dataOps + delta.listOps >
					0 || delta.checkOps > probes
			);
		});
	}

	async #lookAtFiles(
		at: number,
		covered: number,
		recorded: boolean,
	): Promise<FilesLook> {
		const mounted = this.#groups
			.filter((g) => g.device !== null)
			.flatMap((g) => g.members);
		const raw: ProcFilesResult =
			mounted.length === 0
				? {
						sampledAt: at,
						shares: [],
						holders: [],
						fdsRead: 0,
						truncated: false,
					}
				: await this.#deps.helper.call("proc.files", {
						shares: mounted.slice(0, PROC_SHARES_MAX),
					});
		// Positions that moved over a longer time than the window's bytes cover are not compared with them.
		const before =
			this.#files &&
			at - this.#files.at <= Math.max(LIVE_WINDOW_MS, covered) + 2000
				? this.#files.raw
				: null;
		const labels = new Map(
			this.#groups.flatMap((g) => (g.device ? [[g.device, g.label]] : [])),
		);
		const holders = raw.holders.flatMap((holder) => {
			const share = labels.get(holder.device);
			if (share === undefined) return [];
			// A share that look did not scan says nothing about what was open then.
			const scanned = before?.shares.some((s) => s.device === holder.device);
			const old = before?.holders.find(
				(h) =>
					h.pid === holder.pid &&
					h.startTime === holder.startTime &&
					h.device === holder.device,
			);
			const previous = before && scanned ? (old?.files ?? []) : null;
			return [
				{
					pid: holder.pid,
					startTime: holder.startTime,
					share,
					held: holder.files.map((f) => ({ ...f, device: holder.device })),
					moved: movedBytes(
						previous,
						holder.files,
						before?.truncated === true || (old?.more ?? 0) > 0,
					),
					seen: new Set((previous ?? []).map(pathId)),
					more: holder.more,
				},
			];
		});
		const look: FilesLook = {
			at,
			holders,
			shares: raw.shares,
			truncated: raw.truncated || mounted.length > PROC_SHARES_MAX,
		};
		this.#files = { ...look, raw, recorded };
		return look;
	}

	/**
	 * The processes of the last look nobody has described yet, or not with their command line: the never asked first, then
	 * the busiest.
	 */
	#toDescribe(): number[] {
		const wanted = (this.#good?.sample.processes ?? []).filter((p) => {
			if (p.kernel || p.ended) return false;
			const known = this.#details.get(processId(p.pid, p.startTime));
			return !known || known.commandPending === true;
		});
		const asked = (p: { pid: number; startTime: number }) =>
			this.#asked.get(processId(p.pid, p.startTime)) ?? 0;
		const chosen = wanted
			.sort((a, b) => asked(a) - asked(b) || b.ticks - a.ticks || a.pid - b.pid)
			.slice(0, PROC_DESCRIBE_MAX);
		for (const p of chosen)
			this.#asked.set(processId(p.pid, p.startTime), asked(p) + 1);
		return chosen.map((p) => p.pid);
	}

	#learn(sample: ProcSampleResult, at: number): void {
		for (const p of sample.processes) {
			const id = processId(p.pid, p.startTime);
			const before = this.#known.get(id);
			// `exec` keeps number and start time: the command line and the user are another program's, so ask again
			if (before && before.name !== p.name) {
				this.#details.delete(id);
				this.#asked.delete(id);
			}
			// set anew, so that the map stays in the order of the last sighting
			this.#known.delete(id);
			this.#known.set(id, { name: p.name, kernel: p.kernel, seenAt: at });
		}
		for (const d of sample.details)
			this.#details.set(processId(d.pid, d.startTime), d);
		const max = this.#deps.maxRemembered ?? REMEMBER_MAX;
		for (const [id, known] of this.#known) {
			if (known.seenAt === at) break;
			if (at - known.seenAt <= REMEMBER_MS && this.#known.size <= max) break;
			this.#known.delete(id);
			this.#details.delete(id);
			this.#asked.delete(id);
		}
	}

	/**
	 * Asks Docker for the names beside the loop, never in it: the looks go on with the names there are, and a container
	 * not named yet keeps its id. Asked again for an unknown id (`NAMES_RETRY_MS` while watched or when it was not
	 * asked about yet, as a container that ends is no longer listed; else `NAMES_TTL_MS`), and while watched also when
	 * the names are `NAMES_TTL_MS` old.
	 */
	#nameContainers(sample: ProcSampleResult, at: number): void {
		const { containers } = this.#deps;
		const ids = [
			...new Set(
				sample.processes.flatMap((p) => {
					const scope = this.#details.get(processId(p.pid, p.startTime))?.scope;
					return scope?.kind === "container" ? [scope.name] : [];
				}),
			),
		];
		for (const id of ids)
			for (const full of this.#named(id)) {
				const kept = this.#names.get(full);
				if (kept) kept.usedAt = at;
			}
		for (const [full, kept] of this.#names)
			if (at - kept.usedAt > REMEMBER_MS) {
				this.#names.delete(full);
				this.#order = null;
			}
		if (!containers || this.#namesAsked || ids.length === 0) return;
		const unknown = ids.filter((id) => !this.#container(id));
		const watched = this.#watchers.size > 0;
		const age = at - this.#namesAt;
		const soon = watched || unknown.some((id) => !this.#namesFor.has(id));
		const due =
			(age >= NAMES_TTL_MS && (watched || unknown.length > 0)) ||
			(age >= NAMES_RETRY_MS && soon && unknown.length > 0);
		if (!due) return;
		this.#namesAt = at;
		this.#namesFor = new Set(ids);
		this.#namesAsked = true;
		void this.#askDocker(containers);
	}

	async #askDocker(
		containers: NonNullable<SamplerDeps["containers"]>,
	): Promise<void> {
		try {
			// one that is no longer listed stays: see `#nameContainers`
			for (const c of await containers()) {
				const mode = c.security?.networkMode;
				// names only: what the container mounts is not kept
				const name: ContainerName = {
					name: c.name,
					stack: c.stack ?? c.project,
					service: c.service,
					hostNetwork: mode === "host",
					ownNetwork:
						mode !== undefined &&
						mode !== "host" &&
						!mode.startsWith("container:"),
				};
				this.#names.set(c.id, { name, usedAt: this.#now() });
				this.#order = null;
			}
		} catch {
			// the old names stay
		} finally {
			this.#namesAsked = false;
		}
	}

	/**
	 * The kept container ids that begin with `id`. Found by halving, not by going through them all: it is asked for every
	 * process of every look.
	 */
	*#named(id: string): Generator<string> {
		this.#order ??= [...this.#names.keys()].sort();
		const order = this.#order;
		let low = 0;
		let high = order.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if ((order[middle] as string) < id) low = middle + 1;
			else high = middle;
		}
		for (let i = low; order[i]?.startsWith(id); i++) yield order[i] as string;
	}

	#container(id: string): ContainerName | undefined {
		const [full] = this.#named(id);
		return full === undefined ? undefined : this.#names.get(full)?.name;
	}

	#identify(pid: number, startTime: number): Identity {
		const id = processId(pid, startTime);
		const known = this.#known.get(id);
		return identify(
			{
				pid,
				startTime,
				name: known?.name ?? `process ${pid}`,
				kernel: known?.kernel ?? false,
			},
			this.#details.get(id),
			(container) => this.#container(container),
		);
	}
}
