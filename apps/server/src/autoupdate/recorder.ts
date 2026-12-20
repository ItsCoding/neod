import type { HeldPart, RunStep, SafetyRef } from "@neo/shared";
import type { JobContext } from "../jobs/service.js";
import type { AutoUpdateStore } from "./store.js";

/** The longest step detail the run keeps (longer ones are cut). */
export const MAX_DETAIL = 500;

/** What a pipeline uses to tell the run page and the job log what it does. */
export interface RunRecorder {
	/** Runs one named step. A step that throws is recorded as failed and the error goes on. */
	step<T>(
		name: string,
		fn: (s: {
			detail(text: string): void;
			job(jobId: string): void;
		}) => Promise<T>,
	): Promise<T>;
	/** A step that did not apply, with the reason. */
	skip(name: string, detail: string): void;
	/**
	 * A step that stays running: the host is about to restart, neo stops with it, and the next start settles the run
	 * (`PipelineResult.leaveOpen`). Closed as failed when the run ends the normal way.
	 */
	leave(name: string, detail: string): void;
	log(line: string): void;
	/** A part of the update that waits for the owner. */
	held(part: HeldPart): void;
	/** The backup, snapshot or bundle taken before the update. */
	safety(ref: SafetyRef | null): void;
}

const cut = (text: string): string => text.slice(0, MAX_DETAIL);

/** Writes every change to the run row, and mirrors the steps to the job's log. */
export class RunRecorderImpl implements RunRecorder {
	private readonly steps: RunStep[] = [];
	private readonly heldParts: HeldPart[] = [];
	private safetyRef: SafetyRef | null = null;

	constructor(
		private readonly store: AutoUpdateStore,
		private readonly runId: string,
		private readonly clock: () => number,
		private readonly job: Pick<JobContext<unknown>, "log" | "progress">,
	) {}

	async step<T>(
		name: string,
		fn: (s: {
			detail(text: string): void;
			job(jobId: string): void;
		}) => Promise<T>,
	): Promise<T> {
		const step: RunStep = {
			name,
			state: "running",
			startedAt: this.clock(),
			endedAt: null,
			detail: null,
			jobId: null,
		};
		this.steps.push(step);
		this.persist();
		this.job.progress(null, name);
		this.job.log(`${name}: started`);
		try {
			const result = await fn({
				detail: (text) => {
					step.detail = cut(text);
					this.persist();
				},
				job: (jobId) => {
					step.jobId = jobId;
					this.persist();
				},
			});
			step.state = "done";
			step.endedAt = this.clock();
			this.persist();
			this.job.log(`${name}: done${step.detail ? ` (${step.detail})` : ""}`);
			return result;
		} catch (error) {
			step.state = "failed";
			step.endedAt = this.clock();
			step.detail = cut(error instanceof Error ? error.message : String(error));
			this.persist();
			this.job.log(`${name}: failed (${step.detail})`);
			throw error;
		}
	}

	skip(name: string, detail: string): void {
		const now = this.clock();
		this.steps.push({
			name,
			state: "skipped",
			startedAt: now,
			endedAt: now,
			detail: cut(detail),
			jobId: null,
		});
		this.persist();
		this.job.log(`${name}: skipped (${cut(detail)})`);
	}

	leave(name: string, detail: string): void {
		this.steps.push({
			name,
			state: "running",
			startedAt: this.clock(),
			endedAt: null,
			detail: cut(detail),
			jobId: null,
		});
		this.persist();
		this.job.progress(null, name);
		this.job.log(`${name}: started (${cut(detail)})`);
	}

	log(line: string): void {
		this.job.log(line);
	}

	held(part: HeldPart): void {
		this.heldParts.push(part);
		this.store.updateRun(this.runId, { held: [...this.heldParts] });
	}

	safety(ref: SafetyRef | null): void {
		this.safetyRef = ref;
		this.store.updateRun(this.runId, { safety: ref });
	}

	/** What the run row gets when the pipeline returns. */
	result(): { held: HeldPart[]; safety: SafetyRef | null } {
		return { held: [...this.heldParts], safety: this.safetyRef };
	}

	/** A step still running when the pipeline returns (it was cancelled) is closed as failed. */
	close(): void {
		const now = this.clock();
		for (const s of this.steps)
			if (s.state === "running") {
				s.state = "failed";
				s.endedAt = now;
				s.detail = s.detail ?? "Interrupted";
			}
		this.persist();
	}

	private persist(): void {
		this.store.updateRun(this.runId, {
			steps: this.steps.map((s) => ({ ...s })),
		});
	}
}
