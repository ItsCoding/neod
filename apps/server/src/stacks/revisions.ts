import type { DeployResult, JobView, RiskCode } from "@neo/shared";
import type { RevisionRow, StackRow, StackStore } from "./store.js";

/** What a deploy leaves in its revision when it ends. Nothing here is a secret: names, digests, flags and a short note. */
export interface RevisionOutcome {
	result: Exclude<DeployResult, "running">;
	note?: string | null;
	durationMs?: number | null;
	images?: RevisionRow["images"];
	risks?: RiskCode[];
	/** `code|service|detail` of the flags (see `riskKey`). */
	riskKeys?: string[];
	overrideText?: string | null;
	commit?: string | null;
	/** The files the deploy saved (an inline stack's snapshot): written with the result, as they were when the snapshot ended. */
	filesCommit?: string | null;
	filesChanged?: RevisionRow["filesChanged"];
	filesNote?: string | null;
}

/**
 * Ends a revision once. A revision that is not `running` any more keeps its result (the deploy job and the server both
 * try to settle it; the one that comes second changes nothing). A succeeded deploy becomes the deployed revision, ends
 * any waiting approval, and the older revisions are pruned.
 */
export function finishRevision(
	store: StackStore,
	stack: StackRow,
	rev: number,
	outcome: RevisionOutcome,
	now: number,
): boolean {
	const current = store.revision(stack.id, rev);
	if (current?.result !== "running") return false;
	store.updateRevision(stack.id, rev, {
		result: outcome.result,
		note: outcome.note ?? null,
		...(outcome.durationMs !== undefined
			? { durationMs: outcome.durationMs }
			: { durationMs: Math.max(0, now - current.at) }),
		...(outcome.images ? { images: outcome.images } : {}),
		...(outcome.riskKeys
			? { riskKeys: outcome.riskKeys }
			: outcome.risks
				? { risks: outcome.risks }
				: {}),
		...(outcome.overrideText !== undefined
			? { overrideText: outcome.overrideText }
			: {}),
		...(outcome.commit !== undefined ? { commit: outcome.commit } : {}),
		...(outcome.filesCommit !== undefined
			? { filesCommit: outcome.filesCommit }
			: {}),
		...(outcome.filesChanged !== undefined
			? { filesChanged: outcome.filesChanged }
			: {}),
		...(outcome.filesNote !== undefined
			? { filesNote: outcome.filesNote }
			: {}),
	});
	if (outcome.result === "succeeded")
		store.update(stack.id, { deployedRev: rev, approval: null }, now);
	// The newest 20 stay, and the deployed one whatever its age.
	store.pruneRevisions(stack.id, store.byId(stack.id)?.deployedRev ?? null);
	return true;
}

const RESULT_OF_JOB = {
	failed: "failed",
	cancelled: "cancelled",
	interrupted: "interrupted",
} as const;

/** The outcome the job's result carries (a job writes it into its status file when it ends well). */
function outcomeOfResult(result: JobView["result"]): RevisionOutcome | null {
	if (!result) return null;
	const kind = result.result;
	if (kind !== "succeeded" && kind !== "needs-approval") return null;
	return {
		result: kind,
		...(Array.isArray(result.images)
			? { images: result.images as RevisionRow["images"] }
			: {}),
		...(Array.isArray(result.risks)
			? { risks: result.risks as RiskCode[] }
			: {}),
		...(Array.isArray(result.riskKeys)
			? { riskKeys: result.riskKeys as string[] }
			: {}),
		...(typeof result.overrideText === "string"
			? { overrideText: result.overrideText }
			: {}),
		...(typeof result.note === "string" ? { note: result.note } : {}),
		...(typeof result.durationMs === "number"
			? { durationMs: result.durationMs }
			: {}),
		// what a job that ran apart has to say beyond the digests: the commit a git stack deployed and the saved files
		...(typeof result.commit === "string" ? { commit: result.commit } : {}),
		...(typeof result.filesCommit === "string"
			? {
					filesCommit: result.filesCommit,
					filesChanged: (result.filesChanged ??
						null) as RevisionRow["filesChanged"],
					filesNote: null,
				}
			: typeof result.filesNote === "string"
				? { filesNote: result.filesNote }
				: {}),
	};
}

/**
 * Settles the revisions that are still `running` although their job is over (the job process died before it wrote them,
 * or neo restarted and only now looks). A job that finished well is taken at its word, whatever neo was doing at the
 * time; a failed, cancelled or vanished job ends the revision accordingly. A job that is still going is left alone.
 * Returns the revisions it changed.
 */
export function settleRunningRevisions(
	store: StackStore,
	jobs: { get(id: string): JobView | null },
	now: number,
	only?: { stackId: string },
): { stack: StackRow; rev: number; result: DeployResult }[] {
	const changed: { stack: StackRow; rev: number; result: DeployResult }[] = [];
	for (const revision of store.running()) {
		if (only && revision.stackId !== only.stackId) continue;
		const stack = store.byId(revision.stackId);
		if (!stack) continue;
		const job = revision.jobId ? jobs.get(revision.jobId) : null;
		if (job && (job.state === "queued" || job.state === "running")) continue;
		let outcome: RevisionOutcome;
		if (job?.state === "succeeded") {
			outcome = outcomeOfResult(job.result) ?? { result: "succeeded" };
		} else if (job && job.state in RESULT_OF_JOB) {
			outcome = {
				result: RESULT_OF_JOB[job.state as keyof typeof RESULT_OF_JOB],
				note: job.message.slice(0, 500),
			};
		} else {
			// A revision whose job was never started or is gone.
			outcome = {
				result: "interrupted",
				note: "the deploy did not finish",
			};
		}
		if (finishRevision(store, stack, revision.rev, outcome, now))
			changed.push({ stack, rev: revision.rev, result: outcome.result });
	}
	return changed;
}

/** `repo:tag` or `repo@sha256:...` as `repo`, for the pin `repo@digest` (a registry port is not a tag). */
export function imageRepo(image: string): string {
	const withoutDigest = image.split("@")[0] ?? image;
	const slash = withoutDigest.lastIndexOf("/");
	const colon = withoutDigest.indexOf(":", slash + 1);
	return colon === -1 ? withoutDigest : withoutDigest.slice(0, colon);
}

/** The pins of a revision: every service whose image has a digest (a locally built image has none). */
export function pinsOf(images: RevisionRow["images"]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const image of images)
		if (image.digest && /^sha256:[a-f0-9]{64}$/.test(image.digest))
			out[image.service] = `${imageRepo(image.image)}@${image.digest}`;
	return out;
}

/** A Docker Hub repository without the parts Compose leaves out when it prints it. */
const hubName = (repo: string): string =>
	repo.replace(/^(?:(?:index\.)?docker\.io\/)?(?:library\/)?/, "");

/**
 * The pins that name the image the compose file names for that service. What another box said it ran goes back to it as the
 * image to run, so a name it made up, or one a redaction took a part of, pins nothing.
 */
export function pinsNamedBy(
	pins: Record<string, string>,
	services: Record<string, unknown>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(pins).filter(([service, pin]) => {
			const image = (services[service] as { image?: unknown } | undefined)
				?.image;
			return (
				typeof image === "string" &&
				hubName(imageRepo(pin)) === hubName(imageRepo(image))
			);
		}),
	);
}
