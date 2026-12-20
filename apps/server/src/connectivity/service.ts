import { randomBytes } from "node:crypto";
import {
	type AttentionItem,
	type ConnectivityStatus,
	type ConnectivityTarget,
	type HistoryRange,
	type InternetState,
	NeoError,
	type OutageRecord,
	type TargetHistory,
	type TargetState,
	type TargetStatus,
	type TargetValue,
	type UptimeWindows,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { connectivityAttention } from "./attention.js";
import type { ConnectivityEventSink } from "./events.js";
import type { ProbeResult } from "./probes.js";
import {
	type OutageStore,
	type ResultStore,
	type StoredOutage,
	writeUnlessBusy,
} from "./results.js";
import {
	evaluateInternet,
	type InternetEvaluation,
	type Member,
	OutageBook,
	type OutageChange,
	scopesOf,
	TargetTracker,
} from "./state.js";
import type { TargetStore } from "./targets.js";

const DAY = 24 * 3_600_000;
const SINCE_KEY = "connectivity.since";
const HEARTBEAT_KEY = "connectivity.heartbeat";
/** What a probe is asked to do: a stored target or one being tried in the editor. */
export type ProbeSpec = Pick<
	ConnectivityTarget,
	| "kind"
	| "host"
	| "port"
	| "url"
	| "expectStatus"
	| "query"
	| "builtin"
	| "timeoutMs"
>;

export interface ConnectivityDeps {
	db: Db;
	/** Wall clock, epoch ms. */
	clock: () => number;
	targets: TargetStore;
	results: ResultStore;
	outages: OutageStore;
	/** Runs one probe (a prober plus the built-in checks). It may throw: that is a failed probe. */
	probe: (spec: ProbeSpec) => Promise<ProbeResult>;
	events?: ConnectivityEventSink;
	onError: (what: string, error: unknown) => void;
	/** Where an attention item sends the owner. */
	attentionHref?: string;
	newId?: () => string;
	/** Probes that run at the same time. Default 6. */
	maxInFlight?: number;
	/** How often due probes are looked for. Default 1 s. */
	tickMs?: number;
	/** Tests: how long the heavy parts of the status (uptime, percentiles) are kept. Default 30 s. */
	statsTtlMs?: number;
}

interface Runtime {
	tracker: TargetTracker;
	target: ConnectivityTarget;
	nextAt: number;
	running: boolean;
	last: ProbeResult | null;
	lastAt: number | null;
}

interface Heavy {
	at: number;
	uptime: UptimeWindows;
	p50Ms: number | null;
	p95Ms: number | null;
}

const HEARTBEAT_EVERY_MS = 60_000;
const PRUNE_EVERY_MS = 6 * 3_600_000;
const TEST_WINDOW_MS = 60_000;
const TEST_MAX_PER_WINDOW = 12;
const EDIT_MAX_PER_WINDOW = 20;

/**
 * The connectivity monitor: probes every enabled target on its own interval, keeps the state of each one, derives the internet
 * state from the quorum of the internet targets, records outages and results, and tells whoever listens. One timer; at most
 * `maxInFlight` probes run at once and a target is never probed twice at the same time.
 */
export class ConnectivityService {
	private readonly runtime = new Map<string, Runtime>();
	private readonly book: OutageBook;
	private readonly heavy = new Map<string, Heavy>();
	private readonly listeners = new Set<() => void>();
	private readonly testTimes: number[] = [];
	private readonly editTimes: number[] = [];
	private inFlight = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private lastFlush = 0;
	private lastPrune = 0;
	private stopped = true;
	private observedSince: number | null = null;
	private internet: {
		state: InternetState;
		since: number | null;
		eval: InternetEvaluation;
	} = {
		state: "unknown",
		since: null,
		eval: evaluateInternet([], 2),
	};
	private lastDoneAt: number | null = null;
	private targetsLoaded = false;

	constructor(private readonly d: ConnectivityDeps) {
		this.book = new OutageBook(
			d.newId ?? (() => randomBytes(6).toString("hex")),
		);
	}

	// ---- life cycle ----

	/** Writes the defaults on the first start, ends the outages a restart interrupted, and starts the timer. */
	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		const now = this.d.clock();
		this.d.targets.seedOnce();
		this.observedSince = this.readNumber(SINCE_KEY) ?? now;
		this.writeNumber(SINCE_KEY, this.observedSince);
		this.closeInterrupted(now);
		this.lastFlush = now;
		this.lastPrune = now;
		this.prune(now);
		this.syncTargets(now);
		this.timer = setInterval(() => {
			void this.tick().catch((error) =>
				this.d.onError("connectivity tick", error),
			);
		}, this.d.tickMs ?? 1000);
		this.timer.unref?.();
	}

	/** Stops the timer and writes what is in memory. Probes still running are ignored when they answer. */
	stop(): void {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		try {
			this.d.results.flush(true);
			this.d.outages.retry();
			this.writeNumber(HEARTBEAT_KEY, this.d.clock());
		} catch (error) {
			this.d.onError("connectivity flush", error);
		}
	}

	private readNumber(key: string): number | null {
		const row = this.d.db
			.select()
			.from(setting)
			.where(eq(setting.key, key))
			.get();
		return typeof row?.value === "number" ? row.value : null;
	}

	private writeNumber(key: string, value: number): void {
		this.d.db
			.insert(setting)
			.values({ key, value, updatedAt: this.d.clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: this.d.clock() },
			})
			.run();
	}

	/**
	 * An outage that was open when neo stopped: nobody was looking from the last heartbeat on, so it ends there, with a note.
	 * Evaluation starts fresh and opens a new record when the trouble is still there.
	 */
	private closeInterrupted(now: number): void {
		const beat = this.readNumber(HEARTBEAT_KEY);
		for (const open of this.d.outages.openRows()) {
			const end = Math.min(
				now,
				Math.max(open.startedAt, beat ?? open.startedAt),
			);
			// closed for good before the event goes out: the next start finds no open row for it and reports nothing again
			this.d.outages.closeNow(open.id, end, "The monitor was stopped");
			this.d.events?.push({
				kind: "connectivity.outage.ended",
				outageId: open.id,
				scope: open.scope,
				scopeName: open.scopeName,
				at: end,
				startedAt: open.startedAt,
				durationMs: end - open.startedAt,
				targets: open.targets,
			});
		}
	}

	private prune(now: number): void {
		try {
			this.d.results.prune(now);
			this.d.outages.prune(now);
		} catch (error) {
			this.d.onError("connectivity prune", error);
		}
	}

	// ---- the scheduler ----

	/** The targets as stored; call after any edit so the next tick sees it. */
	invalidate(): void {
		this.targetsLoaded = false;
		this.notify();
	}

	private syncTargets(now: number): void {
		const targets = this.d.targets.list();
		const ids = new Set(targets.map((t) => t.id));
		for (const id of [...this.runtime.keys()]) {
			if (!ids.has(id)) {
				this.runtime.delete(id);
				this.heavy.delete(id);
				this.applyChange(this.book.drop(id, now));
			}
		}
		targets.forEach((target, index) => {
			const known = this.runtime.get(target.id);
			if (!target.enabled) {
				if (known) {
					this.runtime.delete(target.id);
					this.applyChange(this.book.drop(target.id, now));
				}
				return;
			}
			if (known) {
				known.target = target;
				known.tracker.threshold = target.threshold;
				return;
			}
			this.runtime.set(target.id, {
				tracker: new TargetTracker(target.threshold),
				target,
				// spread the first round a little so 30 targets do not start in one burst
				nextAt: now + index * 150,
				running: false,
				last: null,
				lastAt: null,
			});
		});
		this.targetsLoaded = true;
		this.reevaluate(now);
	}

	/** Starts the probes that are due. Resolves when those probes have finished (the timer does not wait for it). */
	async tick(): Promise<void> {
		if (this.stopped) return;
		const now = this.d.clock();
		if (!this.targetsLoaded) this.syncTargets(now);
		const launched: Promise<void>[] = [];
		for (const rt of this.runtime.values()) {
			if (rt.running || now < rt.nextAt) continue;
			if (this.inFlight >= (this.d.maxInFlight ?? 6)) break;
			launched.push(this.run(rt));
		}
		if (now - this.lastFlush >= HEARTBEAT_EVERY_MS) {
			this.lastFlush = now;
			try {
				// the only place that writes while running: a busy database skips the round and the next minute tries again
				this.d.results.flush();
				this.d.outages.retry();
				writeUnlessBusy(this.d.db, () => this.writeNumber(HEARTBEAT_KEY, now));
			} catch (error) {
				this.d.onError("connectivity flush", error);
			}
		}
		if (now - this.lastPrune >= PRUNE_EVERY_MS) {
			this.lastPrune = now;
			this.prune(now);
		}
		await Promise.all(launched);
	}

	private async run(rt: Runtime): Promise<void> {
		rt.running = true;
		this.inFlight += 1;
		let result: ProbeResult;
		try {
			result = await this.d.probe(rt.target);
		} catch {
			result = {
				outcome: "fail",
				latencyMs: null,
				via: null,
				error: "failed",
				detail: "The check could not run",
			};
		}
		this.inFlight -= 1;
		rt.running = false;
		if (this.stopped || this.runtime.get(rt.target.id) !== rt) return;
		const at = this.d.clock();
		rt.nextAt = at + rt.target.intervalSec * 1000;
		rt.last = result;
		rt.lastAt = at;
		this.lastDoneAt = at;
		rt.tracker.observe(result.outcome, at);
		if (result.outcome !== "off")
			this.d.results.record(
				rt.target.id,
				at,
				result.outcome === "ok",
				result.latencyMs,
			);
		this.reevaluate(at);
		this.notify();
	}

	private members(): Member[] {
		return [...this.runtime.values()].map((rt) => ({
			id: rt.target.id,
			name: rt.target.name,
			group: rt.target.group,
			state: rt.tracker.state,
			streakStart: rt.tracker.streakStart,
		}));
	}

	private reevaluate(at: number): void {
		const members = this.members();
		const evaluation = evaluateInternet(
			members,
			this.d.targets.settings().quorum,
		);
		if (evaluation.state !== this.internet.state)
			this.internet = {
				state: evaluation.state,
				since: evaluation.state === "down" ? (evaluation.downSince ?? at) : at,
				eval: evaluation,
			};
		else this.internet.eval = evaluation;
		for (const scope of scopesOf(members, evaluation))
			this.applyChange(this.book.apply(scope, at));
	}

	private applyChange(change: OutageChange | null): void {
		if (!change) return;
		const { outage } = change;
		const targets = [...outage.targets].map(([id, name]) => ({ id, name }));
		const scopeName = this.scopeName(outage.scope, targets);
		try {
			if (change.type === "opened") {
				const stored: StoredOutage = {
					id: outage.id,
					scope: outage.scope,
					startedAt: outage.startedAt,
					targets,
				};
				this.d.outages.open(stored);
				this.d.events?.push({
					kind: "connectivity.outage.started",
					outageId: outage.id,
					scope: outage.scope,
					scopeName,
					at: this.d.clock(),
					startedAt: outage.startedAt,
					targets,
				});
			} else if (change.type === "grew") {
				this.d.outages.setTargets(outage.id, targets);
			} else {
				this.d.outages.setTargets(outage.id, targets);
				this.d.outages.close(outage.id, change.endedAt);
				this.d.events?.push({
					kind: "connectivity.outage.ended",
					outageId: outage.id,
					scope: outage.scope,
					scopeName,
					at: change.endedAt,
					startedAt: outage.startedAt,
					durationMs: Math.max(0, change.endedAt - outage.startedAt),
					targets,
				});
			}
		} catch (error) {
			this.d.onError("connectivity outage record", error);
		}
	}

	private scopeName(scope: string, targets: { id: string; name: string }[]) {
		return scope === "internet" ? "Internet" : (targets[0]?.name ?? scope);
	}

	// ---- reading ----

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch (error) {
				this.d.onError("connectivity listener", error);
			}
		}
	}

	private heavyOf(id: string, now: number): Heavy {
		const cached = this.heavy.get(id);
		if (cached && now - cached.at < (this.d.statsTtlMs ?? 30_000))
			return cached;
		const day = this.d.results.stats(id, DAY, now);
		const fresh: Heavy = {
			at: now,
			uptime: {
				h24: day.okRatio,
				d7: this.d.results.ratio(id, 7 * DAY, now),
				d30: this.d.results.ratio(id, 30 * DAY, now),
			},
			p50Ms: day.p50Ms,
			p95Ms: day.p95Ms,
		};
		this.heavy.set(id, fresh);
		return fresh;
	}

	/** The quorum state of the internet targets, for whoever must not act while the line is down (the speed test). */
	internetState(): InternetState {
		return this.internet.state;
	}

	status(): ConnectivityStatus {
		const now = this.d.clock();
		if (!this.targetsLoaded && !this.stopped) this.syncTargets(now);
		const stored = this.d.targets.list();
		const targets: TargetStatus[] = stored.map((target) => {
			const rt = this.runtime.get(target.id);
			const base = {
				id: target.id,
				name: target.name,
				kind: target.kind,
				group: target.group,
				builtin: target.builtin,
				enabled: target.enabled,
			};
			if (!rt)
				return {
					...base,
					state: (target.enabled ? "unknown" : "off") as TargetState,
					since: null,
					latencyMs: null,
					via: null,
					detail: target.enabled ? null : "Switched off",
					checkedAt: null,
					failures: 0,
					uptime: { h24: null, d7: null, d30: null },
					p50Ms: null,
					p95Ms: null,
				};
			const heavy = this.heavyOf(target.id, now);
			return {
				...base,
				state: rt.tracker.state,
				since: rt.tracker.since,
				latencyMs: rt.last?.latencyMs ?? null,
				via: rt.last?.via ?? null,
				detail: rt.last?.detail ?? null,
				checkedAt: rt.lastAt,
				failures: rt.tracker.failures,
				uptime: heavy.uptime,
				p50Ms: heavy.p50Ms,
				p95Ms: heavy.p95Ms,
			};
		});
		const internetUptime: UptimeWindows = {
			h24: this.d.outages.uptime("internet", DAY, now, this.observedSince),
			d7: this.d.outages.uptime("internet", 7 * DAY, now, this.observedSince),
			d30: this.d.outages.uptime("internet", 30 * DAY, now, this.observedSince),
		};
		const e = this.internet.eval;
		return {
			internet: {
				state: this.internet.state,
				since: this.internet.since,
				quorum: e.quorum,
				up: e.up,
				total: e.total,
				uptime: internetUptime,
			},
			targets,
			checkedAt: this.lastDoneAt,
		};
	}

	history(id: string, range: HistoryRange): TargetHistory {
		if (!this.d.targets.get(id))
			throw new NeoError("NOT_FOUND", "No such target");
		return { range, points: this.d.results.history(id, range, this.d.clock()) };
	}

	outages(limit: number, scope?: string): OutageRecord[] {
		return this.d.outages.list(this.d.clock(), limit, scope);
	}

	attention(): AttentionItem[] {
		const nas = this.d.targets.list().find((t) => t.builtin === "nas");
		const recent = nas
			? this.d.results
					.rawPoints(nas.id)
					.filter((p) => p.ok && p.latencyMs !== null)
					.slice(-5)
					.map((p) => p.latencyMs as number)
			: [];
		return connectivityAttention(
			this.status(),
			recent,
			this.d.attentionHref ?? "/network/connectivity",
		);
	}

	// ---- editing ----

	/** One more use in a sliding minute, or a plain refusal. The limiters sit in front of anything that resolves or probes. */
	private take(times: number[], max: number, message: string): void {
		const now = this.d.clock();
		while (times.length > 0 && now - (times[0] as number) > TEST_WINDOW_MS)
			times.shift();
		if (times.length >= max) throw new NeoError("UNAVAILABLE", message);
		times.push(now);
	}

	/** A create or an update: at most 20 a minute, taken before the definition is looked up. */
	reserveEdit(): void {
		this.take(
			this.editTimes,
			EDIT_MAX_PER_WINDOW,
			"Too many changes in a short time: wait a minute",
		);
	}

	/**
	 * Called by the router after a target was created, edited or removed, or the quorum was set. An edited target starts again
	 * from `unknown` (it may now be a different thing); a removed one takes its stored results with it.
	 */
	changed(id?: string, how: "edited" | "removed" = "edited"): void {
		if (id) {
			if (how === "removed") this.d.results.forget(id);
			if (this.runtime.delete(id)) {
				this.heavy.delete(id);
				this.applyChange(this.book.drop(id, this.d.clock()));
			}
		}
		this.invalidate();
	}

	/**
	 * One probe of a target that is being edited, to see what it would say. At most 12 a minute; nothing is stored. The answer is
	 * the usual `ProbeResult`: whether it answered, how long it took, and a plain line.
	 */
	async test(
		value: TargetValue,
		/** Runs after the limiter and before the probe (the router checks the definition against the policy there). */
		beforeProbe?: () => Promise<void>,
	): Promise<ProbeResult> {
		this.take(
			this.testTimes,
			TEST_MAX_PER_WINDOW,
			"Too many checks in a short time: wait a minute",
		);
		await beforeProbe?.();
		try {
			return await this.d.probe({
				kind: value.kind,
				host: value.host,
				port: value.port,
				url: value.url,
				expectStatus: value.expectStatus,
				query: value.query,
				builtin: value.builtin,
				timeoutMs: value.timeoutMs,
			});
		} catch {
			return {
				outcome: "fail",
				latencyMs: null,
				via: null,
				error: "failed",
				detail: "The check could not run",
			};
		}
	}
}
