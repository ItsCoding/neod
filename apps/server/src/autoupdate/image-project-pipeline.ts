import { isLocalImageRef } from "@neo/shared";
import type { WaitResult } from "../jobs/wait.js";
import type { Pipeline } from "./service.js";

// The run of an image project (spec 3.7): when the base image of its Dockerfile has an update, pull it and build the
// project again. There is no safety copy and no rollback: the new build is only a new `:latest`, and the stacks that run
// the project pick it up in their own scheduled run (a newer local build is an update of the stack, with its backup).

const PULL_MS = 30 * 60_000;
const BUILD_MS = 2 * 3_600_000;
const POLL_MS = 2_000;

export interface ImageProjectPipelineDeps {
	find(id: string): Promise<{ name: string; baseRef: string | null } | null>;
	images: {
		check(ref: string): Promise<{
			available: boolean;
			remoteDigest: string | null;
			error: string | null;
		}>;
		pull(ref: string): Promise<{ jobId: string }>;
	};
	wait(
		jobId: string,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<WaitResult>;
	/** Queues a build; throws when the project cannot be built (no Dockerfile). */
	build(name: string): Promise<{ id: string; number: number }>;
	buildState(
		name: string,
		buildId: string,
	): Promise<{
		state:
			| "queued"
			| "running"
			| "succeeded"
			| "failed"
			| "cancelled"
			| "removed";
		error: string | null;
		number: number;
	} | null>;
	sleep(ms: number, signal: AbortSignal): Promise<void>;
	now?: () => number;
}

class Cancelled extends Error {
	constructor() {
		super("Cancelled");
	}
}

const messageOf = (e: unknown): string =>
	e instanceof Error ? e.message : String(e);

export function createImageProjectPipeline(
	d: ImageProjectPipelineDeps,
): Pipeline {
	const now = d.now ?? Date.now;
	return async ({ item, rec, signal }) => {
		const project = await d.find(item.ref);
		if (!project)
			return {
				outcome: "failed",
				summary: "The image project does not exist any more",
				level: "warn",
			};
		const base = project.baseRef;
		if (!base)
			return {
				outcome: "nothing",
				summary: "The Dockerfile has no base image",
			};

		const stop = (): void => {
			if (signal.aborted) throw new Cancelled();
		};
		try {
			const available = await rec.step("Check", async (s) => {
				const c = await d.images.check(base);
				s.detail(
					c.available
						? `${base} has an update`
						: c.error
							? `Could not check ${base}: ${c.error}`
							: `${base} has no update`,
				);
				return c.available;
			});
			if (!available) return { outcome: "nothing", summary: "No update" };

			// `docker build` does not pull by itself: the new base is pulled first, or the build would use the old one
			stop();
			if (isLocalImageRef(base))
				rec.skip("Pull the base image", "Built by neod");
			else
				await rec.step("Pull the base image", async (s) => {
					const { jobId } = await d.images.pull(base);
					s.job(jobId);
					const state = await d.wait(jobId, PULL_MS, signal);
					if (state === "cancelled" || signal.aborted) throw new Cancelled();
					if (state === "timeout")
						throw new Error(`The pull of ${base} did not finish in time`);
					if (state !== "succeeded")
						throw new Error(`The pull of ${base} failed`);
				});

			stop();
			const number = await rec.step("Rebuild", async (s) => {
				const queued = await d.build(project.name);
				s.detail(`Build #${queued.number}`);
				const deadline = now() + BUILD_MS;
				for (;;) {
					stop();
					const b = await d.buildState(project.name, queued.id);
					if (!b || b.state === "removed")
						throw new Error(`Build #${queued.number} was removed`);
					if (b.state === "succeeded") return b.number;
					if (b.state === "cancelled") throw new Cancelled();
					if (b.state === "failed")
						throw new Error(
							`Build #${queued.number} failed${b.error ? `: ${b.error}` : ""}`,
						);
					if (now() > deadline)
						throw new Error(`Build #${queued.number} did not finish in time`);
					await d.sleep(POLL_MS, signal);
				}
			});
			return {
				outcome: "updated",
				summary: `Rebuilt ${project.name} as build #${number} on the new ${base}`,
			};
		} catch (error) {
			return {
				outcome: "failed",
				summary: error instanceof Cancelled ? "Cancelled" : messageOf(error),
				level: "warn",
			};
		}
	};
}
