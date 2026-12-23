import type { DockerDriver, DockerEvent } from "@neo/host";
import {
	LOG_LIMITS,
	type LogEvent,
	type LogLine,
	type LogStreamInput,
	NeoError,
} from "@neo/shared";

// 3.10: the server side of the log view. Container logs are the owner's data: they are held in memory while somebody
// watches and are never written to neo's own logs, the journal or the database.
//
// One `docker logs --follow` per container is shared by every subscriber (reference counted, stopped `graceMs` after the
// last one leaves; at once for a container of another box, whose stream is one of the few that box takes). The process keeps the last `RING_LINES` lines of the container, so a subscriber's snapshot
// (`tail` lines, merged by time across its containers) comes from memory and later lines arrive live.

/** The most lines kept for one container; `LogStreamInput.tail` is capped at the same number. */
export const RING_LINES = 5000;
/** The most characters kept for one container (a line is cut at `LOG_LIMITS.MAX_LINE_CHARS` already). */
const RING_CHARS = 2_000_000;
/** The most `docker logs` processes at once, and the most containers one subscriber may follow. */
const MAX_FEEDS = 200;
const MAX_TARGETS = 100;
/** Lines waiting for the next batch of one subscriber; more than this is counted as skipped. */
const MAX_PENDING = LOG_LIMITS.MAX_LINES_PER_SEC;
/** The longest the history of a container of another box is waited for once the box has answered, when lines keep coming. */
const BOX_HISTORY_MS = 5000;
/** A box under load takes longer for the first line than between two: this many times the silence that ends the history. */
const BOX_FIRST_LINE_FACTOR = 3;

interface Entry {
	at: number;
	seq: number;
	stream: "stdout" | "stderr";
	text: string;
}

const LEVELS = ["debug", "info", "warn", "error"] as const;
type Level = (typeof LEVELS)[number];

/**
 * A guess from common markers and nothing more: a JSON `"level"` member, logfmt `level=`, or an upper case
 * `ERROR`/`WARN`/`INFO`/`DEBUG` word near the start of the line. The line is never parsed any further.
 */
export function guessLevel(text: string): Level | null {
	const head = text.length > 400 ? text.slice(0, 400) : text;
	const named =
		/"level"\s*:\s*"([A-Za-z]+)"/.exec(head) ??
		/\blevel=["']?([A-Za-z]+)/.exec(head);
	const fromName = (name: string): Level | null => {
		switch (name.toLowerCase()) {
			case "trace":
			case "debug":
				return "debug";
			case "info":
			case "notice":
				return "info";
			case "warn":
			case "warning":
				return "warn";
			case "error":
			case "err":
			case "fatal":
			case "panic":
			case "critical":
				return "error";
			default:
				return null;
		}
	};
	if (named?.[1]) {
		const level = fromName(named[1]);
		if (level) return level;
	}
	if (/\b(ERROR|FATAL|PANIC|CRITICAL)\b/.test(head)) return "error";
	if (/\b(WARN|WARNING)\b/.test(head)) return "warn";
	if (/\bINFO\b/.test(head)) return "info";
	if (/\bDEBUG\b/.test(head)) return "debug";
	return null;
}

export class Feed {
	ring: Entry[] = [];
	private chars = 0;
	readonly listeners = new Set<(e: Entry) => void>();
	readonly endListeners = new Set<() => void>();
	refs = 0;
	ended = false;
	primed = false;
	/** Why there is no log of this container (a box that did not answer). */
	problem: string | undefined;
	/** A container of another box. */
	remote = false;
	stopTimer: NodeJS.Timeout | undefined;
	stop: () => void = () => {};
	private readonly primeWaiters: (() => void)[] = [];

	constructor(
		readonly id: string,
		/** The container name (`webapp-web-1`), taken from the target when the feed starts. */
		readonly name: string,
		readonly service: string | null,
	) {}

	push(e: Entry): void {
		this.ring.push(e);
		this.chars += e.text.length;
		while (
			this.ring.length > RING_LINES ||
			(this.chars > RING_CHARS && this.ring.length > 1)
		) {
			const gone = this.ring.shift();
			this.chars -= gone?.text.length ?? 0;
		}
		for (const listener of [...this.listeners]) listener(e);
	}

	/** Resolves once the first lines of the process had time to arrive (or the process ended). */
	ready(): Promise<void> {
		if (this.primed) return Promise.resolve();
		return new Promise((resolve) => this.primeWaiters.push(resolve));
	}

	prime(): void {
		if (this.primed) return;
		this.primed = true;
		for (const resolve of this.primeWaiters.splice(0)) resolve();
	}

	end(): void {
		if (this.ended) return;
		this.ended = true;
		this.prime();
		for (const listener of [...this.endListeners]) listener();
	}
}

export interface LogHubOptions {
	docker: Pick<DockerDriver, "container" | "containers" | "logs" | "watch">;
	/** How long a feed with no subscriber is kept (default 10 s). */
	graceMs?: number;
	/**
	 * The longest a snapshot waits for the history of a new feed (default 1 s). It is cut earlier as soon as a line
	 * printed after the feed started arrives; this only bounds a container that is silent and has little history.
	 */
	primeMs?: number;
	/** Length of a batch (default `LOG_LIMITS.BATCH_MS`). */
	batchMs?: number;
	clock?: () => number;
	onError?: (error: unknown) => void;
}

export class LogHub {
	private readonly feeds = new Map<string, Feed>();
	private seq = 0;
	private readonly graceMs: number;
	private readonly primeMs: number;
	private readonly batchMs: number;
	private readonly clock: () => number;

	constructor(private readonly o: LogHubOptions) {
		this.graceMs = o.graceMs ?? 10_000;
		this.primeMs = o.primeMs ?? 1000;
		this.batchMs = o.batchMs ?? LOG_LIMITS.BATCH_MS;
		this.clock = o.clock ?? Date.now;
	}

	/** Running `docker logs` processes (tests and the real check count them). */
	get feedCount(): number {
		return this.feeds.size;
	}

	/** Takes a reference on the feed of a container, starting `docker logs --follow` when there is none. */
	private acquire(id: string, name: string, service: string | null): Feed {
		// by the whole id: a second box knows the start of the ids here (the host names) and can list one that begins alike
		let feed = this.feeds.get(id);
		if (feed && !feed.ended) {
			feed.refs += 1;
			clearTimeout(feed.stopTimer);
			feed.stopTimer = undefined;
			return feed;
		}
		if (this.feeds.size >= MAX_FEEDS)
			throw new NeoError("CONFLICT", "There are too many log streams open");
		feed = new Feed(id, name, service);
		feed.refs = 1;
		this.feeds.set(id, feed);
		const started = feed;
		const spawnedAt = this.clock();
		// what a line does to the wait for the history
		let onArrival = (at: number): void => {
			// `docker logs --tail N --follow` prints the history first and in order. A line stamped after the
			// process was started is live, so the history has been read: cut the snapshot here and not on the
			// timer, which a loaded host overtakes (the history then reached the browser as live lines).
			// (A line with no parsable timestamp is stamped with the current time by the driver, and a Docker host whose
			// clock runs ahead of neo's cuts at its first history line: both only cut early, nothing is lost or doubled.)
			if (at > spawnedAt) started.prime();
		};
		let waitsForBox = false;
		try {
			const handle = this.o.docker.logs(
				[id],
				{ tail: RING_LINES, follow: true },
				(line) => {
					started.push({
						at: line.at,
						seq: this.seq++,
						stream: line.stream,
						text: line.text,
					});
					onArrival(line.at);
				},
			);
			started.stop = handle.stop;
			if (handle.started) {
				// Another box: it first has to answer, and the wait for its history starts then. Its clock is not this one's,
				// so the history is over when the lines stop coming for a while.
				waitsForBox = true;
				started.remote = true;
				onArrival = () => {};
				handle.started.then(
					() => {
						let quiet: NodeJS.Timeout | undefined;
						const wait = (ms: number): void => {
							clearTimeout(quiet);
							quiet = setTimeout(() => started.prime(), ms);
							quiet.unref?.();
						};
						onArrival = () => wait(this.primeMs);
						wait(
							started.ring.length > 0
								? this.primeMs
								: BOX_FIRST_LINE_FACTOR * this.primeMs,
						);
						setTimeout(() => started.prime(), BOX_HISTORY_MS).unref?.();
					},
					() => {},
				);
			}
			handle.done.then(
				() => this.finish(started),
				(error: unknown) => {
					if (handle.started && !started.primed && error instanceof NeoError)
						started.problem = error.message;
					this.finish(started);
				},
			);
		} catch (error) {
			this.finish(started);
			this.o.onError?.(error);
			return started;
		}
		if (!waitsForBox) {
			const timer = setTimeout(() => started.prime(), this.primeMs);
			timer.unref?.();
		}
		return started;
	}

	private finish(feed: Feed): void {
		feed.end();
		clearTimeout(feed.stopTimer);
		if (feed.refs === 0 && this.feeds.get(feed.id) === feed)
			this.feeds.delete(feed.id);
	}

	private release(feed: Feed): void {
		feed.refs -= 1;
		if (feed.refs > 0) return;
		if (feed.ended) {
			if (this.feeds.get(feed.id) === feed) this.feeds.delete(feed.id);
			return;
		}
		const drop = (): void => {
			if (feed.refs > 0) return;
			feed.stop();
			feed.end();
			if (this.feeds.get(feed.id) === feed) this.feeds.delete(feed.id);
		};
		if (feed.remote) {
			drop();
			return;
		}
		feed.stopTimer = setTimeout(drop, this.graceMs);
		feed.stopTimer.unref?.();
	}

	/** Stops every process (shutdown). */
	stop(): void {
		for (const feed of this.feeds.values()) {
			clearTimeout(feed.stopTimer);
			feed.stop();
			feed.end();
		}
		this.feeds.clear();
	}

	/**
	 * Follows the containers `input` names (or the ones of a stack, including those started later), and calls
	 * `listener` with a `snapshot` first, then batches of `lines` (at most every `batchMs`), `skipped` when the
	 * subscriber is flooded, and `ended` for each container that stops. Returns the function that leaves.
	 * Errors while resolving the containers reach `listener` as a thrown error of `onFatal`.
	 */
	subscribe(
		input: LogStreamInput,
		listener: (event: LogEvent) => void,
		onFatal: (error: unknown) => void = () => {},
	): () => void {
		const sub = new Subscription(this, input, listener, onFatal);
		void sub.start();
		return () => sub.close();
	}

	/** @internal for `Subscription` */
	internals = {
		acquire: (id: string, name: string, service: string | null) =>
			this.acquire(id, name, service),
		release: (feed: Feed) => this.release(feed),
		docker: () => this.o.docker,
		batchMs: () => this.batchMs,
		clock: () => this.clock(),
		error: (e: unknown) => this.o.onError?.(e),
	};
}

/** A container a subscription follows: its id, its name and its compose service. */
type Target = { id: string; name: string; service: string | null };

class Subscription {
	private closed = false;
	private readonly held = new Map<string, { feed: Feed; detach: () => void }>();
	private pending: LogLine[] = [];
	private skipped = 0;
	private windowStart = Number.NEGATIVE_INFINITY;
	private inWindow = 0;
	private timer: NodeJS.Timeout | undefined;
	private unwatch: (() => void) | undefined;
	private snapshotSent = false;

	constructor(
		private readonly hub: LogHub,
		private readonly input: LogStreamInput,
		private readonly emit: (e: LogEvent) => void,
		private readonly fatal: (error: unknown) => void,
	) {}

	private get h() {
		return this.hub.internals;
	}

	async start(): Promise<void> {
		try {
			const targets = await this.resolve();
			if (this.closed) return;
			if (targets.length > MAX_TARGETS)
				throw new NeoError("INVALID", "Too many containers to follow");
			const feeds: { feed: Feed; service: string | null }[] = [];
			for (const t of targets) {
				if (this.closed) break;
				const feed = this.h.acquire(t.id, t.name, t.service);
				this.held.set(t.id, { feed, detach: () => {} });
				feeds.push({ feed, service: t.service });
			}
			if (this.input.stack) this.watchStack(this.input.stack);
			await Promise.all(feeds.map((f) => f.feed.ready()));
			if (this.closed) return;
			// One synchronous step: copy the rings and attach, so no line is lost or repeated between them.
			const all: LogLine[] = [];
			for (const { feed, service } of feeds)
				for (const e of feed.ring)
					if (this.input.since === undefined || e.at >= this.input.since)
						all.push(this.line(feed, service, e));
			all.sort((a, b) => a.at - b.at || a.seq - b.seq);
			this.snapshotSent = true;
			const problems = [...new Set(feeds.flatMap((f) => f.feed.problem ?? []))];
			this.emit({
				kind: "snapshot",
				lines: all.slice(-this.input.tail),
				...(problems.length > 0 ? { problems } : {}),
			});
			for (const { feed, service } of feeds) this.attach(feed, service);
			// lines of a container that started while the snapshot was cut wait for their batch
			if (this.pending.length > 0 || this.skipped > 0) this.schedule();
		} catch (error) {
			if (!this.closed) this.fatal(error);
			this.close();
		}
	}

	private line(feed: Feed, service: string | null, e: Entry): LogLine {
		return {
			at: e.at,
			seq: e.seq,
			container: feed.id,
			name: feed.name,
			service,
			stream: e.stream,
			text: e.text,
			level: guessLevel(e.text),
		};
	}

	private attach(feed: Feed, service: string | null): void {
		const key = feed.id;
		const onLine = (e: Entry) => this.live(this.line(feed, service, e));
		const onEnd = () => this.containerEnded(feed);
		feed.listeners.add(onLine);
		feed.endListeners.add(onEnd);
		const held = this.held.get(key);
		if (held)
			held.detach = () => {
				feed.listeners.delete(onLine);
				feed.endListeners.delete(onEnd);
			};
		if (feed.ended) onEnd();
	}

	private containerEnded(feed: Feed): void {
		if (this.closed) return;
		this.flush();
		this.emit({ kind: "ended", container: feed.id });
		const key = feed.id;
		const held = this.held.get(key);
		if (held?.feed === feed) {
			held.detach();
			this.held.delete(key);
			this.h.release(feed);
		}
	}

	/** One live line: counted against the per-second budget, queued for the next batch. */
	private live(line: LogLine): void {
		if (this.closed) return;
		const now = this.h.clock();
		if (now - this.windowStart >= 1000 || now < this.windowStart) {
			this.windowStart = now;
			this.inWindow = 0;
		}
		if (
			this.inWindow >= LOG_LIMITS.MAX_LINES_PER_SEC ||
			this.pending.length >= MAX_PENDING
		) {
			this.skipped += 1;
			this.schedule();
			return;
		}
		this.inWindow += 1;
		this.pending.push(line);
		this.schedule();
	}

	private schedule(): void {
		if (this.timer || this.closed) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.flush();
		}, this.h.batchMs());
		this.timer.unref?.();
	}

	private flush(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.closed || !this.snapshotSent) return;
		if (this.skipped > 0) {
			this.emit({ kind: "skipped", count: this.skipped });
			this.skipped = 0;
		}
		if (this.pending.length > 0) {
			const lines = this.pending;
			this.pending = [];
			this.emit({ kind: "lines", lines });
		}
	}

	private async resolve(): Promise<Target[]> {
		const docker = this.h.docker();
		if (this.input.containers && this.input.containers.length > 0) {
			const out: Target[] = [];
			for (const id of this.input.containers) {
				const c = await docker.container(id);
				if (!c) throw new NeoError("NOT_FOUND", "No such container");
				out.push({ id: c.id, name: c.name, service: c.service });
			}
			return out;
		}
		if (this.input.stack) {
			const list = await docker.containers({
				project: this.input.stack,
				all: true,
			});
			return list.map((c) => ({ id: c.id, name: c.name, service: c.service }));
		}
		const list = await docker.containers({ all: false });
		return list
			.filter((c) => c.project !== null)
			.map((c) => ({ id: c.id, name: c.name, service: c.service }));
	}

	/** A container of the stack that starts later (a redeploy) is followed from its first line. */
	private watchStack(stack: string): void {
		const docker = this.h.docker();
		const add = async () => {
			try {
				const list = await docker.containers({ project: stack, all: false });
				for (const c of list) {
					if (this.closed) return;
					const key = c.id;
					if (this.held.has(key)) continue;
					if (this.held.size >= MAX_TARGETS) return;
					const feed = this.h.acquire(c.id, c.name, c.service);
					this.held.set(key, { feed, detach: () => {} });
					this.attach(feed, c.service);
				}
			} catch (error) {
				this.h.error(error);
			}
		};
		this.unwatch = docker.watch((e: DockerEvent) => {
			if (this.closed) return;
			if (e.type === "resync") return void add();
			if (e.type === "container" && e.project === stack && e.action === "start")
				void add();
		});
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.timer);
		this.unwatch?.();
		for (const { feed, detach } of this.held.values()) {
			detach();
			this.h.release(feed);
		}
		this.held.clear();
		this.pending = [];
	}
}

/** A bounded queue between a listener and an async generator. */
export async function* streamEvents(
	hub: LogHub,
	input: LogStreamInput,
	opts: {
		signal?: AbortSignal;
		/** Called before every yield and every `recheckMs`; throws when the session is gone. */
		check: () => void;
		recheckMs?: number;
	},
): AsyncGenerator<LogEvent> {
	const queue: LogEvent[] = [];
	let wake = () => {};
	let failure: unknown;
	const unsubscribe = hub.subscribe(
		input,
		(event) => {
			queue.push(event);
			wake();
		},
		(error) => {
			failure = error ?? new Error("log stream failed");
			wake();
		},
	);
	const onAbort = () => wake();
	opts.signal?.addEventListener("abort", onAbort);
	const recheck = opts.recheckMs ?? 5000;
	try {
		while (!opts.signal?.aborted) {
			// A revoked or expired session must not keep receiving, also when the containers are silent.
			opts.check();
			if (failure !== undefined) throw failure;
			const next = queue.shift();
			if (next) {
				yield next;
				continue;
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, recheck);
				timer.unref?.();
				wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
		}
	} finally {
		opts.signal?.removeEventListener("abort", onAbort);
		unsubscribe();
	}
}
