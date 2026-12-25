import { stat } from "node:fs/promises";
import {
	type ComposeProject,
	type HostDrivers,
	MEDIA_LABEL_FILTER,
} from "@neo/host";
import type { Db } from "../db/open.js";
import { createMediaScanJob } from "../jobs/kinds/media-scan.js";
import { createMediaTidyJob } from "../jobs/kinds/media-tidy.js";
import {
	createMediaTvVersionJob,
	sweepMedia,
	sweepParts,
} from "../jobs/kinds/media-tv-version.js";
import type { JobImpl, JobService } from "../jobs/service.js";
import { retrying } from "../retrying.js";
import { isOnNas, type NasStorage } from "../stacks/nas.js";
import { type JellyfinService, jellyfinService } from "./binds.js";
import type { MediaDeps } from "./context.js";
import { MediaService } from "./service.js";
import { MediaStore } from "./store.js";

// The TV-versions parts put together in one place: the stored scan, the three jobs (registered with their dependencies, replacing
// the placeholders of `JOB_KINDS`) and the service the `media.*` router uses. `app.ts` calls this once.

export interface MediaWiringDeps {
	db: Db;
	host: Pick<HostDrivers, "docker">;
	jobs: Pick<
		JobService,
		"register" | "start" | "list" | "cancel" | "get" | "onSettled"
	>;
	/** The compose project of a stack; throws when there is no such stack. */
	stacks: { project(name: string): Promise<ComposeProject> };
	/** The NAS shares and their state (from the root helper): the start-up `.part` sweep touches only shares that are mounted. */
	nas?: Pick<NasStorage, "list">;
	clock: () => number;
	onError: (what: string, error: unknown) => void;
}

export interface MediaWiring {
	service: MediaService;
	store: MediaStore;
	/**
	 * Rows left queued or converting by a stopped neo are reset, containers left over are removed. The `.part` sweep of the NAS
	 * starts in the background and is not awaited, so a share that does not answer cannot delay neo's start.
	 */
	start(): Promise<void>;
	stop(): void;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MEDIA_JOBS = ["media.scan", "media.tv-version", "media.tidy"];
/** How long a stack's compose model is reused: the tab asks for it on every page view. */
const MODEL_TTL_MS = 10_000;

/** `repo@sha256:...` for an image reference: the repository as the compose file names it, pinned. */
export function pinned(image: string, digest: string): string {
	const at = image.indexOf("@");
	const noDigest = at >= 0 ? image.slice(0, at) : image;
	const slash = noDigest.lastIndexOf("/");
	const colon = noDigest.lastIndexOf(":");
	const repo = colon > slash ? noDigest.slice(0, colon) : noDigest;
	return `${repo}@${digest}`;
}

export function createMedia(deps: MediaWiringDeps): MediaWiring {
	const store = new MediaStore(deps.db, deps.clock);
	const docker = deps.host.docker;
	const cache = new Map<string, { at: number; svc: JellyfinService | null }>();

	const serviceOf = async (stack: string): Promise<JellyfinService | null> => {
		const hit = cache.get(stack);
		if (hit && deps.clock() - hit.at < MODEL_TTL_MS) return hit.svc;
		let svc: JellyfinService | null = null;
		try {
			const project = await deps.stacks.project(stack);
			const { model } = await docker.compose.config(project, {
				interpolate: true,
			});
			svc = jellyfinService(model);
			if (svc) {
				// the exact image the service runs (repo, tag and digest): a moved tag does not change what the jobs run
				const digest = (
					await docker.compose.images(project).catch(() => [])
				).find((i) => i.service === svc?.service)?.digest;
				if (digest && DIGEST.test(digest))
					svc = { ...svc, image: pinned(svc.image, digest) };
			}
		} catch {
			svc = null;
		}
		cache.set(stack, { at: deps.clock(), svc });
		return svc;
	};

	/** The start-up removal of leftover containers: neod's start may stop waiting for it, a conversion does not. */
	let leftovers: Promise<void> = Promise.resolve();
	const mediaDeps: MediaDeps = {
		leftoversGone: () => leftovers,
		store,
		docker,
		serviceOf,
		clock: deps.clock,
		isOwnConversionJob: (id) => deps.jobs.get(id)?.kind === "media.tv-version",
		winding: new Set<string>(),
		// the NAS state comes from the root helper (it never touches the share); then one stat tells a share that answers from a hung one
		shareReady: async (bindHost) => {
			if (deps.nas) {
				const share = isOnNas(bindHost, await deps.nas.list());
				if (share && share.status.state !== "mounted") return false;
			}
			await stat(bindHost);
			return true;
		},
	};

	/** One background `.part` sweep at a time; a share that was down is tried again at the next start or scan. */
	let sweeping: Promise<void> | null = null;
	const sweepInBackground = () => {
		if (sweeping) return;
		sweeping = sweepParts(mediaDeps)
			.catch((e) => deps.onError("the TV-version .part sweep failed", e))
			.finally(() => {
				sweeping = null;
			});
	};
	for (const make of [
		createMediaScanJob,
		createMediaTvVersionJob,
		createMediaTidyJob,
	])
		deps.jobs.register(make(() => mediaDeps) as JobImpl<unknown>);

	const service = new MediaService({ ...mediaDeps, jobs: deps.jobs });

	// The removal at the start, made again when it failed. Jobs may run by then: only the containers of the jobs a restart
	// interrupted are removed, never those of a job of now.
	const removeAgain = retrying(
		async () => {
			for (const job of deps.jobs.list())
				if (job.state === "interrupted" && MEDIA_JOBS.includes(job.kind))
					await docker.removeLabelled(MEDIA_LABEL_FILTER, job.id);
		},
		undefined,
		undefined,
		(e) =>
			deps.onError("the leftover TV-version containers were not removed", e),
	);

	// Rows queued or converting must not outlive the job that works on them:
	// - a job that failed or was cancelled leaves nothing queued (the job resets its own rows; this covers one that died before
	//   its cleanup ran), and the queue is not restarted, so a failure at start cannot loop: the rows wait at "needs" with the
	//   reason, for the owner to queue again;
	// - a movie queued just as the job ended would wait for nobody: a job that succeeded starts the next one when rows are left,
	//   unless it did nothing (that would only repeat).
	const unsubscribe = deps.jobs.onSettled((view, params) => {
		// a scan is the next chance for a share that was down at start-up
		if (view.kind === "media.scan") sweepInBackground();
		if (view.kind !== "media.tv-version") return;
		const stack = (params as { stack?: string } | null)?.stack;
		if (!stack) return;
		if (view.state !== "succeeded") {
			store.resetActive(
				stack,
				view.state === "failed"
					? `The conversion could not run: ${view.message}`
					: undefined,
			);
			return;
		}
		if (!store.nextQueued(stack)) return;
		const handled = Object.values(view.result ?? {}).reduce<number>(
			(sum, n) => sum + (typeof n === "number" ? n : 0),
			0,
		);
		if (view.result && handled === 0) {
			store.resetActive(stack, "The conversion ended without taking the row.");
			return;
		}
		deps.jobs.start("media.tv-version", { stack }).catch((e) => {
			store.resetActive(
				stack,
				`The conversion could not start: ${e instanceof Error ? e.message : String(e)}`,
			);
			deps.onError("the TV-version queue could not go on", e);
		});
	});

	return {
		service,
		store,
		start: async () => {
			leftovers = sweepMedia(mediaDeps, (e) => {
				deps.onError("the leftover TV-version containers were not removed", e);
				removeAgain.schedule(e);
			});
			await leftovers;
			sweepInBackground();
		},
		stop: () => {
			removeAgain.stop();
			unsubscribe();
		},
	};
}
