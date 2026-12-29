import { type AppId, appsOfJob, type JobKind, NeoError } from "@neo/shared";

/** What a call gets that would start something while neod is about to restart. */
export const HOLDING_TEXT = "neod is about to restart. Try again in a moment.";

/** Whether the network that asks sees an app: of one it does not see, nothing is named. */
export type Sees = (app: AppId) => boolean;

/** A sentence about something under way that a restart of neod would cut off, or null. */
export type RestartSource = (sees: Sees) => string | null;

/**
 * The one answer to "would a restart of neod cut something off now?", and the way to hold new work back while a change
 * that ends in a restart is under way.
 */
export class RestartGate {
	private readonly sources: RestartSource[] = [];
	private readonly tracked = new Map<symbol, string>();
	/** The number of the hold in force, 0 when none is. */
	private held = 0;
	private holds = 0;
	private why = HOLDING_TEXT;
	private timer: ReturnType<typeof setTimeout> | undefined;

	add(source: RestartSource): void {
		this.sources.push(source);
	}

	/** Counts one piece of work that only lives while its request does; call the answer when it is over. */
	track(what: string): () => void {
		const key = Symbol();
		this.tracked.set(key, what);
		return () => void this.tracked.delete(key);
	}

	/** One piece of what `track` counts, or null. */
	work(): string | null {
		for (const what of this.tracked.values()) return what;
		return null;
	}

	running(sees: Sees = () => true): string | null {
		const work = this.work();
		if (work) return work;
		for (const source of this.sources) {
			const what = source(sees);
			if (what) return what;
		}
		return null;
	}

	holding(): boolean {
		return this.held !== 0;
	}

	/** What a call is told that would start something now. */
	reason(): string {
		return this.why;
	}

	/** Holds new work back until the answer is called. One change at a time. */
	hold(why: string = HOLDING_TEXT): () => void {
		if (this.holding()) throw new NeoError("CONFLICT", this.why);
		this.why = why;
		this.holds += 1;
		const mine = this.holds;
		this.held = mine;
		return () => {
			if (this.held !== mine) return;
			this.held = 0;
			clearTimeout(this.timer);
		};
	}

	/** After the restart was asked for: should it not come, new work is let in again after `ms`. */
	openAfter(ms: number): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.held = 0;
		}, ms);
		this.timer.unref?.();
	}
}

/** No job starts while the gate is held. The `busy:` reason makes the backup scheduler wait instead of skipping. */
export function holdJobs(
	gate: RestartGate,
	jobs: { addStartGuard(guard: () => string | null): () => void },
): void {
	jobs.addStartGuard(() => (gate.holding() ? `busy: ${gate.reason()}` : null));
}

/** Something that knows whether it is working on a thing: a queue of machines, stacks or images. */
interface Worker {
	busyWith(): string | null;
}

export interface CutDeps {
	jobs: { cutByRestart(): { kind: string; target: string | null }[] };
	boxes?: { underWay(): "setup" | "update" | null };
	machines?: Worker;
	/** Stacks, images and App Store installs. */
	workers?: (Worker | undefined)[];
	assistant?: { answering(): boolean };
	drop?: { underWay(): boolean };
	/** A drive being set up, formatted or partitioned. */
	disks?: { busy(): string | null };
	/** The reason of a running hardware check, as jobs and updates of neod get it. */
	hwcheck?: () => string | null;
}

/** The services of neod that do work a restart would cut off. The helper refuses on its own while apt runs. */
export function cutSources(deps: CutDeps): RestartSource[] {
	return [
		(sees) => {
			const [job] = deps.jobs.cutByRestart();
			if (!job) return null;
			const named = job.target ? `${job.kind}, ${job.target}` : job.kind;
			// the kind names its app too
			const what = appsOfJob(job.kind as JobKind).every(sees)
				? ` (${named})`
				: "";
			return `A job would be cut off${what}. Wait until it is done, or cancel it where you started it.`;
		},
		...workSources(deps),
		() =>
			deps.assistant?.answering()
				? "The Assistant is answering. Wait for the answer, or stop it, first."
				: null,
	];
}

export const machineWorkText = (machine: string, sees: Sees): string =>
	`A machine is being worked on${sees("machines") ? ` (${machine})` : ""}. Wait until that is done.`;

/** Of these, what neither is a job nor may be cut by a restart of the whole server. */
export function workSources(
	deps: Omit<CutDeps, "jobs" | "assistant">,
): RestartSource[] {
	return [
		() => {
			const box = deps.boxes?.underWay();
			if (box === "setup")
				return "A second box is being set up. Finish or cancel it under Settings > Boxes first.";
			return box === "update"
				? "A box is being updated. Wait until that is done."
				: null;
		},
		(sees) => {
			const machine = deps.machines?.busyWith();
			return machine ? machineWorkText(machine, sees) : null;
		},
		() =>
			deps.workers?.some((worker) => worker?.busyWith())
				? "A stack or an image is being worked on. Wait until that is done."
				: null,
		() =>
			deps.drop?.underWay()
				? "Drop is receiving or moving an upload. Wait until that is done."
				: null,
		() => deps.disks?.busy() ?? null,
		() => deps.hwcheck?.()?.replace(/^busy: a/, "A") ?? null,
	];
}
