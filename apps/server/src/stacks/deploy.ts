import {
	type DeployTrigger,
	NeoError,
	type RiskCode,
	type ServiceName,
	type StackOp,
} from "@neo/shared";
import type { StackDeployParams } from "../jobs/kinds/stack-deploy.js";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import { sha256Hex } from "./compose-file.js";
import type { StackEnv } from "./env.js";
import { pruneDeployments } from "./history.js";
import type { HomeReport } from "./home-binds.js";
import type { StackLayout } from "./layout.js";
import { finishRevision, settleRunningRevisions } from "./revisions.js";
import type { RevisionRow, StackRow, StackStore } from "./store.js";

/** What a running job says about a stack (see `StackService.busyByName`). */
interface Busy {
	op: StackOp;
	jobId: string | null;
}

export interface DeployHost {
	store: StackStore;
	env: StackEnv;
	jobs: JobService;
	clock(): number;
	layoutOf(row: StackRow): StackLayout;
	/** Takes back the files of a rollback whose job ended without making its containers. */
	putBackRollback(row: StackRow): Promise<void>;
	/** The put-back of a stack that runs now: two must not write its folder at once. */
	putBackDone(name: string): Promise<void> | undefined;
	composeText(row: StackRow): Promise<string | null>;
	busy(name: string): Busy | undefined;
	nasMounts(): Promise<
		{ name: string; path: string; mounted: boolean; readOnly?: boolean }[]
	>;
	/** The box of a stack that is not on this server, as the job is told; throws while it takes no work. */
	box?(row: StackRow): StackDeployParams["box"];
	/** Throws when storage the stack needs is not there (3.18): nothing is created and no job starts. */
	gate?(row: StackRow, next?: { fromRev?: number }): Promise<void>;
	/**
	 * The look at every path of the stack in the login user's home folder (the job cannot see /home): null without a home
	 * folder; "down": the file helper does not answer (the job refuses every home path). The job refuses a home path that is
	 * not in the report.
	 */
	home?(row: StackRow): Promise<HomeReport | "down" | null>;
	/** The owner stopped or downed the stack (3.18 forgets that it wants it running). */
	stopped?(row: StackRow): void;
	touch(name: string): void;
	onError(error: unknown): void;
}

export interface StartDeployInput {
	trigger: DeployTrigger;
	acknowledge: RiskCode[];
	message?: string;
	/** Rollback: deploy this revision's files and images again. */
	fromRev?: number;
	/** Approval: the commit that was waiting. */
	commit?: string | null;
	/** Approval: the token of the waiting approval (what the owner looked at). */
	approvalToken?: string;
	/** Create with the wizard's ticks: the flags shown with them; a tick counts for those only. */
	reviewed?: string[];
	/** A deploy by hand: the flags its dialog showed as new; anything else that is new waits for the owner. */
	shown?: string[];
	/** Judge the flags like an automatic deploy: anything new waits for the owner ("Pull now" deploys a head nobody has seen). */
	gateDetails?: boolean;
}

export type DeployedHook = (
	stack: StackRow,
	revision: RevisionRow,
) => void | Promise<void>;

/** The automatic triggers: they never wait for the owner, so a busy stack remembers one more deploy instead. */
export type AutoTrigger = "webhook" | "poll" | "image-update";

/**
 * The server's side of a deploy: it writes the revision first (`running`), starts the `stack.deploy` job, and when the
 * job is over settles whatever the job could not (a process that died), tells the `onDeployed` hooks and starts the
 * deploy that was asked for meanwhile. The job itself settles its revision, so a neo that restarts during the unit's
 * run loses nothing: on startup `settle` reads the rows again and picks the unit's jobs up.
 */
export class Deployer {
	private readonly hooks: DeployedHook[] = [];
	private readonly again = new Map<string, AutoTrigger>();

	constructor(private readonly host: DeployHost) {}

	onDeployed(hook: DeployedHook): void {
		this.hooks.push(hook);
	}

	private ensureIdle(name: string): void {
		const busy = this.host.busy(name);
		if (busy)
			throw new NeoError(
				"CONFLICT",
				`The stack is busy (${busy.op}); wait for it to finish`,
			);
	}

	/**
	 * The stacks whose deploy is on its way to a job, and how many calls are: nothing else may begin on their folders
	 * before the last of them is through.
	 */
	private readonly starting = new Map<string, number>();

	isStarting(name: string): boolean {
		return this.starting.has(name);
	}

	/** Creates the revision and starts the job. A stack deploys one revision at a time. */
	async start(
		row: StackRow,
		input: StartDeployInput,
	): Promise<{ jobId: string; rev: number }> {
		this.starting.set(row.name, (this.starting.get(row.name) ?? 0) + 1);
		try {
			return await this.startJob(row, input);
		} finally {
			const left = (this.starting.get(row.name) ?? 1) - 1;
			if (left > 0) this.starting.set(row.name, left);
			else this.starting.delete(row.name);
		}
	}

	private async startJob(
		row: StackRow,
		input: StartDeployInput,
	): Promise<{ jobId: string; rev: number }> {
		// first: while a stack's box is away, that is why nothing starts (not the deploy that waits for it)
		const box = this.host.box?.(row);
		await this.host.putBackDone(row.name);
		this.ensureIdle(row.name);
		await this.host.gate?.(row, { fromRev: input.fromRev });
		const { store } = this.host;
		const snapshot = this.host.env.snapshotOf(row);
		let composeText: string;
		let envPlain = snapshot.plain;
		let commit: string | null = input.commit ?? null;
		let images: RevisionRow["images"] = [];
		if (input.fromRev !== undefined) {
			const old = store.revision(row.id, input.fromRev);
			if (!old)
				throw new NeoError(
					"NOT_FOUND",
					`The stack ${row.name} has no revision ${input.fromRev}`,
				);
			if (old.result !== "succeeded")
				throw new NeoError(
					"INVALID",
					"Only a revision that was deployed can be restored",
				);
			composeText = old.composeText;
			envPlain = old.envPlain;
			commit = old.commit;
			images = old.images;
		} else {
			const text = await this.host.composeText(row);
			if (row.source.kind === "git") {
				// The file comes with the checkout, in the job; the revision gets its text there.
				composeText = text ?? "";
			} else {
				if (text === null || text.trim() === "")
					throw new NeoError("INVALID", "The compose file is empty or missing");
				composeText = text;
			}
		}
		// before the revision exists: the look takes a while (the file helper, a compose check), and a stack with a revision
		// and no job yet would look idle
		const home = this.host.home ? await this.host.home(row) : null;
		const now = this.host.clock();
		const rev = store.maxRev(row.id) + 1;
		const deployed =
			row.deployedRev === null ? null : store.revision(row.id, row.deployedRev);
		store.insertRevision({
			stackId: row.id,
			rev,
			at: now,
			trigger: input.trigger,
			message: input.message ?? "",
			commit,
			composeText,
			composeSha256: sha256Hex(composeText),
			envPlain,
			secretKeys: snapshot.secretKeys,
			overrideText: null,
			images,
			risks: [],
			riskKeys: [],
			lanAccess: row.lanAccess,
			result: "running",
			durationMs: null,
			note: null,
			jobId: null,
			// the new revision gets its own snapshot in its own job
			filesCommit: null,
			filesChanged: null,
			filesNote: null,
		});
		const layout = this.host.layoutOf(row);
		const params: StackDeployParams = {
			stack: row.name as StackDeployParams["stack"],
			stackId: row.id as StackDeployParams["stackId"],
			rev,
			trigger: input.trigger,
			...(input.fromRev !== undefined ? { fromRev: input.fromRev } : {}),
			acknowledge: input.acknowledge,
			...(input.approvalToken ? { approvalToken: input.approvalToken } : {}),
			...(input.reviewed ? { reviewed: input.reviewed } : {}),
			...(input.shown ? { shown: input.shown } : {}),
			...(input.gateDetails ? { gateDetails: true } : {}),
			// Compose does not change a network in place: a change of LAN access means down, then up.
			recreateNetworks:
				deployed !== null && deployed.lanAccess !== row.lanAccess,
			sourceKind: row.source.kind,
			projectDir: layout.projectDir as StackDeployParams["projectDir"],
			writeProject:
				!box &&
				(row.source.kind !== "directory" ||
					row.hooks.pre.trim() !== "" ||
					row.hooks.post.trim() !== ""),
			nasMounts:
				(await this.host.nasMounts()) as StackDeployParams["nasMounts"],
			...(home === "down" ? { homeDown: true } : home ? { home } : {}),
			...(box ? { box } : {}),
		};
		let job: { id: string };
		try {
			job = await this.host.jobs.start("stack.deploy", params);
		} catch (error) {
			finishRevision(
				store,
				row,
				rev,
				{
					result: "failed",
					note: error instanceof Error ? error.message.slice(0, 500) : "failed",
				},
				this.host.clock(),
			);
			throw error;
		}
		store.updateRevision(row.id, rev, { jobId: job.id });
		this.watch(row.name, job.id, rev);
		this.host.touch(row.name);
		return { jobId: job.id, rev };
	}

	/** A webhook, a poll or an image update asks for a deploy; a busy stack deploys once more when it is free. */
	async requestAuto(
		name: string,
		trigger: AutoTrigger,
	): Promise<"started" | "queued"> {
		const row = this.host.store.byName(name);
		if (!row)
			throw new NeoError("NOT_FOUND", `The stack ${name} does not exist`);
		if (this.host.busy(name)) {
			this.again.set(name, trigger);
			return "queued";
		}
		// A background deploy never runs an unreviewed draft. A webhook or a poll belongs to a git stack, whose head is
		// fetched in the job and judged by the gate. An image update can hit any stack: a git stack is judged the same
		// way, any other stack redeploys the revision that is deployed (as a rollback does), so an edit of the draft that
		// kept the risk keys (a changed image or command) waits for a deploy the owner acknowledges.
		if (row.source.kind === "git" || trigger !== "image-update") {
			await this.start(row, { trigger, acknowledge: [] });
			return "started";
		}
		if (row.deployedRev === null)
			throw new NeoError(
				"INVALID",
				`The stack ${name} has not been deployed yet; deploy it first`,
			);
		await this.start(row, {
			trigger,
			acknowledge: [],
			fromRev: row.deployedRev,
		});
		return "started";
	}

	/** The stop jobs neod itself asked for, by stack: the owner's stop goes with one that still runs. */
	private readonly ownStops = new Map<string, string>();

	/** `stack.action`: the job is watched only to tell the views when it is over. */
	async action(
		row: StackRow,
		input: { action: StackOp; service?: ServiceName },
		/** neod's own stop: the owner's wish to have the stack running is left as it is. */
		opts: { keepWish?: boolean; recreate?: "started" | "stopped" } = {},
	): Promise<{ jobId: string }> {
		// first: while a stack's box is away, that is why nothing starts (not what waits for it)
		const box = this.host.box?.(row);
		await this.host.putBackDone(row.name);
		const own = this.ownStops.get(row.name);
		if (own && !opts.keepWish && this.host.busy(row.name)) {
			// the owner's stop always counts, also while neod's runs
			if (input.action === "stop" || input.action === "down")
				this.host.stopped?.(row);
			if (input.action === "stop") return { jobId: own };
		}
		this.ensureIdle(row.name);
		if (
			input.action === "up" ||
			input.action === "start" ||
			input.action === "restart"
		)
			await this.host.gate?.(row);
		else if (
			!opts.keepWish &&
			(input.action === "stop" || input.action === "down")
		)
			this.host.stopped?.(row);
		const job = await this.host.jobs.start("stack.action", {
			stack: row.name,
			stackId: row.id,
			action: input.action,
			...(input.service ? { service: input.service } : {}),
			...(opts.recreate ? { recreate: opts.recreate } : {}),
			...(box ? { box: { id: box.id, name: box.name } } : {}),
		});
		if (opts.keepWish) this.ownStops.set(row.name, job.id);
		const unwatch = this.host.jobs.watch(job.id, (view) => {
			if (!isFinal(view.state)) return;
			queueMicrotask(() => unwatch());
			if (this.ownStops.get(row.name) === job.id)
				this.ownStops.delete(row.name);
			this.prune(row.name);
			this.host.touch(row.name);
			void this.next(row.name);
		});
		this.host.touch(row.name);
		return { jobId: job.id };
	}

	private watch(name: string, jobId: string, rev: number): void {
		const unwatch = this.host.jobs.watch(jobId, (view) => {
			if (!isFinal(view.state)) return;
			queueMicrotask(() => unwatch());
			void this.ended(name, rev).catch((error) => this.host.onError(error));
		});
	}

	private async ended(name: string, rev: number): Promise<void> {
		const { store } = this.host;
		const row = store.byName(name);
		if (!row) return;
		settleRunningRevisions(store, this.host.jobs, this.host.clock(), {
			stackId: row.id,
		});
		// a job that was killed could not do it itself
		await this.host.putBackRollback(row);
		this.prune(name);
		this.host.touch(name);
		await this.announce(name, rev);
		await this.next(name);
	}

	/** Forgets the logs of the stack's oldest deploys and actions (see `pruneDeployments`); a failure only gets reported. */
	private prune(name: string): void {
		try {
			const row = this.host.store.byName(name);
			if (row) {
				const { deployCount, deployDays } = this.host.store.retention();
				pruneDeployments(this.host.jobs, row, this.host.clock(), {
					keep: deployCount,
					days: deployDays,
				});
			}
		} catch (error) {
			this.host.onError(error);
		}
	}

	/** Tells the `onDeployed` hooks about a revision that succeeded. */
	private async announce(name: string, rev: number): Promise<void> {
		const row = this.host.store.byName(name);
		const revision = row ? this.host.store.revision(row.id, rev) : null;
		if (!row || revision?.result !== "succeeded") return;
		for (const hook of this.hooks) {
			try {
				await hook(row, revision);
			} catch (error) {
				this.host.onError(error);
			}
		}
	}

	/** The deploy that was asked for while the stack was busy. */
	private async next(name: string): Promise<void> {
		const trigger = this.again.get(name);
		if (!trigger || this.host.busy(name)) return;
		this.again.delete(name);
		try {
			await this.requestAuto(name, trigger);
		} catch (error) {
			this.host.onError(error);
		}
	}

	/**
	 * Startup, after the jobs were read again: revisions whose job ended while neo was down are settled (a unit that
	 * finished its work is a succeeded revision, never a failed one), and the deploys that still run are watched again.
	 *
	 * All of that happens at the call, before anything is waited for: neod answers while a silent Docker is still being
	 * asked, and a deploy asked for then has its row before its job, which settling would take for a lost one. What is
	 * returned tells the `onDeployed` hooks, which may wait.
	 */
	settle(): () => Promise<void> {
		const { store, jobs } = this.host;
		const ended = settleRunningRevisions(store, jobs, this.host.clock());
		for (const row of store.list()) this.prune(row.name);
		for (const active of jobs.activeParams("stack.deploy")) {
			const p = active.params as { stack?: string; rev?: number };
			if (typeof p.stack === "string" && typeof p.rev === "number")
				this.watch(p.stack, active.id, p.rev);
		}
		return async () => {
			for (const changed of ended) {
				this.host.touch(changed.stack.name);
				await this.announce(changed.stack.name, changed.rev);
			}
		};
	}
}
