import {
	BACKUP_KIND_ORDER,
	type BackupSubject,
	type JobId,
	type MountName,
	NeoError,
} from "@neo/shared";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import type { BackupStore } from "./store.js";
import { nextPlanned } from "./time.js";

/** A backup item of a kind that has no table of its own: neo, folders of this host, other servers (B2, B6). */
export type ItemSubject = {
	kind:
		| "neo"
		| "host-folders"
		| "server-folders"
		| "server-project"
		| "server-container"
		| "icloud";
	itemId: string;
};
export type SchedulerSubject = BackupSubject | ItemSubject;

/** What one kind of subject (a machine, a stack, the items layer's kinds) lends the scheduler. */
export interface SubjectKind {
	/** Subjects whose planned time has passed without a backup of their own since. */
	due(now: number): Promise<SchedulerSubject[]>;
	/** Starts the backup; rejects with CONFLICT while the subject is busy with something else. */
	start(subject: SchedulerSubject): Promise<JobId>;
	/** Its runs may take days and do not use the repository: the other kinds do not wait for them. */
	detached?: boolean;
	/** A subject that could not be started for good (busy for over two hours, share down ...): records the failure. */
	failed?(subject: SchedulerSubject, error: unknown): void;
}

export interface SchedulerDeps {
	clock: () => number;
	jobs: Pick<JobService, "get">;
	/** False: not yet (the catch-up gate after neo started); a tick starts nothing. Default: always. */
	gate?: () => boolean;
	/** Every 30 s. */
	intervalMs?: number;
	/** How long a busy subject waits before its backup fails with "busy". */
	busyWaitMs?: number;
	onError?: (what: string, error: unknown) => void;
}

const subjectKey = (s: SchedulerSubject): string =>
	s.kind === "machine"
		? `machine:${s.uuid}`
		: s.kind === "stack"
			? `stack:${s.stackId}`
			: `${s.kind}:${s.itemId}`;

/**
 * One scheduler loop for every kind of backup (4.3b): at most one backup runs at a time across all kinds, a second due
 * subject waits for the first. The kinds are asked in a fixed order (machines, stacks, neo, host folders, servers: the
 * order of `BACKUP_KIND_ORDER`, whatever order they were registered in). A missed time (the host was off) runs once when the
 * host is back, never several catch-ups: that is the kind's `due`, which compares the last planned time with the last attempt.
 */
export class BackupScheduler {
	private readonly kinds = new Map<SchedulerSubject["kind"], SubjectKind>();
	private current: { jobId: string } | null = null;
	private readonly waiting = new Map<string, number>();
	private timer: ReturnType<typeof setInterval> | undefined;
	private ticking = false;

	constructor(private readonly deps: SchedulerDeps) {}

	/** Returns the function that removes the kind again. */
	registerSubjectKind(
		kind: SchedulerSubject["kind"],
		impl: SubjectKind,
	): () => void {
		if (this.kinds.has(kind))
			throw new Error(`backup subject kind registered twice: ${kind}`);
		this.kinds.set(kind, impl);
		return () => void this.kinds.delete(kind);
	}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			void this.tick().catch((e) =>
				this.deps.onError?.("backup scheduler tick failed", e),
			);
		}, this.deps.intervalMs ?? 30_000);
		this.timer.unref();
		void this.tick().catch((e) =>
			this.deps.onError?.("backup scheduler tick failed", e),
		);
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** Is a backup of any kind running right now (one at a time)? */
	busy(): boolean {
		if (!this.current) return false;
		const view = this.deps.jobs.get(this.current.jobId);
		if (view && !isFinal(view.state)) return true;
		this.current = null;
		return false;
	}

	/** One pass: starts the first due subject, unless a backup is running. */
	async tick(): Promise<void> {
		if (this.ticking || (this.deps.gate && !this.deps.gate())) return;
		this.ticking = true;
		try {
			const now = this.deps.clock();
			const ordered = [...this.kinds].sort(
				([a], [b]) =>
					BACKUP_KIND_ORDER.indexOf(a) - BACKUP_KIND_ORDER.indexOf(b),
			);
			let taken = this.busy();
			for (const [, impl] of ordered) {
				if (taken && !impl.detached) continue;
				for (const subject of await impl.due(now)) {
					const key = subjectKey(subject);
					try {
						const jobId = await impl.start(subject);
						this.waiting.delete(key);
						if (impl.detached) continue;
						this.current = { jobId };
						taken = true;
						break;
					} catch (error) {
						const busy =
							error instanceof NeoError &&
							error.code === "CONFLICT" &&
							/busy/i.test(error.message);
						if (busy) {
							const since = this.waiting.get(key) ?? now;
							this.waiting.set(key, since);
							if (now - since < (this.deps.busyWaitMs ?? 2 * 3_600_000))
								continue;
							this.waiting.delete(key);
							impl.failed?.(
								subject,
								new NeoError(
									"CONFLICT",
									"It stayed busy for two hours; the backup was skipped",
								),
							);
							continue;
						}
						this.waiting.delete(key);
						impl.failed?.(subject, error);
						this.deps.onError?.("a scheduled backup could not start", error);
					}
				}
			}
		} finally {
			this.ticking = false;
		}
	}
}

/**
 * The share is in use when a scheduled backup is due on it within `windowMs` (10 minutes), so it is not unmounted just
 * before the backup needs it. `plans` lists the enabled schedules.
 */
export function dueSoonUser(
	deps: {
		clock: () => number;
		store: Pick<BackupStore, "enabledSchedules">;
		zone: () => string;
	},
	windowMs = 10 * 60_000,
) {
	return async (share: MountName): Promise<string[]> => {
		const now = deps.clock();
		for (const { schedule } of deps.store.enabledSchedules()) {
			if (schedule.target.mount !== share) continue;
			const next = nextPlanned(now, schedule.at, schedule.days, deps.zone());
			if (next !== null && next - now <= windowMs)
				return ["a scheduled backup is due on it within 10 minutes"];
		}
		return [];
	};
}
