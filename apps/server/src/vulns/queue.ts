import type { JobKind, JobView } from "@neo/shared";
import type { JobService } from "../jobs/service.js";

/** The job kinds of the scanner. At most one of them runs at a time. */
export const VULN_JOB_KINDS: readonly JobKind[] = [
	"vuln.scan",
	"vuln.db.update",
	"vuln.image.check",
];

export interface VulnRequest {
	kind: "vuln.scan" | "vuln.db.update" | "vuln.image.check";
	params: unknown;
	/** Two requests with the same key are one while the first waits. */
	key: string;
}

export interface VulnSubmit {
	/** The job that was started, or null when the request waits for the one that runs. */
	jobId: string | null;
	queued: boolean;
}

export interface VulnQueue {
	submit(request: VulnRequest): Promise<VulnSubmit>;
	/** How many requests wait. */
	pending(): number;
	/** Whether a scanner job runs. */
	busy(): boolean;
	stop(): void;
}

/**
 * One scanner job at a time (spec section 6.2). A request that comes while one runs waits, and the next one starts when the
 * running one ends. The waiting list lives in memory: a restart drops it, and the schedule asks again at its next tick.
 */
export function createVulnQueue(o: {
	jobs: Pick<JobService, "start" | "list" | "onSettled">;
	onError: (what: string, error: unknown) => void;
}): VulnQueue {
	const waiting: VulnRequest[] = [];
	let starting = false;
	const active = () =>
		o.jobs.list({ active: true }).some((j) => VULN_JOB_KINDS.includes(j.kind));

	async function pump(): Promise<void> {
		if (starting) return;
		starting = true;
		try {
			while (waiting.length > 0 && !active()) {
				const next = waiting.shift();
				if (!next) break;
				try {
					await o.jobs.start(next.kind, next.params);
				} catch (error) {
					o.onError(`a queued ${next.kind}`, error);
				}
			}
		} finally {
			starting = false;
		}
	}

	const stopListening = o.jobs.onSettled((view: JobView) => {
		if (VULN_JOB_KINDS.includes(view.kind)) void pump();
	});

	return {
		async submit(request) {
			if (starting || active()) {
				if (!waiting.some((w) => w.key === request.key)) waiting.push(request);
				return { jobId: null, queued: true };
			}
			starting = true;
			try {
				const job = await o.jobs.start(request.kind, request.params);
				return { jobId: job.id, queued: false };
			} finally {
				starting = false;
				// requests that came in while this one was starting
				void pump();
			}
		},
		pending: () => waiting.length,
		busy: () => starting || active(),
		stop() {
			stopListening();
			waiting.length = 0;
		},
	};
}
