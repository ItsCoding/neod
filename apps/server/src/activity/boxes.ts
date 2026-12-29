import {
	createRemoteActivity,
	type RemoteActivity,
	type TcpSockets,
} from "@neo/host";
import {
	type ActivityBoxState,
	type ActivityBoxView,
	type AttentionItem,
	BOX_PROCS_MAX,
	type BoxActivityReading,
	type BoxId,
	compareRelease,
	cutBoxProcs,
	NeoError,
	type ProcSampleResult,
	type ProcSocketsResult,
	type Regional,
} from "@neo/shared";
import type { AttentionReader } from "../attention.js";
import type { BoxService } from "../boxes/service.js";
import type { Db } from "../db/open.js";
import { boxDiskFullItems } from "../disk/attention.js";
import type { Timers } from "../metrics/service.js";
import { BoxForgetter } from "./box-forget.js";
import { ActivityCollector } from "./collector.js";
import { HardwareCollector } from "./hardware.js";
import { MetricStore } from "./metric-store.js";
import {
	HistoryStore,
	PruneClock,
	pruneBoxHistories,
} from "./procs/history-store.js";
import { ProcessOverview } from "./procs/overview.js";
import { ProcessRecorder } from "./procs/recorder.js";
import { ProcessSampler, type SamplerTimers } from "./procs/sampler.js";
import { ActivityService } from "./service.js";
import { ActivityStore, pruneBoxActivity } from "./store.js";

// Activity of the second boxes. Each box has an Activity service of its own, with its own collectors and stores, its own
// timer and the same cadence as this server's: nothing of one computer can show as another's, and a box that is slow or
// hangs holds up its own rounds only. A round asks the box once, on the control connection that is open anyway, and at
// most one question is open at a time.
//
// A box that is away is not asked and nothing is stored for it: the history has a hole. What a box sends is checked by
// the connection (`BoxActivityReading`); an answer that does not fit is as good as none.
//
// Its processes are followed by the very sampler and recorder this server uses on itself, fed with what the box's helper
// says, and recorded into the box's tables. A box has no NAS part: the panel mounts no shares there.

/** The System tab's facts are asked of a box this often. */
const FACTS_MS = 30_000;
/**
 * After this long without a reading (three idle rounds) a box counts as away, and the next reading as a first one: rates
 * over the hole would be an average nobody measured.
 */
export const BOX_SILENCE_MS = 90_000;
/** Old process history of the boxes is removed this often, whether a box is there or not. */
const PRUNE_MS = 3_600_000;

export interface BoxActivityDeps {
	db: Db;
	boxes: Pick<BoxService, "list" | "connection" | "onChange">;
	/** The panel's clock: what saved rows and "since" carry. */
	clock: () => number;
	/** The form the owner reads a date and a time in, asked for whenever one is written for them. */
	regional?: (() => Regional) | undefined;
	/**
	 * What lengths of time are measured by, in ms: whether a box is live is how long ago it answered, and setting the time
	 * of day is not a length of time. Default `performance.now()`.
	 */
	monotonic?: (() => number) | undefined;
	timers?: Timers | undefined;
	/** Also follow the processes of the boxes; with it, the sampler's own timers and clock (tests). */
	processes?:
		| {
				timers?: SamplerTimers | undefined;
				monotonic?: (() => number) | undefined;
				/** Shared with this server's overview: one limit of open lists per session. */
				perSession?: Map<string, number> | undefined;
		  }
		| undefined;
	onError(error: unknown): void;
	/** Removing the history of a removed box failed; without it `onError` hears that too. */
	onForgetError?(error: unknown): void;
}

export interface BoxMount {
	mount: string;
	fstype?: string;
	usedBytes: number;
	totalBytes: number;
}

interface Entry {
	id: BoxId;
	service: ActivityService;
	store: ActivityStore;
	metrics: MetricStore;
	collector: ActivityCollector;
	hardware: HardwareCollector;
	remote: RemoteActivity;
	/** The panel's time of the last good reading of this run, for what is shown. */
	lastAt: number | null;
	/** The panel's monotonic clock at it, for how long ago it was. */
	heard: number | null;
	/** The panel's monotonic clock since when the link has been up; null while it is not. */
	upAt: number | null;
	/** The box's monotonic clock at the last reading. */
	monotonic: number;
	/** When the facts were last asked for, by the panel's monotonic clock; null: with the next round. */
	factsAt: number | null;
	/** The connection was gone, or nothing came for too long: the next reading is a first one. */
	lost: boolean;
	/** The box said it does not know the question. */
	unknown: boolean;
	removed: boolean;
	/** Its file systems as it last told them; kept while it is away. The ones read back from the history have no type. */
	mounts: BoxMount[];
	processes: { sampler: ProcessSampler; overview: ProcessOverview } | null;
}

export class BoxActivity {
	readonly #deps: BoxActivityDeps;
	readonly #entries = new Map<string, Entry>();
	#off: (() => void) | undefined;
	#started = false;
	#pruner: NodeJS.Timeout | undefined;
	readonly #pruneClock = new PruneClock();
	/** Removes what was saved about boxes that are gone, also those gone while this server was not running. */
	readonly #forgetter: BoxForgetter;

	constructor(deps: BoxActivityDeps) {
		this.#deps = deps;
		this.#forgetter = new BoxForgetter({
			db: deps.db,
			boxes: deps.boxes,
			onError: deps.onForgetError ?? deps.onError,
			timers: deps.timers,
			// a box that was listed again while its old rows went is taken up now
			onGone: (box) => {
				if (this.#started && !this.#entries.has(box)) this.boxesChanged();
			},
		});
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#forgetter.run();
		this.boxesChanged();
		for (const entry of this.#entries.values()) this.#run(entry);
		this.#off = this.#deps.boxes.onChange(() => this.boxesChanged());
		this.#prune();
		this.#pruner = setInterval(() => this.#prune(), PRUNE_MS);
		this.#pruner.unref();
	}

	stop(): void {
		this.#started = false;
		this.#off?.();
		this.#off = undefined;
		clearInterval(this.#pruner);
		this.#forgetter.stop();
		for (const entry of this.#entries.values()) this.#halt(entry);
	}

	/** A box was added, removed, or its connection changed. */
	boxesChanged(): void {
		const boxes = this.#deps.boxes.list().filter((b) => b.id !== "local");
		for (const view of boxes) {
			const entry = this.#entries.get(view.id);
			if (!entry) {
				// old rows under this id are still being removed: nothing of it until they are gone
				if (this.#forgetter.holds(view.id)) continue;
				const made = this.#make(view.id);
				if (view.link === "online") made.upAt = this.#now();
				this.#entries.set(view.id, made);
				if (this.#started) this.#run(made);
			} else if (view.link !== "online") this.#lose(entry);
			else entry.upAt ??= this.#now();
		}
		let removed = false;
		for (const [id, entry] of this.#entries) {
			if (boxes.some((b) => b.id === id)) continue;
			removed = true;
			entry.removed = true;
			this.#entries.delete(id);
			entry.service.close();
			entry.processes?.overview.close();
		}
		if (removed) this.#forgetter.run();
	}

	/** The Activity service of a box; NOT_FOUND for a box there is not. */
	for(box: BoxId): ActivityService {
		const entry = this.#entry(box);
		this.#expire(entry);
		return entry.service;
	}

	/** The items for file systems of the boxes that are nearly full; a mount point is named to the owner's panel only. */
	attention(reader: AttentionReader): AttentionItem[] {
		const views = this.#deps.boxes.list();
		return [...this.#entries.values()].flatMap((entry) => {
			const view = views.find((b) => b.id === entry.id);
			if (!view) return [];
			const { state, lastAt } = this.state(entry.id);
			return boxDiskFullItems({
				box: entry.id,
				name: view.name,
				mounts: entry.mounts,
				since: state === "live" ? null : lastAt,
				mountNames: reader.panel,
				regional: this.#deps.regional?.(),
			});
		});
	}

	/** The boxes there is an Activity of, with what the owner calls them. */
	list(): { id: BoxId; name: string }[] {
		return this.#deps.boxes
			.list()
			.filter((b) => this.#entries.has(b.id))
			.map(({ id, name }) => ({ id, name }));
	}

	/** The file systems of a box as it last told them, and when that was (the Disk app); NOT_FOUND for a box there is not. */
	filesystems(box: BoxId): {
		mounts: readonly BoxMount[];
		state: ActivityBoxState;
		asOf: number | null;
	} {
		const { state, lastAt } = this.state(box);
		return { mounts: this.#entry(box).mounts, state, asOf: lastAt };
	}

	/** The process overview of a box; NOT_FOUND for a box there is not. */
	processes(box: BoxId): ProcessOverview {
		const { processes } = this.#entry(box);
		if (!processes) throw new NeoError("NOT_FOUND", "Not found");
		return processes.overview;
	}

	/** Whether a box's numbers are current, and since when they are not. */
	state(box: BoxId): Omit<ActivityBoxView, "box" | "name" | "color"> {
		const entry = this.#entry(box);
		this.#expire(entry);
		const views = this.#deps.boxes.list();
		const view = views.find((b) => b.id === box);
		if (!view) throw new NeoError("NOT_FOUND", "There is no such box");
		const saved = entry.store.newestAt();
		const lastAt =
			entry.lastAt === null ? saved : Math.max(entry.lastAt, saved ?? 0);
		const base = { lastAt };
		// the box service's own `since` is the start of this server for a box that was away already
		const gone = () => Math.min(view.since, lastAt ?? view.since);

		if (view.link === "mismatch" || (view.link === "online" && entry.unknown)) {
			const release = views.find((b) => b.id === "local")?.release;
			const newer =
				release && view.release && compareRelease(view.release, release) > 0;
			return {
				...base,
				state: "old" satisfies ActivityBoxState,
				since: view.since,
				...(view.update ? { update: view.update } : {}),
				...(newer ? { newer: true as const } : {}),
			};
		}
		if (view.link !== "online")
			return { ...base, state: "away", since: gone() };
		return this.#silent(entry)
			? { ...base, state: "away", since: lastAt ?? view.since }
			: { ...base, state: "live", since: null };
	}

	#run(entry: Entry): void {
		entry.service.start();
		entry.processes?.overview.start();
	}

	#halt(entry: Entry): void {
		entry.service.stop();
		entry.processes?.overview.stop();
	}

	#prune(): void {
		// what a failure or a busy database left of a removed box
		this.#forgetter.run();
		const now = this.#deps.clock();
		const may = this.#pruneClock.check(now, performance.now());
		if (!may) return;
		const failed = () =>
			this.#deps.onError(new Error("the history of a box was not pruned"));
		try {
			pruneBoxHistories({ db: this.#deps.db }, may.now, may);
			pruneBoxActivity(this.#deps.db, may.now, failed);
		} catch {
			failed();
		}
	}

	#entry(box: BoxId): Entry {
		const entry = this.#entries.get(box);
		if (!entry) throw new NeoError("NOT_FOUND", "There is no such box");
		return entry;
	}

	#make(id: BoxId): Entry {
		const { db, clock, timers, onError } = this.#deps;
		const remote = createRemoteActivity();
		const collector = new ActivityCollector({
			activity: remote.activity,
			docker: remote.docker,
			vm: remote.vm,
			off: remote.off,
			cpuCount: () => remote.cpuCount() || 1,
			clock,
		});
		const hardware = new HardwareCollector({
			hardware: remote.hardware,
			helper: remote.helper,
			// the power counters and their pauses go by the box's monotonic clock, what is shown by this server's
			clock: remote.monotonic,
			liveAt: clock,
		});
		const store = new ActivityStore({ db, box: id, clock, onError });
		const metrics = new MetricStore({ db, box: id, clock, onError });
		const entry: Entry = {
			id,
			store,
			metrics,
			collector,
			hardware,
			remote,
			lastAt: null,
			heard: null,
			upAt: null,
			monotonic: 0,
			factsAt: null,
			lost: true,
			unknown: false,
			removed: false,
			mounts: store.newestMounts(),
			processes: null,
			service: new ActivityService({
				collector,
				store,
				hardware: { collector: hardware, store: metrics },
				host: remote.host,
				facts: remote.activity.facts,
				beforeRound: () => this.#read(entry),
				clock,
				timers,
				// a round without the box's facts is a box that did not send them, not a fault of this server
				onError: (error) => {
					if (!(error instanceof NeoError)) onError(error);
				},
			}),
		};
		if (this.#deps.processes) entry.processes = this.#processes(entry);
		return entry;
	}

	/** The sampler and recorder of this server, over what the box says about its processes. */
	#processes(entry: Entry): NonNullable<Entry["processes"]> {
		const { db, clock, processes, onError } = this.#deps;
		const { id, service, remote } = entry;
		const report = (error: unknown) => {
			if (!(error instanceof NeoError)) onError(error);
		};
		const sampler = new ProcessSampler({
			helper: {
				call: async (op: string, args: unknown) =>
					(await this.#askProcesses(id, op, args)) as never,
			},
			clock,
			monotonic: processes?.monotonic,
			timers: processes?.timers,
			onError: report,
			shares: () => [],
			tcpSockets: async () =>
				(await this.#askProcesses(id, "tcp", {})) as TcpSockets,
			containers: () => remote.docker.containers(),
			appNetwork: () => {
				const networks = new Map<string, { rxBps: number; txBps: number }>();
				for (const row of service.snapshot()?.rows ?? []) {
					const net = { rxBps: row.netRxBps, txBps: row.netTxBps };
					if (row.kind === "container")
						networks.set(`container:${row.key}`, net);
					else if (row.kind === "vm") networks.set(`vm:${row.name}`, net);
				}
				return networks;
			},
			followNetwork: () => service.subscribe(() => {}),
		});
		const recorder = new ProcessRecorder({
			store: new HistoryStore({ db, box: id, onError }),
			// what a box says about its processes bounds what is kept of them
			maxRemembered: 2 * BOX_PROCS_MAX,
			maxPerMinute: 2 * BOX_PROCS_MAX,
			diskBps: () => {
				const host = service.snapshot()?.rows.find((r) => r.kind === "host");
				return host ? host.ioReadBps + host.ioWriteBps : 0;
			},
			onError,
		});
		sampler.onTick((tick) => recorder.record(tick));
		return {
			sampler,
			overview: new ProcessOverview({
				sampler,
				timers: processes?.timers,
				perSession: processes?.perSession,
			}),
		};
	}

	/**
	 * One question of the box's sampler. What a box says when it refuses is never passed on: the sentences here are this
	 * server's.
	 */
	async #askProcesses(
		box: BoxId,
		op: string,
		args: unknown,
	): Promise<ProcSampleResult | ProcSocketsResult | TcpSockets> {
		const view = this.#deps.boxes.list().find((b) => b.id === box);
		const name = view?.name ?? "The box";
		const entry = this.#entry(box);
		this.#expire(entry);
		// a box that stopped answering for its numbers, or is old, has no list either, though its link is up
		const old =
			view?.link === "mismatch" || (view?.link === "online" && entry.unknown);
		if (old || view?.link !== "online" || this.#silent(entry))
			throw new NeoError(
				"UNAVAILABLE",
				old ? `Update ${name} to see its processes` : `${name} is away`,
			);
		try {
			const connection = this.#deps.boxes.connection(box);
			// the box's agent cuts its list too; what the sampler does with one grows with its length
			if (op === "proc.sample")
				return cutBoxProcs(
					await connection.request(
						"activity.procs",
						args as { describe: number[] },
					),
				);
			if (op === "proc.sockets")
				return await connection.request(
					"activity.sockets",
					args as { inodes: number[] },
				);
			return await connection.request("activity.tcp", {});
		} catch (error) {
			throw new NeoError(
				"UNAVAILABLE",
				error instanceof NeoError && error.code === "INVALID"
					? `Update ${name} to see its processes`
					: `The processes of ${name} could not be read`,
			);
		}
	}

	#now(): number {
		return this.#deps.monotonic?.() ?? performance.now();
	}

	/** Whether it is too long since a box whose link is up was heard from, or since the link came up. */
	#silent(entry: Entry): boolean {
		const now = this.#now();
		entry.upAt ??= now;
		const last = Math.max(entry.upAt, entry.heard ?? entry.upAt);
		return now - last > BOX_SILENCE_MS;
	}

	/**
	 * The last values of a box whose link is up and whose numbers are not current are dropped: it stopped answering, or no
	 * longer knows the question. Looked at at every use, as time alone makes it so.
	 */
	#expire(entry: Entry): void {
		if (entry.lost) return;
		const view = this.#deps.boxes.list().find((b) => b.id === entry.id);
		if (!view) return;
		if (view.link === "online" && !entry.unknown && !this.#silent(entry))
			return;
		entry.processes?.sampler.reset();
		this.#drop(entry);
	}

	/** The box is not there: what is added up is written as it is, and nothing old is shown as current. */
	#lose(entry: Entry): void {
		entry.unknown = false;
		entry.upAt = null;
		// the processes are followed also while no reading came: what they were counted from goes with the box
		entry.processes?.sampler.reset();
		if (!entry.lost) this.#drop(entry);
	}

	#drop(entry: Entry): void {
		entry.lost = true;
		entry.store.interrupt();
		entry.metrics.interrupt();
		entry.remote.clear();
		entry.service.forget();
		entry.factsAt = null;
	}

	/** One round's question to the box. */
	async #read(entry: Entry): Promise<"ok" | "first" | "skip"> {
		const view = this.#deps.boxes.list().find((b) => b.id === entry.id);
		if (view?.link !== "online") {
			this.#lose(entry);
			return "skip";
		}
		const facts =
			entry.factsAt === null || this.#now() - entry.factsAt >= FACTS_MS;
		let reading: BoxActivityReading;
		try {
			reading = await this.#ask(entry.id, facts);
		} catch (error) {
			// a box of the same release that does not know the question; anything else is a round without an answer
			entry.unknown = error instanceof NeoError && error.code === "INVALID";
			this.#expire(entry);
			return "skip";
		}
		const now = this.#deps.clock();
		const heard = this.#now();
		const there = this.#deps.boxes.list().find((b) => b.id === entry.id);
		if (entry.removed || there?.link !== "online") return "skip";
		const fresh =
			entry.lost ||
			entry.heard === null ||
			heard - entry.heard > BOX_SILENCE_MS ||
			// the box's clock of rates started again
			reading.monotonicMs < entry.monotonic;
		if (fresh) {
			entry.store.interrupt();
			entry.metrics.interrupt();
			entry.collector.reset();
			entry.hardware.reset();
		}
		entry.lost = false;
		entry.unknown = false;
		entry.lastAt = now;
		entry.heard = heard;
		entry.monotonic = reading.monotonicMs;
		if (facts) entry.factsAt = heard;
		if (reading.facts) entry.mounts = reading.facts.mounts;
		entry.remote.take(reading, now);
		// asked for and not there: the last ones are not this round's
		if (reading.facts === null) entry.service.forgetFacts();
		return fresh ? "first" : "ok";
	}

	async #ask(box: BoxId, facts: boolean): Promise<BoxActivityReading> {
		return await this.#deps.boxes
			.connection(box)
			.request("activity.read", { facts });
	}
}
