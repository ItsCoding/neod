import {
	type AutoUpdateOutcome,
	type DockerRestoreInput,
	isLocalImageRef,
	type MountId,
	type SafetyRef,
} from "@neo/shared";
import { VolumePlaceError } from "../backups/docker/unnamed.js";
import type { WaitResult } from "../jobs/wait.js";
import type { LocalPin, PinResult } from "./local-pin.js";
import type { Pipeline, PipelineContext, PipelineResult } from "./service.js";
import type { RunRow } from "./store.js";

// The stack run of auto-update (spec 3.3): pull the new images, take a safety copy with the stack stopped, redeploy, watch
// the stack for five minutes, and undo the update when it does not come up healthy.

const PULL_MS = 30 * 60_000;
const BACKUP_MS = 2 * 3_600_000;
const RESTORE_MS = 2 * 3_600_000;
const DEPLOY_MS = 30 * 60_000;
const ACTION_MS = 10 * 60_000;
/** How long a backup job that was cancelled gets to undo what it did. */
const END_BACKUP_MS = 5 * 60_000;

/** The stack as the pipeline needs to see it (the wiring reads it from the stack store). */
export interface PipelineStack {
	name: string;
	images: string[];
	git: boolean;
	/** The revision that runs now, or null when the stack was never deployed. */
	deployedRev: number | null;
	/** The stack is stopped now (the owner stopped it): the run leaves it that way. */
	stopped: boolean;
}

export interface StackPipelineDeps {
	stacks: {
		find(id: string): Promise<PipelineStack | null>;
		/** Redeploys the deployed revision; throws CONFLICT when the stack is busy. */
		deployImageUpdate(name: string): Promise<{ jobId: string; rev: number }>;
		rollback(
			name: string,
			rev: number,
		): Promise<{ jobId: string; rev: number }>;
		action(name: string, action: "stop" | "start"): Promise<{ jobId: string }>;
		revision(name: string, rev: number): { result: string } | null;
	};
	images: {
		check(ref: string): Promise<{
			available: boolean;
			remoteDigest: string | null;
			error: string | null;
		}>;
		pull(ref: string): Promise<{ jobId: string }>;
	};
	backups: {
		ready(): { ok: true } | { ok: false; reason: string };
		mountsOf(stack: string): Promise<
			{
				id: MountId | `bind:${string}`;
				label: string;
				backupable: boolean;
				inSelection: boolean;
				/** The unnamed volumes of one place: the names they have now. */
				volumes?: string[];
			}[]
		>;
		backupBeforeUpdate(
			stack: string,
			input: { mounts: MountId[]; runId: string },
		): Promise<{ jobId: string }>;
		restore(input: DockerRestoreInput): Promise<{ jobId: string }>;
		forgetPreUpdate(stack: string, keepSnapshotIds: string[]): Promise<number>;
	};
	wait(
		jobId: string,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<WaitResult>;
	/**
	 * Cancels the job when it still runs and waits (at most `timeoutMs`) until it is over; answers how it ended. A backup job
	 * is a runner job that outlives neo and the run: it leaves the services stopped when it works, so it must be over before
	 * the stack is started again.
	 */
	endJob(jobId: string, timeoutMs: number): Promise<WaitResult>;
	/**
	 * Local images (`local/<name>:latest`): an update is a newer build under the same tag, and a rollback that only deploys
	 * the previous revision would deploy the new build again. `pin` keeps the build that runs now (fails when it cannot);
	 * `restore` moves the tag back to it; `forget` drops the pin tags.
	 */
	localImages: {
		pin(stack: string, refs: string[], runId: string): Promise<PinResult>;
		restore(pins: LocalPin[]): Promise<void>;
		forget(pins: LocalPin[]): Promise<void>;
	};
	/** What a finished job returned (the snapshot id of a backup). */
	jobResult(jobId: string): Record<string, unknown> | null;
	/**
	 * The compose services of the stack that have finished with exit code 0 now (one-shot jobs such as a migration). Read
	 * before anything is stopped: after the backup every service is stopped.
	 */
	oneShotServices(project: string): Promise<string[]>;
	watch(
		project: string,
		signal: AbortSignal,
		/** Services that finished by themselves before the update: they are left out of the watch. */
		oneShot?: string[],
	): Promise<{ healthy: boolean; reason: string | null }>;
	/** The earlier finished runs of the item, newest first, without the current one. */
	priorSafety(
		itemId: string,
	): { runId: string; outcome: AutoUpdateOutcome; safety: SafetyRef | null }[];
}

class Cancelled extends Error {
	constructor() {
		super("Cancelled");
	}
}

/** The deploy job did not work: the stack may be half way, so the update is undone. */
class DeployFailed extends Error {}

/** A job that was waited for long enough: it may still run, and still succeed. */
class TimedOut extends Error {}

class Unhealthy extends Error {}

/** The running local image cannot be kept for a rollback: the update is left to the owner. */
class PinFailed extends Error {}

const messageOf = (e: unknown): string =>
	e instanceof Error ? e.message : String(e);

/** The id of the unnamed volumes of one place (`backups/docker/unnamed.ts`). */
const UNNAMED_ID = /^volume:unnamed-[0-9a-f]{16}$/;

function itemsOf(
	chosen: string[],
	mounts: readonly { id: string; volumes?: string[] }[],
): Extract<SafetyRef, { kind: "restic" }>["items"] {
	type Item = Extract<SafetyRef, { kind: "restic" }>["items"][number];
	return chosen.flatMap((id): Item[] => {
		if (id === "project") return [{ kind: "projectDir" }];
		// an unnamed volume is put back by the name it had in this copy; the restore finds where it belongs then
		const names = mounts.find((m) => m.id === id)?.volumes ?? [
			id.slice("volume:".length),
		];
		return names.map((name) => ({ kind: "volume" as const, name }));
	});
}

/**
 * The safety copies to keep after a successful run: this run's, the copy of the previous `updated` run, and every run
 * after that one (a rolled-back or failed run's copy is the newest way back). The older ones go.
 */
function keepSet(
	current: string,
	prior: ReturnType<StackPipelineDeps["priorSafety"]>,
): string[] {
	const keep = new Set([current]);
	let updated = 1;
	for (const run of prior) {
		if (updated >= 2) break;
		if (run.safety?.kind === "restic") keep.add(run.safety.snapshotId);
		if (run.outcome === "updated") updated += 1;
	}
	return [...keep];
}

export interface StackSettleDeps {
	/** The name of the stack of an item, or null when it is gone. */
	stackName(itemId: string): string | null;
	/** `StackPipelineDeps.endJob`. */
	endJob(jobId: string, timeoutMs: number): Promise<WaitResult>;
	/** Starts the stack and waits for it. */
	start(name: string): Promise<void>;
	/** Runs the work without making `settleOpenRun` wait for it (neo is starting: a start of a stack can take minutes). */
	defer(work: Promise<void>): void;
	onError(what: string, error: unknown): void;
}

/**
 * Closes a stack run that was open when neo stopped. The backup job of the run is a runner job: it outlives neo, and when it
 * works it leaves the services stopped, with nobody to start them. So when the run had reached the backup and never finished
 * the deploy, the job is ended and the stack is started again. A run whose deploy is done runs the new version: the default
 * (interrupted) settles it. A run with a rollback step is held first, whatever else it did: the stack stays stopped.
 */
export function createStackSettle(
	d: StackSettleDeps,
): (run: RunRow) => Promise<PipelineResult | null> {
	return async (run) => {
		// A rollback was under way (after a failed deploy or a failed watch, with or without a backup step): the stack may be
		// half restored, and a start would run what the failed deploy left on the restored data. It stays stopped, and the owner
		// decides. This comes before the backup and deploy checks, which both leave a run alone.
		if (run.steps.some((s) => s.name.startsWith("Rollback:"))) {
			const rolling = d.stackName(run.itemId);
			if (!rolling) return null;
			return {
				outcome: "failed",
				summary: `Interrupted: neod restarted while ${rolling} was rolled back; the stack is left stopped, look at it before you start it`,
				level: "error",
				hold: `The rollback of ${rolling} was interrupted; the stack is left stopped`,
			};
		}
		const backup = run.steps.find((s) => s.name === "Backup");
		if (!backup || backup.state === "skipped") return null;
		if (run.steps.some((s) => s.name === "Deploy" && s.state === "done"))
			return null;
		const name = d.stackName(run.itemId);
		if (!name) return null;
		d.defer(
			(async () => {
				if (backup.jobId) {
					try {
						await d.endJob(backup.jobId, END_BACKUP_MS);
					} catch (error) {
						d.onError(
							`the backup job of an interrupted update of ${name} could not be ended`,
							error,
						);
					}
				}
				try {
					await d.start(name);
				} catch (error) {
					d.onError(
						`the stack ${name} could not be started after an interrupted update`,
						error,
					);
				}
			})(),
		);
		return {
			outcome: "failed",
			summary: `Interrupted: neod restarted during the update of ${name}; the stack is started again`,
			level: "warn",
		};
	};
}

/** The pins of one run, shared between the run and the cleanup after it. */
interface PinState {
	pins: LocalPin[];
	/** A failed rollback keeps them: the tags are the way back for the owner. */
	keep: boolean;
}

export function createStackPipeline(d: StackPipelineDeps): Pipeline {
	const execute = async (
		{ item, settings, rec, signal, runId }: PipelineContext,
		pinState: PinState,
	): Promise<PipelineResult> => {
		const stack = await d.stacks.find(item.ref);
		if (!stack)
			return {
				outcome: "failed",
				summary: "The stack does not exist any more",
				level: "warn",
			};
		if (stack.git)
			return {
				outcome: "nothing",
				summary: "A git stack is updated by its branch",
			};
		if (stack.deployedRev === null)
			return { outcome: "nothing", summary: "Not deployed yet" };
		// A deploy and every way back start the stack: one the owner stopped on purpose would be running afterwards.
		if (stack.stopped)
			return {
				outcome: "nothing",
				summary: "The stack is stopped; auto-update leaves it that way",
			};
		const name = stack.name;
		const previousRev = stack.deployedRev;
		// The stack may be stopped from the moment the backup job starts until the new version is deployed (or it is started again).
		let stopped = false;
		// The backup job that may still run (it is a runner job: it outlives the run, and leaves the services stopped when it works).
		let backupJob: string | null = null;
		let backupOver = false;
		let copy: Extract<SafetyRef, { kind: "restic" }> | null = null;
		/** What the unnamed volumes of the copy are called, by name: the run never shows the name. */
		const volumeWords = new Map<string, string>();

		const stopIfCancelled = (): void => {
			if (signal.aborted) throw new Cancelled();
		};
		/** Waits for a job; anything but success is an error with the words for it. */
		const waitOk = async (
			jobId: string,
			timeoutMs: number,
			what: string,
		): Promise<void> => {
			const state = await d.wait(jobId, timeoutMs, signal);
			if (state === "cancelled" || signal.aborted) throw new Cancelled();
			if (state === "timeout")
				throw new TimedOut(`${what} did not finish in time`);
			if (state !== "succeeded") throw new Error(`${what} failed`);
		};
		const startAgain = async (): Promise<void> => {
			if (!stopped) return;
			// A backup that timed out or was cancelled may still run and leave the services stopped when it ends: end it first.
			if (backupJob !== null && !backupOver) {
				try {
					const end = await d.endJob(backupJob, END_BACKUP_MS);
					rec.log(`The backup job ended: ${end}`);
					backupOver = true;
				} catch (error) {
					rec.log(`The backup job could not be ended: ${messageOf(error)}`);
				}
			}
			try {
				await rec.step("Start the stack again", async (s) => {
					const { jobId } = await d.stacks.action(name, "start");
					s.job(jobId);
					const state = await d.wait(
						jobId,
						ACTION_MS,
						new AbortController().signal,
					);
					if (state !== "succeeded") throw new Error("The stack did not start");
				});
				stopped = false;
			} catch (error) {
				rec.log(`The stack did not start again: ${messageOf(error)}`);
			}
		};
		const gaveUp = async (error: unknown): Promise<PipelineResult> => {
			await startAgain();
			return {
				outcome: "failed",
				summary: error instanceof Cancelled ? "Cancelled" : messageOf(error),
				level: "warn",
			};
		};

		// ---- 1. Check: which images have an update ----
		const found = await rec.step("Check", async (s) => {
			const out: {
				ref: string;
				available: boolean;
				error: string | null;
			}[] = [];
			for (const ref of new Set(stack.images)) {
				try {
					const c = await d.images.check(ref);
					out.push({ ref, available: c.available, error: c.error });
				} catch (error) {
					out.push({ ref, available: false, error: messageOf(error) });
				}
			}
			const n = out.filter((x) => x.available).length;
			s.detail(
				n === 0 ? "No update" : `${n} of ${out.length} images have an update`,
			);
			return out;
		});
		const updates = found.filter((x) => x.available);
		if (updates.length === 0) {
			const unchecked = found.filter((x) => x.error).map((x) => x.ref);
			return {
				outcome: "nothing",
				summary:
					unchecked.length > 0
						? `No update found (could not check ${unchecked.join(", ")})`
						: "No update",
			};
		}

		// ---- 1b. Local images: keep the build that runs now. Without it a rollback would deploy the new build again, so the
		// update is left to the owner. Nothing is stopped yet. ----
		const localRefs = updates.map((u) => u.ref).filter(isLocalImageRef);
		if (localRefs.length > 0) {
			try {
				await rec.step("Pin the running image", async (s) => {
					const pinned = await d.localImages.pin(name, localRefs, runId);
					if (!pinned.ok) throw new PinFailed(pinned.reason);
					pinState.pins = pinned.pins;
					s.detail(
						`${pinned.pins.map((p) => `${p.ref} (${p.from})`).join(", ")} kept as ${pinned.pins.map((p) => p.tag).join(", ")}`,
					);
				});
			} catch (error) {
				if (!(error instanceof PinFailed)) return await gaveUp(error);
				rec.held({
					what: `Update of ${name}`,
					reason: "other",
					detail:
						`A local image cannot be kept for a rollback, so auto-update does not install this update: ${error.message}. Update the stack yourself.`.slice(
							0,
							500,
						),
				});
				return {
					outcome: "held",
					summary:
						"A local image cannot be pinned; the update was not installed",
					level: "warn",
					hold: "The local image cannot go back to its old build; update the stack by hand",
				};
			}
		}

		// The one-shot services (a migration that finishes by itself) are read now, while the stack still runs.
		let oneShot: string[] = [];
		try {
			oneShot = await d.oneShotServices(name);
		} catch (error) {
			rec.log(`The one-shot services were not read: ${messageOf(error)}`);
		}

		try {
			// ---- 2. Pull: nothing is stopped yet ----
			stopIfCancelled();
			await rec.step("Pull", async (s) => {
				for (const u of updates) {
					stopIfCancelled();
					// a local image is built by neo, not pulled
					if (isLocalImageRef(u.ref)) {
						rec.log(`${u.ref} is built by neod; nothing to pull`);
						continue;
					}
					const { jobId } = await d.images.pull(u.ref);
					s.job(jobId);
					await waitOk(jobId, PULL_MS, `The pull of ${u.ref}`);
					// The stored status is from before the pull: left alone, the lists offer the update for hours after it is here.
					try {
						await d.images.check(u.ref);
					} catch (error) {
						rec.log(
							`The update status of ${u.ref} was not refreshed: ${messageOf(error)}`,
						);
					}
				}
			});

			// ---- 3. Backup: the stack is stopped and left stopped ----
			stopIfCancelled();
			if (!settings.backup.enabled)
				rec.skip("Backup", "Backup is off for this item");
			else {
				const ready = d.backups.ready();
				if (!ready.ok) {
					rec.skip("Backup", ready.reason);
					rec.held({
						what: `Update of ${name}`,
						reason: "backup-missing",
						detail: `Backups are not set up: ${ready.reason}`.slice(0, 500),
					});
					return {
						outcome: "held",
						summary: "Backups are not set up; the update was not installed",
						level: "warn",
						hold: "Backups are not set up",
					};
				}
				const mounts = await d.backups.mountsOf(name);
				for (const m of mounts)
					for (const volume of m.volumes ?? [])
						volumeWords.set(volume, m.label);
				/** A part as the owner reads it, never its id; an unnamed volume by its place. */
				const said = (id: string): string => {
					if (id === "project") return "project folder";
					if (!UNNAMED_ID.test(id)) return id.replace(/^volume:/, "volume ");
					return (
						mounts.find((m) => m.id === id)?.label ??
						"an unnamed volume the app no longer has"
					);
				};
				const choice = settings.backup.mounts;
				const chosen: string[] = [];
				const notBackedUp: string[] = [];
				if (choice === "stack-backup-selection" || choice === null) {
					for (const m of mounts) {
						if (!m.inSelection) continue;
						if (m.backupable) chosen.push(m.id);
						// a volume the stack selected that cannot be backed up (NFS) is said, not left out silently; a bind is
						// named by its label below
						else if (!m.id.startsWith("bind:")) notBackedUp.push(said(m.id));
					}
				} else {
					for (const id of choice) {
						const m = mounts.find((x) => x.id === id);
						if (m?.backupable) chosen.push(id);
						else notBackedUp.push(said(id));
					}
					// the list was made earlier: what the stack's backups take and it does not name (a volume added since) is said
					for (const m of mounts)
						if (m.inSelection && m.backupable && !choice.includes(m.id))
							notBackedUp.push(said(m.id));
				}
				for (const m of mounts)
					if (m.id.startsWith("bind:") && !notBackedUp.includes(m.label))
						notBackedUp.push(m.label);
				if (chosen.length === 0)
					rec.skip("Backup", "Nothing is selected to back up");
				else {
					const snapshotId = await rec.step("Backup", async (s) => {
						const { jobId } = await d.backups.backupBeforeUpdate(name, {
							mounts: chosen as MountId[],
							runId,
						});
						s.job(jobId);
						// The job stops the services, and leaves them stopped when the backup works. It is a runner job: it goes on
						// when this run gives up (a timeout, a cancel, neo stopping), so the stack counts as stopped from here on and
						// `startAgain` ends the job before it starts the stack.
						backupJob = jobId;
						stopped = true;
						const state = await d.wait(jobId, BACKUP_MS, signal);
						// a final state is the job's own end; `timeout` and `cancelled` may be the run's, with the job still going
						if (state === "succeeded" || state === "failed") backupOver = true;
						if (
							state === "cancelled" ||
							(signal.aborted && state !== "succeeded")
						)
							throw new Cancelled();
						if (state !== "succeeded")
							throw new Error(
								state === "timeout"
									? "The backup did not finish in time"
									: "The backup failed; the stack runs unchanged",
							);
						const id = d.jobResult(jobId)?.snapshotId;
						if (typeof id !== "string" || id === "")
							throw new Error(
								"The backup gave no snapshot to go back to; the stack runs unchanged",
							);
						return id;
					});
					copy = {
						kind: "restic",
						snapshotId,
						items: itemsOf(chosen, mounts),
						notBackedUp,
					};
					rec.safety(copy);
					stopIfCancelled();
				}
			}

			// ---- 4. Deploy ----
			let rev = 0;
			let approval = false;
			try {
				await rec.step("Deploy", async (s) => {
					const started = await d.stacks.deployImageUpdate(name);
					rev = started.rev;
					s.job(started.jobId);
					const state = await d.wait(started.jobId, DEPLOY_MS, signal);
					if (state === "cancelled" || signal.aborted) throw new Cancelled();
					if (state !== "succeeded")
						throw new DeployFailed(
							state === "timeout"
								? "The deploy did not finish in time"
								: "The deploy failed",
						);
					const result = d.stacks.revision(name, rev)?.result;
					if (result === "needs-approval") approval = true;
					else if (result !== "succeeded")
						throw new DeployFailed("The deploy did not succeed");
					// the deploy recreated the containers: nothing is left stopped
					else stopped = false;
				});
			} catch (error) {
				if (error instanceof DeployFailed) return await rollBack(error.message);
				throw error;
			}
			if (approval) {
				await startAgain();
				rec.held({
					what: `Update of ${name}`,
					reason: "approval",
					detail:
						"The new version asks for something the deployed one did not (a new risk). Approve it on the stack page.",
				});
				return {
					outcome: "held",
					summary: "The update needs your approval",
					level: "warn",
					hold: "This update needs your approval (new risk)",
				};
			}

			// ---- 5. Watch ----
			try {
				await rec.step("Watch", async (s) => {
					const health = await d.watch(name, signal, oneShot);
					s.detail(health.healthy ? "Healthy" : (health.reason ?? "Unhealthy"));
					if (!health.healthy)
						throw new Unhealthy(health.reason ?? "Unhealthy");
				});
			} catch (error) {
				if (!(error instanceof Unhealthy)) throw error;
				if (error.message === "Cancelled")
					return {
						outcome: "failed",
						summary:
							"Cancelled while watching the update; the stack runs the new version",
						level: "warn",
					};
				return await rollBack(error.message);
			}

			// ---- Retention of the safety copies ----
			if (copy) {
				try {
					await d.backups.forgetPreUpdate(
						name,
						keepSet(copy.snapshotId, d.priorSafety(item.id)),
					);
				} catch (error) {
					rec.log(`Old safety copies were not forgotten: ${messageOf(error)}`);
				}
			}
			return {
				outcome: "updated",
				summary: `Updated ${updates.map((u) => u.ref).join(", ")}`.slice(
					0,
					300,
				),
			};
		} catch (error) {
			return await gaveUp(error);
		}

		/** Stops the stack, puts the safety copy back, deploys the previous revision and watches it. */
		async function rollBack(reason: string): Promise<PipelineResult> {
			/** Where the app is when a restore of the rollback fails. */
			let left = "";
			try {
				await rec.step("Rollback: stop", async (s) => {
					const { jobId } = await d.stacks.action(name, "stop");
					s.job(jobId);
					await waitOk(jobId, ACTION_MS, "The stop");
				});
				stopped = false;
				type Part = NonNullable<typeof copy>["items"][number];
				const labelOf = (part: Part) =>
					part.kind === "volume"
						? `volume ${volumeWords.get(part.name) ?? part.name}`
						: "project folder";
				const restorePart = async (
					part: Part,
					s: { job(jobId: string): void },
				) => {
					const label = labelOf(part);
					try {
						const { jobId } = await d.backups.restore({
							snapshotId: (copy as { snapshotId: string }).snapshotId,
							stack: name as DockerRestoreInput["stack"],
							item: part,
							target: "in-place",
							confirm: name,
							opId: crypto.randomUUID(),
						});
						s.job(jobId);
						await waitOk(jobId, RESTORE_MS, `The restore of the ${label}`);
					} catch (error) {
						// true of this one restore, not of a rollback that is under way: the update has changed things
						if (error instanceof Error)
							error.message = error.message.replace(
								" Nothing was changed.",
								"",
							);
						throw error;
					}
				};
				/** Unnamed volumes the new version has no place for: they wait for the previous one. */
				const later: Part[] = [];
				left = ", the app is stopped";
				for (const part of copy?.items ?? [])
					await rec.step(
						`Rollback: restore the ${labelOf(part)}`,
						async (s) => {
							try {
								await restorePart(part, s);
							} catch (error) {
								if (
									!(
										part.kind === "volume" &&
										volumeWords.has(part.name) &&
										// a refusal about the volume itself: nothing was touched, and the previous revision may give it its place back
										error instanceof VolumePlaceError
									)
								)
									throw error;
								later.push(part);
								s.detail("Restored after the previous revision is deployed");
							}
						},
					);
				// said too when a later step fails: those volumes are still without their data then
				const missing =
					later.length > 0 ? " and not all of its data is restored" : "";
				left = `, the app is stopped${missing}`;
				// The tag of a local image points to the new build: move it back to the one that ran before, or the previous
				// revision would deploy the new build again.
				if (pinState.pins.length > 0) {
					await rec.step(
						"Rollback: put the previous local build back",
						async (s) => {
							await d.localImages.restore(pinState.pins);
							s.detail(
								pinState.pins
									.map((p) => `${p.ref} is ${p.from} again`)
									.join(", "),
							);
						},
					);
				}
				await rec.step("Rollback: deploy the previous revision", async (s) => {
					// An image build the owner started meanwhile may have moved the tag again: put it back right before the deploy.
					if (pinState.pins.length > 0)
						await d.localImages.restore(pinState.pins);
					const started = await d.stacks.rollback(name, previousRev);
					s.job(started.jobId);
					// a deploy that fails half way may have started some of the containers: "stopped" is not said of it
					try {
						await waitOk(started.jobId, DEPLOY_MS, "The rollback deploy");
					} catch (error) {
						const open =
							error instanceof Cancelled || error instanceof TimedOut;
						left = `, the previous version ${open ? "may not be" : "is not"} deployed${missing}`;
						throw error;
					}
					// a job that stopped for the owner ends well, and started nothing
					if (
						d.stacks.revision(name, started.rev)?.result === "needs-approval"
					) {
						left = `, the app is stopped${missing}`;
						throw new Error(
							"it waits for your approval on the stack's page: it asks for what was not allowed yet",
						);
					}
				});
				left = missing
					? ", the previous version is deployed without all of its data"
					: "";
				for (const part of later)
					await rec.step(`Rollback: restore the ${labelOf(part)}`, (s) =>
						restorePart(part, s),
					);
				left = "";
				await rec.step("Rollback: watch", async (s) => {
					const health = await d.watch(name, signal, oneShot);
					s.detail(health.healthy ? "Healthy" : (health.reason ?? "Unhealthy"));
					if (!health.healthy) throw new Error(health.reason ?? "Unhealthy");
				});
			} catch (error) {
				const text =
					error instanceof Cancelled ? "Cancelled" : messageOf(error);
				// the pin tags are the owner's way back to the old build
				pinState.keep = true;
				return {
					outcome: "failed",
					summary:
						`The update failed (${reason}) and the rollback did not work${left}: ${text}`.slice(
							0,
							300,
						),
					level: "error",
					hold: `The rollback did not work${left}: ${text}`.slice(0, 300),
				};
			}
			return {
				outcome: "rolled-back",
				summary:
					`Rolled back: ${reason}${pinState.pins.length > 0 ? " (the local image is the previous build again; its image project still lists the newer build)" : ""}`.slice(
						0,
						300,
					),
				level: "warn",
				hold: `Rolled back: ${reason}`.slice(0, 300),
			};
		}
	};

	return async (ctx) => {
		const pinState: PinState = { pins: [], keep: false };
		const result = await execute(ctx, pinState);
		// The pin tags did their work (or never mattered); a failed rollback keeps them.
		if (pinState.pins.length > 0 && !pinState.keep) {
			try {
				await d.localImages.forget(pinState.pins);
			} catch (error) {
				ctx.rec.log(`The pin tags were not removed: ${messageOf(error)}`);
			}
		}
		return result;
	};
}
