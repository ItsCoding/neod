import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { FlowSource } from "@neo/host";
import type { FlowSourceState } from "@neo/shared";
import { type ChildOptions, startChild } from "./child.js";
import {
	type AggMessage,
	ChildMessage,
	type CountersMessage,
	type NameMessage,
	type ParentMessage,
	type SOURCE_KINDS,
	type TickItem,
} from "./ipc.js";

// neo's side of the parser child (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.4): starts it, restarts it with a
// backoff when it dies (1 s, doubling, up to 60 s), checks every message it sends (the child reads untrusted bytes, so what it
// says is untrusted too), asks it for a conntrack dump every 30 to 60 s, and keeps the counters and the state of the sources
// for the status page. On the mock host the child runs inside neo against the scripted source; on a real host it is a process.

/** The one thing the supervisor needs of a child process. */
export interface ChildHandle {
	send(msg: ParentMessage): void;
	onMessage(cb: (msg: unknown) => void): void;
	/** Called once, when the child is gone. */
	onExit(cb: (reason: string) => void): void;
	kill(): void;
}
export type SpawnChild = () => ChildHandle;

export interface SupervisorOptions {
	spawn: SpawnChild;
	/** Restart delays, ms. */
	backoff?: { minMs: number; maxMs: number };
	/** A child that ran this long without dying starts the backoff over, ms. */
	stableMs?: number;
	now?: () => number;
}

export interface SupervisorCounters {
	parseErrors: number;
	dropped: number;
	unmatchedDns: number;
	tlsTruncated: number;
	ctLines: number;
	packets: number;
	/** Messages from the child that did not match their schema. */
	invalid: number;
	restarts: number;
}

export type SourceStates = Record<
	(typeof SOURCE_KINDS)[number],
	FlowSourceState
>;

/** The seconds between two conntrack dumps: 30, more with a big table (a dump of 150,000 entries is a second of work). */
export function dumpIntervalSeconds(entries: number): number {
	return Math.min(60, 30 + Math.floor(entries / 5_000));
}

/** The child's own limit for one dump is 60 s; neo waits a little longer before it asks again on its own. */
const DUMP_GRACE_MS = 65_000;

export class Supervisor {
	private lastEntries = 0;
	private child: ChildHandle | null = null;
	private running = false;
	private restartTimer: ReturnType<typeof setTimeout> | null = null;
	private dumpTimer: ReturnType<typeof setTimeout> | null = null;
	private backoff: number;
	private startedAt = 0;
	private readonly c: SupervisorCounters = {
		parseErrors: 0,
		dropped: 0,
		unmatchedDns: 0,
		tlsTruncated: 0,
		ctLines: 0,
		packets: 0,
		invalid: 0,
		restarts: 0,
	};
	private childSources: SourceStates = {
		ct: "off",
		ctdump: "off",
		pcap: "off",
	};
	private states: SourceStates = { ct: "off", ctdump: "off", pcap: "off" };
	private readonly aggregateCbs: ((m: AggMessage) => void)[] = [];
	private readonly observationCbs: ((
		m: NameMessage | { t: "mac"; ip: string; mac: string },
	) => void)[] = [];
	private readonly lossyCbs: ((from: number, to: number) => void)[] = [];
	private readonly tickCbs: ((item: TickItem) => void)[] = [];
	private readonly now: () => number;
	private readonly minMs: number;
	private readonly maxMs: number;
	private readonly stableMs: number;

	constructor(private readonly options: SupervisorOptions) {
		this.minMs = options.backoff?.minMs ?? 1_000;
		this.maxMs = options.backoff?.maxMs ?? 60_000;
		this.stableMs = options.stableMs ?? 60_000;
		this.backoff = this.minMs;
		this.now = options.now ?? Date.now;
	}

	onAggregate(cb: (m: AggMessage) => void): void {
		this.aggregateCbs.push(cb);
	}
	onObservation(
		cb: (m: NameMessage | { t: "mac"; ip: string; mac: string }) => void,
	): void {
		this.observationCbs.push(cb);
	}
	onLossy(cb: (from: number, to: number) => void): void {
		this.lossyCbs.push(cb);
	}
	onTick(cb: (item: TickItem) => void): void {
		this.tickCbs.push(cb);
	}

	counters(): SupervisorCounters {
		return { ...this.c };
	}

	/** connected / restarting / missing for each source, or "off" while the supervisor is stopped. */
	sourceStates(): SourceStates {
		return { ...this.states };
	}

	get isRunning(): boolean {
		return this.running;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		this.backoff = this.minMs;
		this.launch();
	}

	/** Stops the child and everything it holds open (the sockets to the units, so the units end). */
	stop(): void {
		this.running = false;
		if (this.restartTimer) clearTimeout(this.restartTimer);
		if (this.dumpTimer) clearTimeout(this.dumpTimer);
		this.restartTimer = null;
		this.dumpTimer = null;
		const child = this.child;
		this.child = null;
		if (child) {
			try {
				child.send({ t: "stop" });
			} catch {
				// already gone
			}
			child.kill();
		}
		this.childSources = { ct: "off", ctdump: "off", pcap: "off" };
		this.states = { ct: "off", ctdump: "off", pcap: "off" };
	}

	/** Asks the child to read a conntrack dump now. */
	requestDump(): void {
		try {
			this.child?.send({ t: "dump" });
		} catch {
			// the child is on its way out; the restart starts with a dump
		}
		this.armDump(dumpIntervalSeconds(this.lastEntries) * 1_000 + DUMP_GRACE_MS);
	}

	private setStates(all: SourceStates) {
		this.states = all;
	}

	private launch(): void {
		if (!this.running) return;
		this.startedAt = this.now();
		this.childSources = {
			ct: "restarting",
			ctdump: "restarting",
			pcap: "restarting",
		};
		this.setStates({ ...this.childSources });
		let child: ChildHandle;
		try {
			child = this.options.spawn();
		} catch {
			this.scheduleRestart();
			return;
		}
		this.child = child;
		// the child's first dump starts by itself: if it never reports, the schedule still goes on
		this.armDump(dumpIntervalSeconds(this.lastEntries) * 1_000 + DUMP_GRACE_MS);
		child.onMessage((raw) => {
			if (this.child === child) this.handle(raw);
		});
		child.onExit(() => {
			if (this.child !== child) return;
			this.child = null;
			if (this.dumpTimer) clearTimeout(this.dumpTimer);
			this.dumpTimer = null;
			this.scheduleRestart();
		});
	}

	private scheduleRestart(): void {
		if (!this.running) return;
		// a child that lived for a while was not in a crash loop: the delay starts over
		if (this.now() - this.startedAt >= this.stableMs) this.backoff = this.minMs;
		this.setStates({
			ct: "restarting",
			ctdump: "restarting",
			pcap: "restarting",
		});
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			this.c.restarts++;
			this.launch();
		}, this.backoff);
		this.backoff = Math.min(this.backoff * 2, this.maxMs);
	}

	private handle(raw: unknown): void {
		const parsed = ChildMessage.safeParse(raw);
		if (!parsed.success) {
			this.c.invalid++;
			return;
		}
		const m = parsed.data;
		switch (m.t) {
			case "agg":
				for (const cb of this.aggregateCbs) cb(m);
				break;
			case "name":
			case "mac":
				for (const cb of this.observationCbs) cb(m);
				break;
			case "tick":
				for (const cb of this.tickCbs) cb(m.item);
				break;
			case "lossy":
				for (const cb of this.lossyCbs) cb(m.from, m.to);
				break;
			case "counters":
				this.setCounters(m);
				break;
			case "source":
				this.childSources = { ...this.childSources, [m.kind]: m.state };
				this.setStates({ ...this.childSources });
				break;
			case "dump-done":
				this.scheduleDump(m.entries);
				break;
		}
	}

	private setCounters(m: CountersMessage) {
		this.c.parseErrors = m.parseErrors;
		this.c.dropped = m.dropped;
		this.c.unmatchedDns = m.unmatchedDns;
		this.c.tlsTruncated = m.tlsTruncated;
		this.c.ctLines = m.ctLines;
		this.c.packets = m.packets;
	}

	private scheduleDump(entries: number): void {
		this.lastEntries = entries;
		this.armDump(dumpIntervalSeconds(entries) * 1_000);
	}

	/**
	 * The next dump is always scheduled: after a dump-done, and, in case the child never says one (a dump that failed, or a
	 * message that was lost), after the interval and the longest a dump may take (I1). A request arms the fallback again.
	 */
	private armDump(delayMs: number): void {
		if (!this.running || !this.child) return;
		if (this.dumpTimer) clearTimeout(this.dumpTimer);
		this.dumpTimer = setTimeout(() => {
			this.dumpTimer = null;
			this.requestDump();
		}, delayMs);
		this.dumpTimer.unref?.();
	}
}

// ---- the two ways to have a child ----

/** The child as a process: node, the child's file, and an IPC channel. It gets no environment but what it needs. */
export function forkChild(childFile?: string): ChildHandle {
	const here = import.meta.url;
	const ts = here.endsWith(".ts");
	const file =
		childFile ?? fileURLToPath(new URL(ts ? "./child.ts" : "./child.js", here));
	const proc = fork(file, [], {
		env: { NEO_FLOWS_CHILD: "1", PATH: process.env.PATH ?? "" },
		execArgv: ts ? process.execArgv : [],
		serialization: "json",
		stdio: ["ignore", "inherit", "inherit", "ipc"],
	});
	let exited = false;
	return {
		send: (msg) => {
			if (!exited && proc.connected) proc.send(msg);
		},
		onMessage: (cb) => {
			proc.on("message", cb);
		},
		onExit: (cb) => {
			proc.once("exit", (code, signal) => {
				exited = true;
				cb(signal ?? `exit ${code}`);
			});
			proc.once("error", () => {
				if (!exited) {
					exited = true;
					cb("error");
				}
			});
		},
		kill: () => {
			if (!exited) proc.kill("SIGTERM");
		},
	};
}

/**
 * The child inside neo, on a scripted source (the mock host): the same parsing and limits, no process. A crash here would be
 * neo's crash, which is why only the mock host does this.
 */
export function inProcessChild(
	source: FlowSource,
	tuning: Partial<ChildOptions> = {},
): () => ChildHandle {
	return () => {
		let message: ((msg: unknown) => void) | null = null;
		let exit: ((reason: string) => void) | null = null;
		const running = startChild({
			...tuning,
			source,
			send: (msg) => {
				// delivered later, like a real channel
				queueMicrotask(() => message?.(JSON.parse(JSON.stringify(msg))));
				return true;
			},
		});
		let done = false;
		return {
			send: (msg) => {
				if (msg.t === "dump") void running.dump();
			},
			onMessage: (cb) => {
				message = cb;
			},
			onExit: (cb) => {
				exit = cb;
			},
			kill: () => {
				if (done) return;
				done = true;
				running.stop();
				exit?.("killed");
			},
		};
	};
}
