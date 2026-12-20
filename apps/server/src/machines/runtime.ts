import type { VmDriver } from "@neo/host";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { machineRuntime } from "../db/schema.js";
import type { Timers } from "../metrics/service.js";

/**
 * When each machine last started and when its last stop was seen. Kept in the database so an uptime and "Ran 2 d ago"
 * survive a restart of neo. The row stays after a stop; a start clears `stoppedAt`.
 */
export class MachineRuntime {
	constructor(private readonly db: Db) {}

	private row(uuid: string) {
		return this.db
			.select({
				startedAt: machineRuntime.startedAt,
				stoppedAt: machineRuntime.stoppedAt,
			})
			.from(machineRuntime)
			.where(eq(machineRuntime.uuid, uuid))
			.get();
	}

	/** The start of a machine that runs; null when unknown or when the row says it stopped after that start. */
	startedAt(uuid: string): number | null {
		const row = this.row(uuid);
		if (!row || row.startedAt === 0) return null;
		if (row.stoppedAt !== null && row.stoppedAt >= row.startedAt) return null;
		return row.startedAt;
	}

	/** When the machine's last stop was seen; null when none was (or it started again since). */
	stoppedAt(uuid: string): number | null {
		const row = this.row(uuid);
		if (!row || row.stoppedAt === null) return null;
		return row.stoppedAt >= row.startedAt ? row.stoppedAt : null;
	}

	/** A start (the event time): replaces the last one and clears the stop. */
	set(uuid: string, ms: number): void {
		this.db
			.insert(machineRuntime)
			.values({ uuid, startedAt: ms, stoppedAt: null })
			.onConflictDoUpdate({
				target: machineRuntime.uuid,
				set: { startedAt: ms, stoppedAt: null },
			})
			.run();
	}

	/**
	 * A stop that was seen (an event, or a poll that found the machine stopped). Recorded once per run: a second
	 * call keeps the first time. A machine whose start was never seen gets a row with start 0.
	 */
	stopped(uuid: string, at: number): void {
		const row = this.row(uuid);
		if (row && row.stoppedAt !== null && row.stoppedAt >= row.startedAt) return;
		this.db
			.insert(machineRuntime)
			.values({ uuid, startedAt: 0, stoppedAt: at })
			.onConflictDoUpdate({
				target: machineRuntime.uuid,
				set: { stoppedAt: at },
			})
			.run();
	}

	/**
	 * A poll found the machine stopped (for example after a restart of neo). Fills `stoppedAt` when a start is on
	 * record that no stop followed; a machine neo never saw start gets no invented time.
	 */
	reconcileStopped(uuid: string, now: number): void {
		if (this.row(uuid)) this.stopped(uuid, now);
	}

	/** The machine is gone. */
	forget(uuid: string): void {
		this.db.delete(machineRuntime).where(eq(machineRuntime.uuid, uuid)).run();
	}
}

export type Address = { ip: string; source: "agent" | "lease" | "arp" };

const ARP_RETRY_MS = 10_000;
const ARP_ATTEMPTS = 3;
const LOOKUP_CONCURRENCY = 4;

/**
 * The guest address of each running machine (L11): looked up every poll and right after a start. The first answer
 * after a start can be empty (the guest has no address yet, arp needs traffic), so it is tried up to 3 times 10 s
 * apart. An empty answer never clears a known address; stopping the machine does (`forget`).
 */
export class AddressTracker {
	private readonly known = new Map<string, Address>();
	private readonly agentSeen = new Set<string>();
	private readonly retries = new Map<string, unknown>();
	private readonly timers: Timers;

	constructor(
		private readonly opts: {
			driver: Pick<VmDriver, "addresses">;
			/** An address appeared or changed. */
			onChange: (name: string) => void;
			/** The guest agent answered for the first time since this machine started. */
			onAgent?: (name: string) => void;
			onError?: (error: unknown) => void;
			timers?: Timers;
		},
	) {
		this.timers = opts.timers ?? { setTimeout, clearTimeout };
	}

	get(name: string): Address | null {
		return this.known.get(name) ?? null;
	}

	/** One lookup per running machine. */
	async refresh(names: string[]): Promise<void> {
		let next = 0;
		const worker = async (): Promise<void> => {
			for (;;) {
				const name = names[next++];
				if (name === undefined) return;
				await this.lookup(name);
			}
		};
		await Promise.all(
			Array.from(
				{ length: Math.min(LOOKUP_CONCURRENCY, names.length) },
				worker,
			),
		);
	}

	/** A machine just started: look now, and again every 10 s (3 times in all) while there is no answer. */
	poke(name: string): void {
		this.cancelRetry(name);
		void this.attempt(name, 1);
	}

	forget(name: string): void {
		this.cancelRetry(name);
		this.known.delete(name);
		this.agentSeen.delete(name);
	}

	stop(): void {
		for (const handle of this.retries.values())
			this.timers.clearTimeout(handle);
		this.retries.clear();
	}

	private cancelRetry(name: string): void {
		const handle = this.retries.get(name);
		if (handle !== undefined) this.timers.clearTimeout(handle);
		this.retries.delete(name);
	}

	private async attempt(name: string, n: number): Promise<void> {
		const found = await this.lookup(name);
		if (found || n >= ARP_ATTEMPTS) return;
		const handle = this.timers.setTimeout(() => {
			this.retries.delete(name);
			void this.attempt(name, n + 1);
		}, ARP_RETRY_MS);
		(handle as { unref?: () => void } | undefined)?.unref?.();
		this.retries.set(name, handle);
	}

	private async lookup(name: string): Promise<boolean> {
		try {
			const found = await this.opts.driver.addresses(name);
			if (!found) return false;
			const before = this.known.get(name);
			this.known.set(name, found);
			if (!before || before.ip !== found.ip || before.source !== found.source)
				this.opts.onChange(name);
			if (found.source === "agent" && !this.agentSeen.has(name)) {
				this.agentSeen.add(name);
				this.opts.onAgent?.(name);
			}
			return true;
		} catch (error) {
			this.opts.onError?.(error);
			return false;
		}
	}
}
