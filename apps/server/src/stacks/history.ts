import {
	type Deployment,
	type DeployResult,
	DeployTrigger,
	type JobKind,
	type JobView,
	NeoError,
} from "@neo/shared";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import type { StackRow, StackStore } from "./store.js";

/** The jobs that make up the history of a stack: its deploys and its start, stop, restart and take-down. */
const HISTORY_KINDS: JobKind[] = ["stack.deploy", "stack.action"];

/** A stack keeps the logs of its newest 50 deploys and actions, and of everything from the last 90 days: whichever is more. */
export const KEEP_DEPLOYMENTS = 50;
export const KEEP_DEPLOYMENT_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

const ACTIONS = [
	"up",
	"down",
	"restart",
	"stop",
	"start",
	"pause",
	"unpause",
] as const;

function stateOf(view: JobView, revision: DeployResult | null): DeployResult {
	if (!isFinal(view.state)) return "running";
	// The revision is the more exact word (a deploy that waits for approval is a succeeded job); until the server has
	// settled it, the job's own end counts.
	if (revision && revision !== "running") return revision;
	return view.state === "succeeded" ||
		view.state === "failed" ||
		view.state === "cancelled" ||
		view.state === "interrupted"
		? view.state
		: "running";
}

/**
 * The history of one stack, newest first: one entry per `stack.deploy` and `stack.action` job of the stack, found by the
 * stack's id (a stack made again under an old name starts empty). The revision adds the commit while it is kept.
 */
export function listDeployments(
	jobs: JobService,
	store: StackStore,
	name: string,
	limit: number,
): Deployment[] {
	const row = store.byName(name);
	if (!row) throw new NeoError("NOT_FOUND", `The stack ${name} does not exist`);
	return jobs
		.forStack(row.id, HISTORY_KINDS)
		.slice(0, limit)
		.map(({ view, params }): Deployment => {
			const deploy = view.kind === "stack.deploy";
			const rev =
				deploy && typeof params.rev === "number" && params.rev >= 0
					? params.rev
					: null;
			const revision = rev === null ? null : store.revision(row.id, rev);
			const trigger = deploy ? DeployTrigger.safeParse(params.trigger) : null;
			const action = ACTIONS.find((a) => a === params.action) ?? null;
			const state = stateOf(view, revision?.result ?? null);
			const finished = isFinal(view.state);
			const note = revision?.note?.trim();
			return {
				jobId: view.id,
				kind: deploy ? "deploy" : "action",
				rev,
				trigger: trigger?.success ? trigger.data : null,
				action: deploy ? null : action,
				commit: revision?.commit ?? null,
				state,
				startedAt: view.createdAt,
				finishedAt: finished ? view.updatedAt : null,
				durationMs: finished
					? (revision?.durationMs ??
						Math.max(0, view.updatedAt - view.createdAt))
					: null,
				message: finished && note ? note : view.message,
			};
		});
}

/**
 * Forgets the logs (and job rows) of the stack's deploys and actions beyond `keep` newest and older than `days`. A job
 * that is queued or running is never forgotten. Returns how many were removed.
 */
export function pruneDeployments(
	jobs: JobService,
	row: StackRow,
	now: number,
	opts: { keep?: number; days?: number } = {},
): number {
	const keep = opts.keep ?? KEEP_DEPLOYMENTS;
	const horizon = now - (opts.days ?? KEEP_DEPLOYMENT_DAYS) * DAY_MS;
	const old = jobs
		.forStack(row.id, HISTORY_KINDS)
		.filter(
			({ view }, index) =>
				index >= keep && view.createdAt <= horizon && isFinal(view.state),
		)
		.map(({ view }) => view.id);
	return jobs.forget(old);
}
