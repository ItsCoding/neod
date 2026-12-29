import type { AttentionItem, DataSlot } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stackNasWanted } from "../db/schema.js";
import { stackHref } from "./attention.js";
import {
	depKey,
	type NotReady,
	type StackStorageDep,
	type StorageGates,
} from "./storage-gate.js";

// 3.18: stacks that depend on storage that is not always there (a NAS share, a data disk) and what happens when it goes
// and comes back.
//
// "Wanted" is neo's memory that the owner wants the stack running while it depends on such storage: set when the stack
// was seen running (or the owner asked to run it and was refused), cleared when the owner stops, downs or deletes it.
// It is what lets neo start the stack after a reboot that came up before the share did, without ever starting a stack
// the owner stopped. Containers are never stopped by neo when a share stalls: a hard NFS mount blocks I/O instead of
// losing data. A data disk that is gone is another matter: what runs on it is stopped, and started again when the disk
// is back.

/** The persisted "wanted running" marks. */
export class NasWanted {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	/** The newest revision a stack had when it was stopped, since neod started. */
	private readonly stoppedAt = new Map<string, number>();
	/** How often each stack was stopped or forgotten since neod started: what was read before that is old. */
	private readonly stops = new Map<string, number>();

	changes(stackId: string): number {
		return this.stops.get(stackId) ?? 0;
	}

	/** The stack was stopped or downed; `rev` is its newest revision. */
	stopped(stackId: string, rev: number): void {
		this.stoppedAt.set(stackId, rev);
		this.clear(stackId);
	}

	/**
	 * Revision `rev` was deployed: the stack is wanted, unless it was stopped after that deploy. The word of a deploy can come
	 * late (it waits for Docker, or for the deletes of a start).
	 */
	deployed(stackId: string, rev: number): void {
		if (rev > (this.stoppedAt.get(stackId) ?? 0)) this.renew(stackId);
	}

	/** Wanted, and as of now: on the storage that is there now. */
	renew(stackId: string): void {
		const since = this.clock();
		this.db
			.insert(stackNasWanted)
			.values({ stackId, since })
			.onConflictDoUpdate({ target: stackNasWanted.stackId, set: { since } })
			.run();
	}

	mark(stackId: string): void {
		this.db
			.insert(stackNasWanted)
			.values({ stackId, since: this.clock() })
			.onConflictDoNothing()
			.run();
	}

	clear(stackId: string): void {
		this.stops.set(stackId, this.changes(stackId) + 1);
		this.db
			.delete(stackNasWanted)
			.where(eq(stackNasWanted.stackId, stackId))
			.run();
	}

	has(stackId: string): boolean {
		return this.since(stackId) !== null;
	}

	/** Since when it is wanted; null when it is not. */
	since(stackId: string): number | null {
		return (
			this.db
				.select()
				.from(stackNasWanted)
				.where(eq(stackNasWanted.stackId, stackId))
				.get()?.since ?? null
		);
	}
}

/** A container that restarts or is paused is not running a program, and it holds its folders all the same. */
const HOLDING: ReadonlySet<string> = new Set([
	"running",
	"restarting",
	"paused",
]);

export const countContainers = (
	containers: readonly { state: string }[],
): { total: number; running: number } => ({
	total: containers.length,
	running: containers.filter((c) => HOLDING.has(c.state)).length,
});

export interface WatchHost {
	/** The stacks that were deployed. */
	stacks(): { id: string; name: string }[];
	/** The storage dependencies of a stack (its host paths through the gates). */
	depsOf(stackId: string): Promise<StackStorageDep[]>;
	containers(name: string): Promise<{ total: number; running: number }>;
	busy(name: string): boolean;
	/** `stack.action up`. */
	up(name: string): Promise<unknown>;
	/** The data neod placed for the stack is on the very disk that is at `slot` now, also when that was forgotten and set up again. */
	sameDisk?(stackId: string, slot: DataSlot): boolean;
	/** neod's own stop, when the storage under a running stack is gone: it leaves the owner's wish as it is. */
	stop?(name: string): Promise<unknown>;
}

export interface NasWatchDeps {
	gates: StorageGates;
	wanted: NasWanted;
	host: WatchHost;
	clock: () => number;
	/** Default 30 s. */
	intervalMs?: number;
	/** The pause between two tries to start the same stack; default 2 minutes. */
	retryMs?: number;
	log?: (line: string) => void;
	onError?: (error: unknown) => void;
}

export class NasWatch {
	private timer: NodeJS.Timeout | null = null;
	private off: (() => void) | null = null;
	private running = false;
	private again = false;
	/** stack id -> what it waits for (it is wanted, not running, and a dependency is not ready) */
	private readonly waiting = new Map<string, NotReady>();
	/** stack name -> items for stacks that run on storage that does not answer */
	private stalled: AttentionItem[] = [];
	private readonly tried = new Map<string, number>();

	constructor(private readonly d: NasWatchDeps) {}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(
			() => void this.tick(),
			this.d.intervalMs ?? 30_000,
		);
		this.timer.unref?.();
		this.off = this.d.gates.onReady(() => void this.tick());
		void this.tick();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.off?.();
		this.off = null;
	}

	/** True while the stack is wanted, not running, and waits for storage. */
	isWaiting(stackId: string): boolean {
		return this.waiting.has(stackId);
	}

	/** What kind of storage the stack waits for, or null. */
	waitingFor(stackId: string): StackStorageDep["kind"] | null {
		return this.waiting.get(stackId)?.dep.kind ?? null;
	}

	/** How many stacks wait for the data disk at each place. */
	waitingByDisk(): Map<string, number> {
		const found = new Map<string, number>();
		for (const { dep } of this.waiting.values())
			if (dep.kind === "block" && dep.slot)
				found.set(dep.slot, (found.get(dep.slot) ?? 0) + 1);
		return found;
	}

	/** A deploy or start was refused because storage is not there: remember that the owner wants it running. */
	refused(stackId: string, bad: NotReady): void {
		this.d.wanted.renew(stackId);
		this.waiting.set(stackId, bad);
	}

	attention(): AttentionItem[] {
		return this.stalled;
	}

	/** One pass; a pass that is asked for while another runs is run once more after it. */
	async tick(): Promise<void> {
		if (this.running) {
			this.again = true;
			return;
		}
		this.running = true;
		try {
			do {
				this.again = false;
				await this.pass();
			} while (this.again);
		} catch (error) {
			this.d.onError?.(error);
		} finally {
			this.running = false;
		}
	}

	private async pass(): Promise<void> {
		const stalled: AttentionItem[] = [];
		const live = new Set<string>();
		for (const stack of this.d.host.stacks()) {
			live.add(stack.id);
			// A deploy, an action, a backup or a restore is under way: what the containers show now is not the owner's wish
			// (a stop leaves the container running for seconds, and a pass then would mark the stack wanted again).
			if (this.d.host.busy(stack.name)) continue;
			// Asked again before anything is written or stopped: the owner may have stopped it while this looked.
			const seen = this.d.wanted.changes(stack.id);
			const untouched = () =>
				this.d.wanted.changes(stack.id) === seen &&
				!this.d.host.busy(stack.name);
			try {
				const deps = await this.d.host.depsOf(stack.id);
				if (deps.length === 0) {
					this.waiting.delete(stack.id);
					continue;
				}
				const { total, running } = await this.d.host.containers(stack.name);
				const bad = await this.d.gates.firstNotReady(deps, { start: false });
				if (running > 0) {
					const lost = this.d.host.stop
						? await this.d.gates.firstLost(deps)
						: null;
					if (!untouched()) continue;
					this.d.wanted.mark(stack.id);
					if (lost) {
						// neod's own stop: the stack stays wanted, and is brought up without the pause
						this.waiting.set(stack.id, lost);
						this.tried.delete(stack.id);
						await this.d.host.stop?.(stack.name);
						continue;
					}
					this.waiting.delete(stack.id);
					// it runs on a disk that is newer than its mark: the owner put it there, and it may come back to it
					if (await this.newer(stack.id, deps)) this.d.wanted.renew(stack.id);
					if (bad?.dep.kind === "nas")
						stalled.push({
							id: `stack-nas-stalled:${stack.name}`,
							level: "warn",
							title: `${stack.name} uses ${describe(bad.dep)}, which is not answering`,
							detail:
								"neod does not stop the containers: a hard NFS mount blocks reads and writes until the NAS answers again.",
							href: stackHref(stack.name, "storage"),
						});
					if (!bad && total > running) await this.bringUp(stack.name, stack.id);
					continue;
				}
				if (!this.d.wanted.has(stack.id)) {
					this.waiting.delete(stack.id);
					continue;
				}
				if (bad) {
					this.waiting.set(stack.id, bad);
					continue;
				}
				this.waiting.delete(stack.id);
				const other = await this.newer(stack.id, deps);
				if (!untouched()) continue;
				if (other) {
					this.d.wanted.clear(stack.id);
					this.d.log?.(
						`${stack.name} was not started: another disk is at the place of the one it ran on (${depKey(other)}). Start it by hand when that is right.`,
					);
					continue;
				}
				await this.bringUp(stack.name, stack.id);
			} catch (error) {
				this.d.onError?.(error);
			}
		}
		for (const id of this.waiting.keys())
			if (!live.has(id)) this.waiting.delete(id);
		this.stalled = stalled;
	}

	private async newer(
		stackId: string,
		deps: StackStorageDep[],
	): Promise<StackStorageDep | null> {
		const since = this.d.wanted.since(stackId);
		if (since === null) return null;
		const unsure = deps.filter(
			(d) =>
				d.kind !== "block" ||
				!d.slot ||
				!this.d.host.sameDisk?.(stackId, d.slot),
		);
		return this.d.gates.firstNewer(unsure, since);
	}

	private async bringUp(name: string, id: string): Promise<void> {
		if (this.d.host.busy(name)) return;
		const last = this.tried.get(id);
		const now = this.d.clock();
		if (last !== undefined && now - last < (this.d.retryMs ?? 120_000)) return;
		this.tried.set(id, now);
		await this.d.host.up(name);
	}
}

const describe = (dep: StackStorageDep): string =>
	dep.kind === "nas" ? `NAS ${dep.share}` : depKey(dep);
