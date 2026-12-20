import type { DockerDriver, HelperClient } from "@neo/host";
import {
	NeoError,
	PROC_TOP_MAX,
	PROCESSES_INTERVAL_MS,
	PROCESSES_LEASE_MS,
	type ProcessesEvent,
	type ProcessRow,
	type ProcSort,
	type ProcTopResult,
} from "@neo/shared";

/**
 * The Processes tab's server side: asks the helper for the busiest processes (`proc.top`), puts a container's name where
 * the helper only knows its id, and keeps the cost of that bounded however many pages watch:
 *
 *  - one helper call at most every `minGapMs` per sort order (a second caller gets the answer of the first, a call in
 *    flight is shared), failures included, so a helper that is down is not asked in a loop;
 *  - a shared poller per sort order, running only while somebody is subscribed (the tab is open and visible);
 *  - a lease: a subscription ends after `PROCESSES_LEASE_MS` and the tab renews it, so a forgotten page cannot keep the
 *    helper busy for ever;
 *  - at most `maxPerSession` open subscriptions per session.
 *
 * Everything the helper returns has been redacted and cleaned there; this class only adds names.
 */

export interface ProcessesTimers {
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface ProcessesDeps {
	helper: Pick<HelperClient, "call">;
	/** Names of containers; absent without the `docker` feature (the id stays). */
	docker?: Pick<DockerDriver, "containers">;
	clock: () => number;
	timers?: ProcessesTimers;
	minGapMs?: number;
	intervalMs?: number;
	leaseMs?: number;
	maxPerSession?: number;
}

interface Entry {
	at: number;
	event: ProcessesEvent;
	/** The last good answer, kept for a stale marker. */
	good: ProcTopResult | null;
	inflight: Promise<ProcessesEvent> | null;
}

interface Poller {
	listeners: Set<(event: ProcessesEvent) => void>;
	timer: unknown;
	running: boolean;
}

/** How long the container names are kept, and how soon an id the cache does not know may ask the engine again. */
const NAMES_TTL_MS = 30_000;
const NAMES_RETRY_MS = 5000;

const realTimers: ProcessesTimers = {
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** What the owner is told when the helper cannot answer; never the error's own text (it can name paths). */
const message = (error: unknown): string =>
	error instanceof NeoError && error.code === "UNAVAILABLE"
		? error.message.slice(0, 300)
		: "The process list could not be read. Look at the journal of neo-helper.";

export class ProcessesService {
	private readonly entries = new Map<ProcSort, Entry>();
	private readonly pollers = new Map<ProcSort, Poller>();
	private readonly perSession = new Map<string, number>();
	private containerNames: { at: number; map: Map<string, string> } | null =
		null;
	private readonly timers: ProcessesTimers;
	readonly minGapMs: number;
	readonly intervalMs: number;
	readonly leaseMs: number;
	readonly maxPerSession: number;

	constructor(private readonly deps: ProcessesDeps) {
		this.timers = deps.timers ?? realTimers;
		this.minGapMs = deps.minGapMs ?? 2000;
		this.intervalMs = deps.intervalMs ?? PROCESSES_INTERVAL_MS;
		this.leaseMs = deps.leaseMs ?? PROCESSES_LEASE_MS;
		this.maxPerSession = deps.maxPerSession ?? 3;
	}

	/** Subscriptions that are open now (tests, and the guard that nothing polls with nobody there). */
	get watcherCount(): number {
		let n = 0;
		for (const p of this.pollers.values()) n += p.listeners.size;
		return n;
	}

	/** A timer that fires once after the lease; the router races it with the next event. */
	lease(): { expired: Promise<void>; cancel(): void } {
		let handle: unknown;
		const expired = new Promise<void>((resolve) => {
			handle = this.timers.setTimeout(resolve, this.leaseMs);
		});
		return { expired, cancel: () => this.timers.clearTimeout(handle) };
	}

	/**
	 * The current list, ranked by `sort`, at most `limit` rows. Never throws: a helper that cannot answer is an
	 * `unavailable` event (or the last good list marked old).
	 */
	async top(
		sort: ProcSort,
		limit: number = PROC_TOP_MAX,
	): Promise<ProcessesEvent> {
		const event = await this.load(sort);
		return event.kind === "top"
			? {
					...event,
					top: { ...event.top, processes: event.top.processes.slice(0, limit) },
				}
			: event;
	}

	private load(sort: ProcSort): Promise<ProcessesEvent> {
		const now = this.deps.clock();
		let entry = this.entries.get(sort);
		if (entry?.inflight) return entry.inflight;
		if (entry && now - entry.at < this.minGapMs)
			return Promise.resolve(entry.event);
		entry ??= {
			at: 0,
			event: { kind: "unavailable", message: "" },
			good: null,
			inflight: null,
		};
		this.entries.set(sort, entry);
		const current = entry;
		current.inflight = (async (): Promise<ProcessesEvent> => {
			let event: ProcessesEvent;
			try {
				// Always the most the helper gives: the cache is per sort order, each caller cuts its own list.
				const raw = await this.deps.helper.call("proc.top", {
					sort,
					limit: PROC_TOP_MAX,
				});
				const top = await this.named(raw);
				current.good = top;
				event = { kind: "top", stale: false, top };
			} catch (error) {
				event = current.good
					? { kind: "top", stale: true, top: current.good }
					: { kind: "unavailable", message: message(error) };
			}
			current.event = event;
			current.at = this.deps.clock();
			current.inflight = null;
			return event;
		})();
		return current.inflight;
	}

	/** Container ids become `stack/service` or the container's name; an id the engine does not know stays. */
	private async named(top: ProcTopResult): Promise<ProcTopResult> {
		if (
			!this.deps.docker ||
			!top.processes.some((p) => p.scope.kind === "container")
		)
			return top;
		const docker = this.deps.docker;
		const ids = top.processes
			.filter((p) => p.scope.kind === "container")
			.map((p) => p.scope.name);
		const now = this.deps.clock();
		const known = (map: Map<string, string>, id: string) =>
			[...map.keys()].some((full) => full.startsWith(id));
		// The engine is asked at most every NAMES_TTL_MS (a new container shows its id for a few seconds, never longer
		// than NAMES_RETRY_MS), not on every round of the poller.
		const cached = this.containerNames;
		const age = cached ? now - cached.at : Number.POSITIVE_INFINITY;
		const stale =
			age >= NAMES_TTL_MS ||
			(age >= NAMES_RETRY_MS &&
				cached !== null &&
				ids.some((id) => !known(cached.map, id)));
		if (stale) {
			try {
				this.containerNames = {
					at: now,
					map: new Map(
						(await docker.containers()).map((c) => [
							c.id,
							(c.stack ? `${c.stack}/${c.service ?? c.name}` : c.name).slice(
								0,
								100,
							),
						]),
					),
				};
			} catch {
				// Keep the old names; ask again after the same wait, not on the next round.
				this.containerNames = { at: now, map: cached?.map ?? new Map() };
			}
		}
		const names = this.containerNames?.map ?? new Map<string, string>();
		const lookup = (id: string): string | undefined => {
			for (const [full, name] of names) if (full.startsWith(id)) return name;
			return undefined;
		};
		const processes: ProcessRow[] = top.processes.map((p) => {
			if (p.scope.kind !== "container") return p;
			const name = lookup(p.scope.name);
			return name ? { ...p, scope: { kind: "container", name } } : p;
		});
		return { ...top, processes };
	}

	/**
	 * Starts sending `sort` lists to `listener` every `intervalMs` until the returned function is called. The poller
	 * of a sort order is shared and stops with its last listener. Throws UNAVAILABLE when the session has too many open.
	 */
	watch(
		session: string,
		sort: ProcSort,
		limit: number,
		listener: (event: ProcessesEvent) => void,
	): () => void {
		const open = this.perSession.get(session) ?? 0;
		if (open >= this.maxPerSession)
			throw new NeoError(
				"UNAVAILABLE",
				"Too many process lists are open. Close one and try again.",
			);
		this.perSession.set(session, open + 1);
		const cut = (event: ProcessesEvent): ProcessesEvent =>
			event.kind === "top"
				? {
						...event,
						top: {
							...event.top,
							processes: event.top.processes.slice(0, limit),
						},
					}
				: event;
		const wrapped = (event: ProcessesEvent) => listener(cut(event));
		let poller = this.pollers.get(sort);
		if (!poller) {
			poller = { listeners: new Set(), timer: undefined, running: false };
			this.pollers.set(sort, poller);
		}
		poller.listeners.add(wrapped);
		// Somebody who joins a running poller gets the last answer at once instead of waiting for the next round.
		const last = this.entries.get(sort);
		if (poller.running && last && !last.inflight && last.event.kind === "top")
			wrapped(last.event);
		if (!poller.running) this.start(sort, poller);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			poller.listeners.delete(wrapped);
			const left = (this.perSession.get(session) ?? 1) - 1;
			if (left <= 0) this.perSession.delete(session);
			else this.perSession.set(session, left);
			if (poller.listeners.size === 0) {
				poller.running = false;
				this.timers.clearTimeout(poller.timer);
				this.pollers.delete(sort);
			}
		};
	}

	private start(sort: ProcSort, poller: Poller): void {
		poller.running = true;
		const round = async () => {
			const event = await this.load(sort);
			if (!poller.running) return;
			for (const listener of [...poller.listeners]) listener(event);
			poller.timer = this.timers.setTimeout(
				() => void round(),
				this.intervalMs,
			);
		};
		void round();
	}
}
