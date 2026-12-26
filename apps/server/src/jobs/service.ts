import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HostDrivers, JobRunner } from "@neo/host";
import {
	type BoxCredentials,
	type BoxId,
	JobId,
	type JobKind,
	type JobStep,
	type JobView,
	NeoError,
} from "@neo/shared";
import type { z } from "zod";
import type { Db } from "../db/open.js";
import {
	appendLog,
	dropBoxCredentials,
	type JobStatus,
	jobDir,
	readLogLines,
	readProgress,
	readStatus,
	removeJobDir,
	sweepJobSecrets,
	touchedRecently,
	writeBoxCredentials,
	writeParams,
	writeProgress,
	writeStatus,
} from "./files.js";
import { redact } from "./redact.js";
import { isFinal, JobStore, toView } from "./store.js";
import { LIBVIRT_STOP_ORDER } from "./systemd-runner.js";

export type JobContext<P> = {
	id: string;
	params: P;
	host: HostDrivers;
	signal: AbortSignal;
	/** `null` when the job cannot tell how far it is. */
	progress(percent: number | null, message: string): void;
	step(index: number, state: JobStep["state"]): void;
	log(line: string): void;
	/**
	 * From now on the job cannot be cancelled: a cancel is refused with `reason` and the job goes on (it is past a point of no return, and a
	 * state "cancelled" would say something untrue about what it does). A stop of the whole server still aborts it. In-process jobs only.
	 */
	uncancellable?(reason: string): void;
	/**
	 * The job's own directory (`<jobs root>/<id>`). A secret for the job (a key derived for one backup) is handed over as a
	 * file in it, never in the parameters, which are kept in the database.
	 */
	dir?: string;
};

export interface JobImpl<P> {
	kind: JobKind;
	params: z.ZodType<P>;
	steps(params: P): string[];
	/** What the job works on, shown in the list: a machine or image name. */
	target(params: P): string | null;
	/**
	 * The job reads untrusted files (images) and needs no network: a runner that can, starts it without one. Kinds that
	 * fetch from the network (a download) leave it off.
	 */
	offline?: boolean;
	/**
	 * The job runs inside the server process even when the service hands jobs to a runner: it needs what only the server has (its
	 * memory, the terminal driver with its keys, the secrets, the Maintenance services). Such a job does not outlive the server: a
	 * restart marks it interrupted. The kind brings its dependencies itself (a `getDeps()` closure given when it is registered).
	 */
	inProcess?: boolean;
	/**
	 * Directories outside `/var/lib/neo` the job writes to (a NAS folder). The unit's sandbox is read-only outside its
	 * state directory, so a runner makes exactly these writable.
	 */
	readWritePaths?(params: P): string[];
	/**
	 * The boxes the job works on (not "local"): the runner process gets what it takes to reach them, in a 0600 file it reads and deletes
	 * before it does anything else, and opens its own connections. A job that has some is not started without a network.
	 */
	boxes?(params: P): BoxId[];
	/** How long a cancel lets the job undo what it did before the runner kills it (seconds). */
	stopTimeoutSec?: number;
	/** A cancel signals the job itself only: it has children that change something and must end on their own. */
	signalMainOnly?(params: P): boolean;
	/** Services a stop of this job still needs for what it undoes: at a shutdown its unit is stopped before them. */
	stopAfter?(params: P): readonly string[];
	// biome-ignore lint/suspicious/noConfusingVoidType: a job that has no result simply returns nothing
	run(ctx: JobContext<P>): Promise<Record<string, unknown> | void>;
}

export function defineJob<P>(impl: JobImpl<P>): JobImpl<P> {
	return impl;
}

export const RESTART_MESSAGE =
	"neod restarted while this job ran; it did not finish";
const CANCELLED = "cancelled";
const MAX_MESSAGE = 500;

/** A reason not to start a job of `kind` that works on this server and on `boxes` (the other boxes, often none), or null. */
export type StartGuard = (
	kind: JobKind,
	boxes: readonly BoxId[],
) => string | null;

/**
 * Follows the jobs whose work a unit on another box does (`job.remote` is set: see `jobs/remote-jobs.ts`). Such a row is
 * ended only by it, from the box's word, never by what this server's own unit or process did.
 */
export interface JobFollower {
	follow(jobId: string): void;
}

export interface JobServiceOptions {
	db: Db;
	/** The jobs directory: `<root>/<id>/{params.json,progress,status,log}`. */
	root: string;
	clock: () => number;
	/** `in-process` runs the job in this process (mock host); `runner` hands it to the `JobRunner`. */
	mode: "in-process" | "runner";
	runner?: JobRunner;
	host: HostDrivers;
	/** What a job process needs to reach the boxes it works on (see `JobImpl.boxes`); without it such a job is refused. */
	boxes?: { credentials(ids: BoxId[]): BoxCredentials };
	/** argv prefix of the process a runner starts; `<kind> <id>` follows. Default: this build's `entry.js`. */
	entry?: string[];
	/** How often the progress and status files of running jobs are read. Default 1000. */
	pollMs?: number;
	/** Added to the environment of every job process a runner starts (see `JobsConfig.env`). */
	env?: Record<string, string>;
	onError?: (error: unknown) => void;
}

interface InProcess {
	controller: AbortController;
	steps: JobStep[];
	done: Promise<void>;
	/** Why a cancel is refused now (see `JobContext.uncancellable`). */
	locked?: string;
}

/** 12 characters of `[a-z0-9]`, uniformly (bytes above the largest multiple of 36 are dropped). */
export function newJobId(): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	let id = "";
	while (id.length < 12) {
		for (const byte of randomBytes(24)) {
			if (byte < 252 && id.length < 12) id += alphabet[byte % 36];
		}
	}
	return id;
}

/** The message of a failure and nothing else: no stack, no cause, redacted and capped. */
function failureMessage(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return redact(text).slice(0, MAX_MESSAGE) || "The job failed";
}

function clampPercent(percent: number | null): number | null {
	if (percent === null || Number.isNaN(percent)) return null;
	return Math.min(100, Math.max(0, percent));
}

export class JobService {
	private readonly impls = new Map<string, JobImpl<unknown>>();
	private readonly store: JobStore;
	private readonly watchers = new Map<string, Set<(view: JobView) => void>>();
	private readonly running = new Map<string, InProcess>();
	/** Called once for every job that reaches a final state, with its parameters (Maintenance scans after an update). */
	private readonly settledListeners = new Set<
		(view: JobView, params: unknown) => void
	>();
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private polling = false;
	/** Jobs whose unit is being stopped: the poll leaves them alone until the stop is over (the unit is still undoing). */
	private readonly cancelling = new Set<string>();
	/** Jobs whose unit is being started: until `systemd-run` is through there is no unit, which is not "interrupted". */
	private readonly starting = new Set<string>();
	private readonly startGuards = new Set<StartGuard>();
	private follower: JobFollower | null = null;

	constructor(private readonly opts: JobServiceOptions) {
		if (opts.mode === "runner" && !opts.runner)
			throw new Error("the runner mode needs a JobRunner");
		this.store = new JobStore(opts.db);
	}

	setFollower(follower: JobFollower): void {
		this.follower = follower;
	}

	/** The row of a job as it is stored (the follower reads its box and what was asked of it there). */
	row(id: string) {
		return this.store.row(id);
	}

	/** The jobs that are not over and have their work on another box. */
	remoteRows() {
		return this.store.activeRows().filter((row) => row.remote !== null);
	}

	/** Brings the row of a followed job up to date, or ends it. */
	followed(id: string, patch: Parameters<JobStore["update"]>[1]): void {
		this.apply(id, patch);
	}

	/** Whether this server's own unit or process of the job is still at work (it may still be sending). */
	async working(id: string): Promise<boolean> {
		if (this.running.has(id) || this.starting.has(id)) return true;
		const row = this.store.row(id);
		if (row?.runner !== "runner" || !this.opts.runner) return false;
		if (readStatus(this.opts.root, id)) return false;
		return (await this.opts.runner.attach(id))?.state === "running";
	}

	register(impl: JobImpl<unknown>): void {
		this.impls.set(impl.kind, impl);
	}

	/**
	 * A reason not to start a job of a kind right now, or null. Asked at every start, whoever starts the job (the owner, a schedule,
	 * another service): the job is refused with CONFLICT and the reason, whose "busy:" start is what the backup scheduler takes for
	 * "try again later" (a scheduled job is postponed, not lost). The hardware check uses it to keep heavy work off a box while it
	 * measures the box. Returns the function that takes the guard away again.
	 */
	addStartGuard(guard: StartGuard): () => void {
		this.startGuards.add(guard);
		return () => void this.startGuards.delete(guard);
	}

	/** The boxes other than this server a job works on (`JobImpl.boxes`); none for a job of this box only. */
	private otherBoxes(kind: JobKind, params: unknown): BoxId[] {
		const boxes = this.impls.get(kind)?.boxes?.(params) ?? [];
		return [...new Set(boxes)].filter((box) => box !== "local");
	}

	/** The queued or running jobs that work on `box` (another box than this server). */
	activeOn(box: BoxId): JobView[] {
		return this.store
			.activeRows()
			.filter((row) => {
				try {
					return this.otherBoxes(row.kind as JobKind, row.params).includes(box);
				} catch {
					// a kind that cannot say which boxes it works on may be on this one: fail closed, so a check or heavy work waits
					return true;
				}
			})
			.map(toView);
	}

	async start<P>(
		kind: JobKind,
		params: P,
		/** The id of the job, for a caller that writes something down about it before it starts. */
		id: string = newJobId(),
	): Promise<JobView> {
		const impl = this.impls.get(kind);
		if (!impl) throw new NeoError("INVALID", `unknown job kind: ${kind}`);
		const parsed = impl.params.safeParse(params);
		// the guards see the boxes the job works on, so a check on box 2 keeps heavy work for box 2 back as well
		if (parsed.success) {
			let boxes: BoxId[];
			try {
				boxes = this.otherBoxes(kind, parsed.data);
			} catch {
				throw new NeoError(
					"UNAVAILABLE",
					"Cannot tell which computers this job works on, so it is not started",
				);
			}
			for (const guard of this.startGuards) {
				const reason = guard(kind, boxes);
				if (reason) throw new NeoError("CONFLICT", reason);
			}
		}
		if (!parsed.success) {
			const detail = parsed.error.issues
				.map((issue) => `${issue.path.join(".") || "params"}: ${issue.message}`)
				.join("; ")
				.slice(0, 300);
			throw new NeoError("INVALID", `invalid job parameters (${detail})`);
		}
		const inProcess =
			this.opts.mode === "in-process" || impl.inProcess === true;
		// a job in a process of its own opens its own connections to the boxes its machines live on (a job in this process uses ours)
		const boxIds = inProcess
			? []
			: [...new Set(impl.boxes?.(parsed.data) ?? [])].filter(
					(box) => box !== "local",
				);
		let credentials: BoxCredentials = [];
		if (boxIds.length > 0) {
			if (!this.opts.boxes)
				throw new NeoError("UNAVAILABLE", "Other boxes are not available");
			credentials = this.opts.boxes.credentials(boxIds);
		}
		const box = this.otherBoxes(kind, parsed.data)[0];
		const steps: JobStep[] = impl
			.steps(parsed.data)
			.map((label) => ({ label, state: "pending" }));
		const now = this.opts.clock();
		this.store.insert({
			id,
			kind,
			target: impl.target(parsed.data),
			steps,
			params: parsed.data,
			runner: inProcess ? "in-process" : "runner",
			now,
			...(box ? { box } : {}),
		});
		writeParams(this.opts.root, id, parsed.data);
		if (inProcess) {
			this.apply(id, { state: "running" });
			this.launch(impl, id, parsed.data, steps);
		} else {
			this.starting.add(id);
			try {
				// the job reads and deletes this file before it does anything else; when it never starts, it goes here
				if (credentials.length > 0)
					writeBoxCredentials(this.opts.root, id, credentials);
				await this.startRunner(id, kind, parsed.data, boxIds.length > 0);
			} catch (error) {
				dropBoxCredentials(this.opts.root, id);
				throw error;
			} finally {
				this.starting.delete(id);
			}
		}
		return this.requireView(id);
	}

	/** The jobs that are queued or running (their process may be working on a box now). */
	activeIds(): string[] {
		return this.store.activeRows().map((row) => row.id);
	}

	/**
	 * The active jobs that a restart of neod must not meet: those that run inside this process or are just being started
	 * (the others run in units of their own, or on a box, and go on), and any restore, wherever it runs.
	 */
	cutByRestart(): { kind: string; target: string | null }[] {
		return this.store
			.activeRows()
			.filter(
				(row) =>
					row.kind.endsWith(".restore") ||
					(row.remote === null &&
						(row.runner !== "runner" || this.starting.has(row.id))),
			)
			.map((row) => ({ kind: row.kind, target: row.target }));
	}

	/** The directory of a job (`<root>/<id>`): where the server hands a job a secret as a file. */
	dirOf(id: string): string {
		return jobDir(this.opts.root, id);
	}

	get(id: string): JobView | null {
		return this.store.get(id);
	}

	/** The newest job of `kind` that is over, or null (one row: a poll does not read the whole history of the kind). */
	newestFinal(kind: JobKind): JobView | null {
		return this.store.newestFinal(kind);
	}

	list(filter?: { active?: boolean; kind?: JobKind }): JobView[] {
		return this.store.list(filter);
	}

	/** The jobs of the given kinds that belong to one stack (by id), newest first, with their parameters. */
	forStack(stackId: string, kinds: JobKind[]) {
		return this.store.forStack(stackId, kinds);
	}

	/**
	 * Forgets final jobs: the row and the job's directory (its log) go. A job that is queued or running is never
	 * forgotten, whatever `ids` says. Returns how many were removed.
	 */
	forget(ids: string[]): number {
		// The folder goes first, then its row: a failure part-way leaves rows whose folders still exist (or are gone), which
		// the next pass finds again, never a folder that no row points to.
		let removed = 0;
		let failure: unknown;
		for (const id of this.store.finalAmong(ids)) {
			try {
				removeJobDir(this.opts.root, id);
			} catch (error) {
				failure ??= error;
				continue;
			}
			removed += this.store.deleteFinal([id]).length;
			this.watchers.delete(id);
		}
		if (failure) throw failure;
		return removed;
	}

	/** Appends one line (redacted) to the log of a job that exists, also after it ended (a note the server adds about it). */
	appendLog(id: string, line: string): void {
		if (!this.store.get(id)) return;
		appendLog(this.opts.root, id, line.slice(0, 1000));
	}

	/** A piece of the job's log from line `from` on (see `readLogLines`). */
	logLines(id: string, from: number, max: number, includePartial: boolean) {
		return readLogLines(this.opts.root, id, from, max, includePartial);
	}

	/** The parameters of the active jobs of one kind (a restarted server rebuilds what it holds for them). */
	activeParams(kind: JobKind): { id: string; params: unknown }[] {
		return this.store
			.activeRows()
			.filter((row) => row.kind === kind)
			.map((row) => ({ id: row.id, params: row.params }));
	}

	/**
	 * Resolves when the work of a job is over for good: a job that runs in this process has returned (a cancel flips the
	 * row at once, but the job still undoes what it did); a job of a runner is over when its row is final, as a cancel
	 * waits for the unit to stop.
	 */
	async ended(id: string): Promise<void> {
		const inProcess = this.running.get(id);
		if (inProcess) {
			await inProcess.done;
			return;
		}
		// A job of a runner (or one that is not started yet) is over when its row is final: the poll puts it there.
		const view = this.store.get(id);
		if (!view || isFinal(view.state)) return;
		await new Promise<void>((resolve) => {
			let stop: (() => void) | undefined;
			let over = false;
			const finish = () => {
				over = true;
				stop?.();
				resolve();
			};
			stop = this.watch(id, (now) => {
				if (isFinal(now.state)) finish();
			});
			// `watch` calls the listener before it returns the way to stop
			if (over) stop?.();
		});
	}

	/** Calls `listener` with the current view now and with every change after. */
	watch(id: string, listener: (view: JobView) => void): () => void {
		const view = this.store.get(id);
		if (!view) throw new NeoError("NOT_FOUND", "No such job");
		let set = this.watchers.get(id);
		if (!set) {
			set = new Set();
			this.watchers.set(id, set);
		}
		set.add(listener);
		listener(view);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.watchers.delete(id);
		};
	}

	async cancel(id: string): Promise<void> {
		const row = this.store.row(id);
		if (!row) throw new NeoError("NOT_FOUND", "No such job");
		if (isFinal(row.state as JobView["state"]))
			throw new NeoError("CONFLICT", "The job has already finished");
		if (row.remote) return await this.cancelRemote(id, row.runner);
		const inProcess = this.running.get(id);
		if (inProcess?.locked) throw new NeoError("CONFLICT", inProcess.locked);
		if (inProcess) {
			inProcess.controller.abort();
		} else if (this.opts.runner && row.runner === "runner") {
			this.cancelling.add(id);
			try {
				// Returns when the unit has stopped, that is when the job has undone what it did.
				await this.opts.runner.cancel(id);
			} finally {
				this.cancelling.delete(id);
			}
			// it may have handed over to another box before it stopped: then only that box says how it ends
			if (this.store.row(id)?.remote)
				return await this.cancelRemote(id, "in-process");
		}
		writeStatus(this.opts.root, id, {
			state: "failed",
			message: CANCELLED,
			result: null,
		});
		// A step that was running when the job was stopped did not finish: it is not left showing "running" (a final job is never
		// changed again, so this is the last chance).
		const steps = (
			inProcess?.steps ??
			readProgress(this.opts.root, id)?.steps ??
			row.steps ??
			[]
		).map((s) =>
			s.state === "running" ? { ...s, state: "failed" as const } : s,
		);
		this.apply(id, { state: "cancelled", message: "Cancelled", steps });
	}

	/**
	 * A cancel of a job whose work is on another box is kept in the row and sent there when the box is reachable (I9); the
	 * job stays as it is until the box says that its unit stopped.
	 */
	private async cancelRemote(id: string, runner: string | null): Promise<void> {
		this.apply(id, { remote: "cancel", message: "Cancelling" });
		this.running.get(id)?.controller.abort();
		if (runner === "runner" && this.opts.runner) {
			try {
				await this.opts.runner.cancel(id);
			} catch (error) {
				this.opts.onError?.(error);
			}
		}
		this.follower?.follow(id);
	}

	/** On app ready: settles the jobs that were active when the last process ended, then starts polling. */
	async startup(): Promise<void> {
		for (const row of this.store.activeRows()) {
			// handed over to another box: the follower asks that box, whatever happened to this server meanwhile (I3, I6)
			if (row.remote) continue;
			if (row.runner !== "runner" || !this.opts.runner) {
				// An in-process job cannot outlive its process.
				this.apply(row.id, { state: "interrupted", message: RESTART_MESSAGE });
				continue;
			}
			// One job that cannot be read now (systemctl is slow at boot) must not keep the server from starting:
			// the row stays active and the poll tries again.
			try {
				await this.reconcile(row.id, true);
			} catch (error) {
				this.opts.onError?.(error);
			}
		}
		if (this.opts.mode === "runner" && !this.pollTimer) {
			this.pollTimer = setInterval(
				() => void this.poll(),
				this.opts.pollMs ?? 1000,
			);
			this.pollTimer.unref();
		}
	}

	/**
	 * Removes what a process that was killed left of a box's key, in the folder of every job that is over. Not part of `startup()`:
	 * `startup()` is the rows and the runner; the server's start-up (`startup.ts`) calls this once the rows are settled. A folder whose
	 * row is missing (a restored database) and that was written to a moment ago is a job that may still be working: it is left alone.
	 */
	sweepFinishedJobSecrets(): void {
		try {
			const active = new Set(this.store.activeRows().map((r) => r.id));
			// file times are the host's wall clock, whatever the clock of the service says
			const now = Date.now();
			for (const name of readdirSync(this.opts.root)) {
				if (!JobId.safeParse(name).success || active.has(name)) continue;
				if (!this.store.get(name) && touchedRecently(this.opts.root, name, now))
					continue;
				sweepJobSecrets(this.opts.root, name);
			}
		} catch (error) {
			this.opts.onError?.(error);
		}
	}

	async stop(): Promise<void> {
		if (this.pollTimer) clearInterval(this.pollTimer);
		this.pollTimer = null;
		const pending = [...this.running.entries()];
		for (const [id, entry] of pending) {
			if (!this.store.row(id)?.remote)
				this.apply(id, { state: "interrupted", message: RESTART_MESSAGE });
			entry.controller.abort();
		}
		// A job that ignores its signal must not hold the shutdown.
		await Promise.race([
			Promise.allSettled(pending.map(([, entry]) => entry.done)),
			new Promise((done) => setTimeout(done, 2000).unref()),
		]);
		this.watchers.clear();
	}

	/** One pass over the running jobs of the runner: files and process state into the table. For tests too. */
	async poll(): Promise<void> {
		if (this.polling) return;
		this.polling = true;
		try {
			for (const row of this.store.activeRows()) {
				if (
					row.runner !== "runner" ||
					this.cancelling.has(row.id) ||
					this.starting.has(row.id)
				)
					continue;
				try {
					await this.reconcile(row.id);
				} catch (error) {
					this.opts.onError?.(error);
				}
			}
		} finally {
			this.polling = false;
		}
	}

	private requireView(id: string): JobView {
		const view = this.store.get(id);
		if (!view) throw new NeoError("NOT_FOUND", "No such job");
		return view;
	}

	/** Calls `listener` once for every job that reaches a final state from now on. Returns the way to stop. */
	onSettled(listener: (view: JobView, params: unknown) => void): () => void {
		this.settledListeners.add(listener);
		return () => this.settledListeners.delete(listener);
	}

	private apply(id: string, patch: Parameters<JobStore["update"]>[1]): void {
		if (!this.store.update(id, patch, this.opts.clock())) return;
		this.notify(id);
		// a job that is over leaves no key of a box behind (a killed process cannot remove it itself)
		const now = this.store.get(id);
		if (now && isFinal(now.state)) {
			try {
				sweepJobSecrets(this.opts.root, id);
			} catch (error) {
				this.opts.onError?.(error);
			}
		}
		if (this.settledListeners.size === 0) return;
		const view = this.store.get(id);
		if (!view || !isFinal(view.state)) return;
		const params = this.store.row(id)?.params;
		for (const listener of [...this.settledListeners]) {
			try {
				listener(view, params);
			} catch (error) {
				this.opts.onError?.(error);
			}
		}
	}

	private notify(id: string): void {
		const set = this.watchers.get(id);
		if (!set) return;
		const view = this.store.get(id);
		if (!view) return;
		for (const listener of [...set]) {
			try {
				listener(view);
			} catch (error) {
				this.opts.onError?.(error);
			}
		}
	}

	private async startRunner(
		id: string,
		kind: string,
		params: unknown,
		/** The job reaches other boxes: it needs the network even when its kind works offline. */
		needsBoxes = false,
	): Promise<void> {
		const runner = this.opts.runner;
		if (!runner) throw new Error("the runner mode needs a JobRunner");
		const impl = this.impls.get(kind);
		const entry = this.opts.entry ?? [
			process.execPath,
			fileURLToPath(new URL("./entry.js", import.meta.url)),
		];
		try {
			await runner.start({
				id,
				argv: [...entry, kind, id],
				...(impl?.offline && !needsBoxes ? { offline: true } : {}),
				...(impl?.readWritePaths
					? { readWritePaths: impl.readWritePaths(params) }
					: {}),
				...(impl?.stopTimeoutSec
					? { stopTimeoutSec: impl.stopTimeoutSec }
					: {}),
				...(impl?.stopAfter ? { after: [...impl.stopAfter(params)] } : {}),
				// such a job merges a machine's disks when it is stopped, also by a shutdown; one that says what it needs (by where
				// it runs) is ordered by that alone
				...(impl?.signalMainOnly?.(params)
					? {
							signalMainOnly: true,
							...(impl.stopAfter ? {} : { after: [...LIBVIRT_STOP_ORDER] }),
						}
					: {}),
				env: {
					NEO_HOST: "real",
					...this.opts.env,
					NEO_JOBS_DIR: this.opts.root,
					// The test kind exists in the job process only when the server has it too.
					...(process.env.NEO_TEST_JOBS === "1" ? { NEO_TEST_JOBS: "1" } : {}),
					// A job process does not see neo.env: the switches the VM driver reads are handed down (M-9).
					...(process.env.NEO_TPM_LIVE_SNAPSHOTS === "1"
						? { NEO_TPM_LIVE_SNAPSHOTS: "1" }
						: {}),
					// A pause after each step of a job that has steps (development, and the real-host tests that cancel one).
					...(/^\d{1,6}$/.test(process.env.NEO_JOB_STEP_DELAY_MS ?? "")
						? {
								NEO_JOB_STEP_DELAY_MS: process.env
									.NEO_JOB_STEP_DELAY_MS as string,
							}
						: {}),
				},
			});
		} catch (error) {
			this.apply(id, { state: "failed", message: failureMessage(error) });
			throw error;
		}
		this.apply(id, { state: "running" });
	}

	private launch(
		impl: JobImpl<unknown>,
		id: string,
		params: unknown,
		initialSteps: JobStep[],
	): void {
		const controller = new AbortController();
		const entry: InProcess = {
			controller,
			steps: initialSteps,
			done: Promise.resolve(),
		};
		const { root } = this.opts;
		let lastProgress: number | null = null;
		let lastMessage = "";
		const persist = () =>
			writeProgress(root, id, {
				progress: lastProgress,
				message: lastMessage,
				steps: entry.steps,
			});
		const ctx: JobContext<unknown> = {
			id,
			params,
			dir: jobDir(this.opts.root, id),
			host: this.opts.host,
			signal: controller.signal,
			progress: (percent, message) => {
				lastProgress = clampPercent(percent);
				lastMessage = message;
				persist();
				this.apply(id, { progress: lastProgress, message });
			},
			step: (index, state) => {
				const step = entry.steps[index];
				if (!step) return;
				entry.steps = entry.steps.map((s, i) =>
					i === index ? { ...s, state } : s,
				);
				persist();
				this.apply(id, { steps: entry.steps });
			},
			log: (line) => appendLog(root, id, line),
			uncancellable: (reason) => {
				entry.locked = reason;
			},
		};
		this.running.set(id, entry);
		entry.done = (async () => {
			try {
				const result = (await impl.run(ctx)) ?? null;
				writeStatus(root, id, {
					state: "succeeded",
					message: lastMessage,
					result,
				});
				if (this.store.row(id)?.remote) return this.follower?.follow(id);
				this.apply(id, {
					state: "succeeded",
					progress: 100,
					message: lastMessage,
					result,
				});
			} catch (error) {
				const message = failureMessage(error);
				writeStatus(root, id, { state: "failed", message, result: null });
				if (this.store.row(id)?.remote) return this.follower?.follow(id);
				// A final state is never overwritten: a cancel or a stop got there first.
				this.apply(id, { state: "failed", message });
			} finally {
				this.running.delete(id);
			}
		})();
	}

	/** Reads the job's files and the runner, and brings the row up to date. */
	private async reconcile(id: string, atStartup = false): Promise<void> {
		const { root, runner } = this.opts;
		const written = readStatus(root, id);
		// A cancel writes its status before it stops the unit, which goes on to undo what it did (a merge of a machine's
		// disks): only the runner says when that is over. A neo that restarts meanwhile must not call the job over.
		const cancelling =
			written?.state === "failed" && written.message === CANCELLED;
		const snapshot =
			(!written || cancelling) && runner ? await runner.attach(id) : null;
		const status = cancelling && snapshot?.state === "running" ? null : written;
		// Read after the unit was looked at: a job writes that it handed over before it can end.
		const handedOver = this.store.row(id)?.remote;
		if (handedOver && (status || snapshot?.state !== "running")) {
			this.follower?.follow(id);
			return;
		}
		if (status) return this.settle(id, status);
		if (!snapshot || snapshot.state === "interrupted") {
			// The process may have written its status between the two reads.
			const late = readStatus(root, id);
			if (late) return this.settle(id, late);
			const steps = readProgress(root, id)?.steps;
			this.apply(id, {
				state: "interrupted",
				message: atStartup
					? RESTART_MESSAGE
					: (snapshot?.message ?? "The job ended without a result"),
				...(steps ? { steps } : {}),
			});
			return;
		}
		if (snapshot.state === "succeeded" || snapshot.state === "failed") {
			const final = readStatus(root, id);
			return this.settle(
				id,
				final ?? {
					state: snapshot.state,
					message: snapshot.message,
					result: null,
				},
			);
		}
		const row = this.store.row(id);
		const progress = readProgress(root, id);
		const next = {
			state: "running" as const,
			progress: progress?.progress ?? snapshot.progress,
			message: progress?.message ?? snapshot.message,
			steps: progress?.steps ?? row?.steps ?? [],
		};
		if (
			row &&
			row.state === "running" &&
			row.progress ===
				(next.progress === null ? null : Math.round(next.progress)) &&
			(row.message ?? "") === next.message &&
			JSON.stringify(row.steps ?? []) === JSON.stringify(next.steps)
		)
			return;
		this.apply(id, next);
	}

	private settle(id: string, status: JobStatus): void {
		const cancelled = status.state === "failed" && status.message === CANCELLED;
		const succeeded = status.state === "succeeded";
		const steps = readProgress(this.opts.root, id)?.steps;
		// A job that says it stopped on purpose before its last step (a deploy that waits for the owner) has its steps as
		// it left them; any other job that succeeded has done them all.
		const early = status.result?.stoppedEarly === true;
		// the steps as the job wrote them last: the last poll may have been a moment earlier
		const last = steps?.map((s) =>
			succeeded && !early
				? { ...s, state: "done" as const }
				: cancelled && s.state === "running"
					? { ...s, state: "failed" as const }
					: s,
		);
		this.apply(id, {
			state: cancelled ? "cancelled" : status.state,
			message: cancelled ? "Cancelled" : status.message,
			...(succeeded ? { progress: 100 } : {}),
			result: status.result,
			...(last ? { steps: last } : {}),
		});
	}
}
