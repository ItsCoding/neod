import { GitStacks } from "./service.js";

const SWEEP_MS = 3_600_000;

export interface PollerOptions {
	service: Pick<GitStacks, "pollTargets" | "check">;
	clock: () => number;
	/** 0..1 (a seam for tests). */
	random?: () => number;
	/** Looks at the schedule this often. */
	tickMs?: number;
	/** `NEO_GIT_POLL_SECONDS`: every poll interval is this many seconds (tests only). */
	intervalOverrideSeconds?: number;
	/** Deletes the draft keys of setups that were never finished; run at the start and then every hour. */
	sweep?: () => void;
	onError?: (error: unknown) => void;
}

/**
 * Polls the stacks whose auto-deploy mode is `poll`: every `pollMinutes` plus 0 to 20 % jitter, doubling after a
 * failure up to an hour. One check at a time; the check itself stores its failures.
 */
export class GitPoller {
	private readonly next = new Map<string, number>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private sweeper: ReturnType<typeof setInterval> | null = null;
	private running = false;

	constructor(private readonly o: PollerOptions) {}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => void this.tick(), this.o.tickMs ?? 5_000);
		this.timer.unref?.();
		this.sweep();
		this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
		this.sweeper.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		if (this.sweeper) clearInterval(this.sweeper);
		this.sweeper = null;
		this.next.clear();
	}

	private sweep(): void {
		try {
			this.o.sweep?.();
		} catch (error) {
			this.o.onError?.(error);
		}
	}

	private delayMs(pollMinutes: number, failCount: number): number {
		const base = this.o.intervalOverrideSeconds
			? this.o.intervalOverrideSeconds * 2 ** Math.min(failCount, 6)
			: GitStacks.intervalSeconds(pollMinutes, failCount);
		const seconds = Math.min(
			Math.max(base, 1),
			failCount > 0 ? 3600 : Number.POSITIVE_INFINITY,
		);
		return seconds * 1000 * (1 + 0.2 * (this.o.random ?? Math.random)());
	}

	/** Checks every stack that is due. Exposed for tests. */
	async tick(): Promise<void> {
		if (this.running) return;
		this.running = true;
		try {
			const now = this.o.clock();
			const targets = this.o.service.pollTargets();
			const names = new Set(targets.map((t) => t.name));
			for (const name of [...this.next.keys()])
				if (!names.has(name)) this.next.delete(name);
			for (const target of targets) {
				const due = this.next.get(target.name);
				// A stack seen for the first time is checked at once, then on its schedule.
				if (due !== undefined && due > now) continue;
				try {
					await this.o.service.check(target.name);
				} catch (error) {
					this.o.onError?.(error);
				}
				const failCount =
					this.o.service.pollTargets().find((t) => t.name === target.name)
						?.failCount ?? 0;
				this.next.set(
					target.name,
					this.o.clock() + this.delayMs(target.pollMinutes, failCount),
				);
			}
		} finally {
			this.running = false;
		}
	}
}
