import {
	type HeldPart,
	type Machine,
	type SafetyRef,
	VM_APT_UNIT,
	VM_AUTO_SUDO_COMMANDS,
	type VmCheckView,
} from "@neo/shared";
import { vmUpgradeStarted } from "../jobs/kinds/vm-apt-upgrade.js";
import type { WaitResult } from "../jobs/wait.js";
import type { Pipeline, PipelineResult } from "./service.js";
import type { RunRow } from "./store.js";
import type { VmSafety } from "./vm-safety.js";
import { NEEDS_SUDO_CHECK, sudoCheckValid } from "./vm-sudo.js";

// The run of a Debian VM (spec 3.4): fresh package lists, a safety copy, the passwordless upgrade job, a reboot when one is
// needed and allowed, and a revert to the safety copy when the upgrade fails or the VM does not come back. Nothing here
// reaches a machine that is not the item's own, and nothing reboots or restarts without the owner's opt-in.

const UPGRADE_MS = 3 * 3_600_000;
const APT_UPDATE_MS = 10 * 60_000;
const END_JOB_MS = 2 * 60_000;
const BOOT_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 15_000;
const MAX_SUMMARY = 300;
const BOOT_ID = ["cat", "/proc/sys/kernel/random/boot_id"];
const SUDO_REFUSED =
	/a password is required|no password was provided|incorrect password|is not allowed to|not in the sudoers/i;

export interface VmPipelineDeps {
	machines(): Machine[];
	safety: VmSafety;
	/** One command in the VM over neo's enrolled ssh account (a refused connection throws). */
	exec(
		machineName: string,
		argv: string[],
		opts?: { timeoutMs?: number },
	): Promise<{ code: number; stdout: string; stderr: string }>;
	/** Reads the VM's package state now (the collector). */
	collect(machineId: string): Promise<VmCheckView>;
	/** `jobs.start("maintenance.vm.upgrade", { machineId, noPassword: true })`. */
	startUpgrade(machineId: string): Promise<{ jobId: string }>;
	wait(
		jobId: string,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<WaitResult>;
	/**
	 * Cancels the job when it still runs and waits (at most `timeoutMs`) until it is over: `"timeout"` means it is not. The
	 * wait above returns when the run is stopped, it does not stop the job.
	 */
	endJob(jobId: string, timeoutMs: number): Promise<WaitResult>;
	/** What a failed upgrade job says (its message). */
	jobMessage(jobId: string): string;
	/** After a failed upgrade job: whether the unit was started in the VM (`vmUpgradeStarted` of the job's steps). */
	upgradeStarted(jobId: string): "yes" | "no" | "unknown";
	sleep(ms: number, signal: AbortSignal): Promise<void>;
	now(): number;
	/** A run by id, as the store has it (the run an overlay found on a VM belongs to), or null. */
	runOf(
		runId: string,
	): { outcome: string | null; safety: SafetyRef | null } | null;
	/** The safety snapshot an earlier run left owed was merged now: that run stops listing it. */
	mergedLater(runId: string): void;
	/** How long a VM may take to come back: 10 minutes. */
	bootTimeoutMs?: number;
	pollMs?: number;
}

/** What the owner can do about a safety snapshot neo does not finish on its own. */
const BY_HAND = (name: string): string =>
	`To merge it yourself: see the disk in "virsh domblklist ${name}", run "virsh blockcommit ${name} <disk> --active --pivot --wait" (the machine must run), delete the overlay file next to the disk, then release the hold.`;

const cut = (text: string, max = MAX_SUMMARY): string =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const firstLine = (text: string): string =>
	text
		.split("\n")
		.find((l) => l.trim() !== "")
		?.trim() ?? "";

/** The run stops here and holds the item (a refusal that needs the owner, not a failure of the update). */
class Hold extends Error {
	constructor(
		message: string,
		readonly part: HeldPart,
	) {
		super(message);
	}
}

export function createVmPipeline(d: VmPipelineDeps): Pipeline {
	const bootTimeout = d.bootTimeoutMs ?? BOOT_TIMEOUT_MS;
	const poll = d.pollMs ?? POLL_MS;

	return async ({ item, settings, runId, rec, signal }) => {
		const found = d.machines().find((m) => m.id === item.ref);
		if (!found)
			return {
				outcome: "failed",
				summary: "The VM does not exist any more",
				level: "warn",
			};
		const machine: Machine = found;
		const name = machine.name;
		const holdSudo = (): PipelineResult => {
			rec.held({ what: name, reason: "sudo", detail: NEEDS_SUDO_CHECK });
			return {
				outcome: "held",
				summary: NEEDS_SUDO_CHECK,
				hold: NEEDS_SUDO_CHECK,
			};
		};
		// The rules were checked for the command lines of this neo; an older check (or none) means nothing runs.
		if (!sudoCheckValid(item.sudoCheck)) return holdSudo();

		/** Waits until the VM answers over ssh (and, with `newBoot`, from another boot) and a collection works. */
		async function waitBack(
			before: string | null,
			until: AbortSignal,
		): Promise<"back" | "timeout" | "stopped"> {
			const deadline = d.now() + bootTimeout;
			while (d.now() < deadline) {
				await d.sleep(poll, until);
				// a cancelled run stops waiting here (the sleep returns at once then): no tight loop of ssh attempts
				if (until.aborted) return "stopped";
				try {
					const id = await d.exec(name, BOOT_ID);
					const boot = id.stdout.trim();
					if (
						id.code === 0 &&
						boot !== "" &&
						(before === null || boot !== before)
					) {
						const view = await d.collect(machine.id);
						if (view.coverage === "ok") return "back";
					}
				} catch {
					// not up yet
				}
			}
			return "timeout";
		}

		// 0. Fresh lists, and what is waiting
		let packages = 0;
		let bootBefore = "";
		try {
			await rec.step("Check", async (s) => {
				// a refresh of the package lists over a slow mirror takes minutes, not the seconds of the other commands
				const update = await d.exec(
					name,
					["sudo", "-n", ...VM_AUTO_SUDO_COMMANDS.aptUpdate],
					{ timeoutMs: APT_UPDATE_MS },
				);
				if (update.code !== 0) {
					if (SUDO_REFUSED.test(update.stderr))
						throw new Hold(NEEDS_SUDO_CHECK, {
							what: name,
							reason: "sudo",
							detail: NEEDS_SUDO_CHECK,
						});
					throw new Error(
						`apt-get update failed in ${name}: ${firstLine(update.stderr) || `exit ${update.code}`}`,
					);
				}
				const view = await d.collect(machine.id);
				if (view.coverage !== "ok")
					throw new Error(
						`${name} is not covered: ${view.reason ?? view.coverage}`,
					);
				packages = view.updates.length;
				const boot = await d.exec(name, BOOT_ID);
				bootBefore = boot.stdout.trim();
				// without it a reboot cannot be told from none: the old boot would count as the new one
				if (boot.code !== 0 || bootBefore === "")
					throw new Error(
						`The boot id of ${name} could not be read, so a reboot could not be told from none; nothing was changed`,
					);
				s.detail(
					packages === 0
						? "No updates are waiting"
						: `${packages} updates waiting`,
				);
			});
		} catch (error) {
			if (error instanceof Hold) {
				rec.held(error.part);
				return { outcome: "held", summary: error.message, hold: error.message };
			}
			return {
				outcome: "failed",
				summary: cut(messageOf(error)),
				level: "warn",
			};
		}

		// 0b. A layer an earlier run left (a crash, or a merge that failed): no layer is kept between runs, so one found now is
		// finished or left alone, never built upon
		try {
			const left = await d.safety.overlay(machine);
			if (left) {
				const earlier = left.id ? d.runOf(left.id) : null;
				// owed: the earlier run recorded that its overlay is to be merged (its update was kept, or its upgrade never started)
				const owed =
					earlier?.safety?.kind === "vm-snapshot" && earlier.safety.merge
						? earlier.safety
						: null;
				if (!owed) {
					const text = left.id
						? `${name} runs on the safety snapshot of an earlier run that did not end with a merge owed (${earlier ? (earlier.outcome ?? "not closed") : "unknown run"}). Nothing was touched. ${BY_HAND(name)}`
						: `${name} runs on a disk that is not exactly neod's safety snapshot (snapshots of your own on top of it, or a layer neod did not make). Nothing was touched. ${BY_HAND(name)}`;
					rec.held({ what: name, reason: "other", detail: cut(text, 500) });
					return { outcome: "held", summary: cut(text), hold: cut(text, 500) };
				}
				try {
					await rec.step("Merge the earlier safety snapshot", async (s) => {
						await d.safety.release(machine, owed);
						s.detail("The safety snapshot of an earlier update is merged");
					});
					// that run's history must not go on listing a snapshot that is gone
					if (left.id) d.mergedLater(left.id);
				} catch (error) {
					const text = `The earlier safety snapshot of ${name} could not be merged (${messageOf(error)}). ${BY_HAND(name)}`;
					rec.held({ what: name, reason: "other", detail: cut(text, 500) });
					return { outcome: "held", summary: cut(text), hold: cut(text, 500) };
				}
			}
		} catch (error) {
			return {
				outcome: "failed",
				summary: cut(
					`Could not look at the disk of ${name}: ${messageOf(error)}`,
				),
				level: "warn",
			};
		}
		if (packages === 0)
			return { outcome: "nothing", summary: "No updates are waiting" };

		// 1. The safety copy
		let ref: SafetyRef | null = null;
		if (!settings.backup.enabled)
			rec.skip("Safety copy", "Safety copy is off for this item");
		else {
			try {
				ref = await rec.step("Safety copy", async (s) => {
					const chosen = await d.safety.method(machine);
					if (chosen.method === null) {
						const why = chosen.reason ?? "No safety copy possible";
						throw new Hold(why, {
							what: name,
							reason: "backup-missing",
							detail: why,
						});
					}
					// recorded before the snapshot exists: a neo that stops in the middle finds it again and can revert
					if (chosen.method === "snapshot")
						rec.safety({
							kind: "vm-snapshot",
							name: `neo-au-${runId}`,
							firmware: false,
						});
					const notes: string[] = [];
					let taken: SafetyRef;
					try {
						taken = await d.safety.take(machine, runId, signal, (n) =>
							notes.push(n),
						);
					} catch (error) {
						rec.safety(null);
						throw error;
					}
					rec.safety(taken);
					s.detail(
						[
							taken.kind === "vm-snapshot"
								? "Snapshot of the disk taken"
								: "A full backup of the VM was made",
							...notes,
						].join(". "),
					);
					return taken;
				});
			} catch (error) {
				if (error instanceof Hold) {
					rec.held(error.part);
					return {
						outcome: "held",
						summary: cut(error.message),
						hold: error.message,
					};
				}
				return {
					outcome: "failed",
					summary: cut(`Could not take the safety copy: ${messageOf(error)}`),
					level: "warn",
				};
			}
		}

		/** The upgrade failed or the VM did not come back. */
		async function undo(reason: string): Promise<PipelineResult> {
			if (!ref) {
				const text = `The update failed and there is no safety copy: ${reason}`;
				return {
					outcome: "failed",
					summary: cut(text),
					level: "warn",
					hold: cut(text, 500),
				};
			}
			// a cancelled run still takes the machine back: stopping half way would leave it on a half-finished upgrade
			const settle = new AbortController().signal;
			const copy = ref;
			try {
				await rec.step("Revert", async (s) => {
					await d.safety.revert(machine, copy, settle);
					// what it says was put back is what the copy has: no claim about firmware that was never saved
					const state = [
						machine.firmware !== "bios" && "UEFI",
						machine.tpm && "TPM",
					]
						.filter(Boolean)
						.join(" and ");
					s.detail(
						copy.kind !== "vm-snapshot"
							? "The backup was restored"
							: state === ""
								? "The disk is back as before the run"
								: copy.firmware
									? `The disk, ${state} state are back as before the run`
									: `The disk is back as before the run; the ${state} state were not saved and stay as the upgrade left them`,
					);
				});
			} catch (error) {
				const text = `The revert of ${name} failed (${messageOf(error)}); look at the machine`;
				return {
					outcome: "failed",
					summary: cut(text),
					level: "error",
					hold: cut(text, 500),
				};
			}
			// the snapshot is used up
			if (copy.kind === "vm-snapshot") rec.safety(null);
			let back = false;
			try {
				back = await rec.step("Wait for the VM", async (s) => {
					const ok = (await waitBack(null, settle)) === "back";
					if (!ok) throw new Error(`${name} did not answer again`);
					s.detail("The VM answers again");
					return ok;
				});
			} catch {
				const text = `${name} was reverted but did not come back within 10 minutes; look at it`;
				return {
					outcome: "failed",
					summary: cut(text),
					level: "error",
					hold: cut(text, 500),
				};
			}
			void back;
			return {
				outcome: "reverted",
				summary: cut(`Reverted: ${reason}`),
				level: "warn",
				hold: cut(`Reverted: ${reason}`, 500),
			};
		}

		/**
		 * The upgrade job failed before the unit was started in the VM (a refused sudo probe, an upgrade already running, a start
		 * that was refused): nothing in the guest changed, so the VM is neither powered off nor reverted, the snapshot is merged
		 * and the failure is reported as it was. A start that cannot be told is not this (`jobRunning`).
		 */
		async function notStarted(reason: string): Promise<PipelineResult> {
			let tail = "";
			if (ref?.kind === "vm-snapshot") {
				const copy = ref;
				rec.safety({ ...copy, merge: "untouched" });
				try {
					await rec.step("Merge the safety snapshot", async (s) => {
						await d.safety.release(machine, copy);
						s.detail("Nothing was changed; the safety snapshot is merged");
					});
					rec.safety(null);
					tail = " Its safety snapshot is merged.";
				} catch (error) {
					tail = ` Its safety snapshot could not be merged (${messageOf(error)}). ${BY_HAND(name)}`;
				}
			}
			const text = `The upgrade did not start in ${name}: ${reason}. Nothing in the VM was changed.${tail}`;
			return {
				outcome: "failed",
				summary: cut(text),
				level: "warn",
				hold: cut(text, 500),
			};
		}

		/**
		 * The upgrade may be running or may still start: the job could not be stopped in time (`stuck`), or it was stopped and
		 * the record cannot tell whether the unit was started (the abort can land in the start command, and the unit outlives
		 * the ssh). Nothing is rolled back and nothing is merged now (a merge under a running upgrade is the hazard, and the
		 * revert option goes with it). The layer stays and the merge stays owed for the next run, after the owner released the
		 * hold.
		 */
		function jobRunning(reason: string, stuck: boolean): PipelineResult {
			let tail = "";
			if (ref?.kind === "vm-snapshot") {
				rec.safety({ ...ref, merge: "updated" });
				tail = stuck
					? " Its safety snapshot is kept and is merged by the next run once the job is over."
					: ` Its safety snapshot is kept. Release the hold once the upgrade in the VM is over (systemctl status ${VM_APT_UNIT} there); the next run then merges it.`;
			}
			const text = stuck
				? `The upgrade job of ${name} could not be stopped (${reason}). It may still be running; the VM was not rolled back, look at it.${tail}`
				: `The start of the upgrade in ${name} is not confirmed (${reason}). It may be running; the VM was not rolled back, look at it.${tail}`;
			rec.held({ what: name, reason: "other", detail: cut(text, 500) });
			return {
				outcome: "failed",
				summary: cut(text),
				level: "warn",
				hold: cut(text, 500),
			};
		}

		// 2. The upgrade
		let upgradeJob: string | null = null;
		// false: the job was told to stop and is not over (it may still start or run the unit)
		let jobOver = true;
		try {
			await rec.step("Upgrade", async (s) => {
				const { jobId } = await d.startUpgrade(machine.id);
				upgradeJob = jobId;
				s.job(jobId);
				const state = await d.wait(jobId, UPGRADE_MS, signal);
				if (state === "succeeded") return;
				// The wait ends when the run is stopped or the time is up, not the job: it goes on (a probe, the start in the
				// VM) until it is told to stop. Only a job that is over says whether the unit was started.
				if (state === "cancelled" || state === "timeout") {
					try {
						jobOver = (await d.endJob(jobId, END_JOB_MS)) !== "timeout";
					} catch {
						jobOver = false;
					}
				}
				throw new Error(
					state === "cancelled"
						? "The run was stopped during the upgrade"
						: state === "timeout"
							? "The upgrade did not finish in 3 hours"
							: d.jobMessage(jobId) || "The upgrade failed",
				);
			});
		} catch (error) {
			const reason = messageOf(error);
			if (!jobOver) return jobRunning(reason, true);
			const began = upgradeJob === null ? "no" : d.upgradeStarted(upgradeJob);
			// it is open whether the unit started (a stop or timeout in the start command, or a job that failed by itself, for
			// example when the ssh connection dropped): the unit may run, so the layer is kept and the item held (m-A, m-E)
			if (began === "unknown") return jobRunning(reason, false);
			return began === "yes" ? undo(reason) : notStarted(reason);
		}

		// 3. A reboot, when one is needed
		let rebootWaiting = false;
		let rebooted = false;
		let stoppedWaiting = false;
		try {
			const view = await d.collect(machine.id);
			if (view.rebootRequired) {
				if (!settings.allowReboot) {
					rebootWaiting = true;
					rec.held({
						what: name,
						reason: "reboot",
						detail:
							"The VM needs a reboot; allow reboots or reboot it yourself",
					});
				} else {
					let refused = false;
					let failedReboot: string | null = null;
					await rec.step("Reboot", async (s) => {
						try {
							const r = await d.exec(name, [
								"sudo",
								"-n",
								...VM_AUTO_SUDO_COMMANDS.reboot,
							]);
							if (r.code !== 0 && SUDO_REFUSED.test(r.stderr)) refused = true;
							// 255 is ssh's own: the connection closed under the command, which is what a reboot does. Any other
							// non-zero exit is the command itself failing: no reboot is coming unless the boot id says otherwise.
							else if (r.code !== 0 && r.code !== 255) {
								const sameBoot = (): Promise<boolean> =>
									d
										.exec(name, BOOT_ID)
										.then(
											(id) => id.code === 0 && id.stdout.trim() === bootBefore,
										)
										.catch(() => false);
								// systemctl can lose its connection as the shutdown begins, and sshd answers as the old boot for a
								// moment: the boot id is read twice, one poll apart, before the reboot counts as failed (review-7 m-D)
								if (await sameBoot()) {
									await d.sleep(poll, signal);
									if (await sameBoot())
										failedReboot = firstLine(r.stderr) || `exit ${r.code}`;
								}
							}
						} catch {
							// the connection drops with the reboot: that is the expected end of this command
						}
						if (refused) {
							s.detail("sudo refused the reboot");
							return;
						}
						if (failedReboot !== null) {
							s.detail(`The reboot command failed: ${failedReboot}`);
							return;
						}
						const back = await waitBack(bootBefore, signal);
						if (back === "stopped") {
							// the owner cancelled the run: the upgrade had finished, so it is not undone for that
							stoppedWaiting = true;
							s.detail(
								"The run was stopped: stopped waiting for the VM to come back",
							);
							return;
						}
						if (back === "timeout")
							throw new Error(
								`${name} did not come back within ${Math.round(bootTimeout / 60_000)} minutes`,
							);
						rebooted = true;
						s.detail("The VM is back");
					});
					if (refused) {
						rebootWaiting = true;
						rec.held({ what: name, reason: "sudo", detail: NEEDS_SUDO_CHECK });
					} else if (failedReboot !== null) {
						// the upgrade had finished and the VM still runs: it is not undone because a reboot did not happen
						rebootWaiting = true;
						rec.held({
							what: name,
							reason: "reboot",
							detail: cut(
								`The reboot command failed in the VM (${failedReboot}); reboot it yourself`,
								500,
							),
						});
					}
				}
			}
		} catch (error) {
			return undo(messageOf(error));
		}
		if (stoppedWaiting) {
			// the VM may or may not come back: nothing can be merged now, so the layer is marked and a later run (or neo's
			// restart) finds it again; the VM is not put back, the upgrade in it finished
			const kept = ref?.kind === "vm-snapshot";
			if (ref?.kind === "vm-snapshot") rec.safety({ ...ref, merge: "updated" });
			const text = `The run was stopped while it waited for ${name} to come back after its reboot. The upgrade had finished, so the VM was not reverted. Look at it.${kept ? " Its safety snapshot is still in place; it is merged by the next run once the VM runs." : ""}`;
			rec.held({ what: name, reason: "other", detail: cut(text, 500) });
			return {
				outcome: "updated",
				summary: cut(text),
				level: "warn",
				hold: cut(text, 500),
			};
		}

		// 4. The update is checked: the safety snapshot is merged and no layer is kept between runs. The merge is owed from
		// here on, which the run records first, so a neo that stops in the middle (or a merge that fails) leaves it findable.
		let mergeFailure: string | null = null;
		if (ref?.kind === "vm-snapshot") {
			const copy = ref;
			rec.safety({ ...copy, merge: "updated" });
			try {
				await rec.step("Merge the safety snapshot", async (s) => {
					await d.safety.release(machine, copy);
					s.detail("The update is kept; the safety snapshot is merged");
				});
				rec.safety(null);
			} catch (error) {
				mergeFailure = messageOf(error);
			}
		}

		const parts = [
			`Updated ${packages} ${packages === 1 ? "package" : "packages"}`,
		];
		if (rebooted) parts.push("rebooted");
		if (rebootWaiting) parts.push("a reboot is waiting");
		if (mergeFailure !== null) {
			const text = `${name} was updated, but its safety snapshot could not be merged (${mergeFailure}). ${BY_HAND(name)}`;
			rec.held({ what: name, reason: "other", detail: cut(text, 500) });
			parts.push("the safety snapshot could not be merged");
			return {
				outcome: "updated",
				summary: cut(parts.join(", ")),
				level: "warn",
				hold: cut(text, 500),
				...(rebootWaiting ? { rebootWaiting: true } : {}),
			};
		}
		return {
			outcome: "updated",
			summary: cut(parts.join(", ")),
			...(rebootWaiting ? { rebootWaiting: true } : {}),
		};
	};
}

/** Why a run of this VM cannot start now (an upgrade, a backup or a restore of it is going), or null. */
export function vmBlocked(d: {
	machine(item: { ref: string; name: string }): {
		name: string;
		busy: string | null;
	} | null;
	activeJobs(): { kind: string; target: string | null }[];
}): (item: { ref: string; name: string }) => Promise<string | null> {
	const KINDS = new Set([
		"maintenance.vm.upgrade",
		"vm.backup",
		"vm.backup.folder",
		"vm.backup.prune",
		"vm.backup.verify",
		"vm.restore",
	]);
	return async (item) => {
		const machine = d.machine(item);
		const name = machine?.name ?? item.name;
		// the item is stored but the list does not have the machine: libvirt was not read yet (a VM that is gone loses its item)
		if (!machine) return `${name} is not in the machine list right now`;
		if (machine.busy) return `${name} is busy: ${machine.busy}`;
		const job = d
			.activeJobs()
			.find((j) => KINDS.has(j.kind) && j.target === name);
		return job ? `${name} has a ${job.kind} running` : null;
	};
}

/** Longer than the upgrade and the boot after it can take: a revert after it would throw away real guest work. */
const MAX_REVERT_AGE_MS = UPGRADE_MS + BOOT_TIMEOUT_MS;

const agoText = (ms: number): string =>
	ms >= 48 * 3_600_000
		? `${Math.floor(ms / 86_400_000)} days`
		: `${Math.floor(ms / 3_600_000)} hours`;

/**
 * The hold of a run neo found after a long downtime, with the two choices by hand. It is kept inside the 500 characters of a
 * hold, because what is cut off is the end, which is what the owner needs: the VM name appears once (and gives way to "the VM"
 * when a very long name would push the rest out), and `pre.xml` alone does not bring back the UEFI and TPM state, which the
 * run keeps sealed in the same folder (`vm-safety.ts`: `nvram.sealed`, `tpm/`; only neo reads it).
 */
export function longDowntimeHold(
	name: string,
	runId: string,
	ageMs: number,
): string {
	const text = (who: string): string =>
		`neod restarted during the update of ${who}; the VM has run on its safety snapshot for ${agoText(ageMs)}, so it was not put back (that loses the guest's writes). Keep, VM running: virsh blockcommit <vm> <disk> --active --pivot --wait, delete the overlay. Go back: VM off, virsh define auto-update/vm/${runId}/pre.xml in neod's data dir, delete the overlay, start. pre.xml lacks UEFI/TPM state (sealed beside it). Release the hold.`;
	const named = text(name);
	return named.length <= 500 ? named : text("the VM");
}

/**
 * Whether the upgrade unit was started in the VM, from what the run recorded: no Upgrade step means the upgrade job was never
 * started; a step without a job (neo stopped while the job was being made) or a job that is gone cannot be told.
 */
export function runUpgradeStarted(
	run: Pick<RunRow, "steps">,
	jobSteps: (jobId: string) => ReadonlyArray<{
		state: "pending" | "running" | "done" | "failed";
	}> | null,
): "yes" | "no" | "unknown" {
	const step = run.steps.find((s) => s.name === "Upgrade");
	if (!step) return "no";
	if (!step.jobId) return "unknown";
	const steps = jobSteps(step.jobId);
	return steps ? vmUpgradeStarted(steps) : "unknown";
}

export interface VmSettleDeps {
	/** Whether the upgrade unit was started in the VM, as the run's records say (`runUpgradeStarted`). */
	upgradeStarted(run: RunRow): "yes" | "no" | "unknown";
	/** For the age of a run (a revert after a long downtime is the owner's call). Absent: no limit. */
	now?(): number;
	/**
	 * Whether the machine list was read from libvirt at least once. Until then `machineOf` says null because the list is
	 * unknown, not because the VM is gone: an open run stays open (no "interrupted" with no revert, no hold). Absent: known.
	 */
	loaded?(): boolean;
	/** The machine of an item, or null when it is gone. */
	machineOf(itemId: string): Machine | null;
	safety: Pick<
		VmSafety,
		"revert" | "release" | "overlay" | "hasSavedState" | "discard"
	>;
}

/**
 * A run that neo left open (it restarted in the middle). What is owed is read from what the run recorded:
 * - the update was checked and its merge is owed (`merge`): the overlay is merged, the run closes as updated;
 * - the VM still runs on the overlay of this run (the update was not checked): the VM is put back as it was before the run.
 * Nothing else is guessed: without a snapshot the run is closed as interrupted. The work runs in the background (a machine
 * that boots must not hold up the start of neo); the run stays open (`"wait"`, so no other run starts) until it is done, and
 * the next call closes it with the result.
 */
export function createVmSettle(
	d: VmSettleDeps,
): (run: RunRow) => Promise<PipelineResult | null | "wait"> {
	const tasks = new Map<string, { result: PipelineResult | null }>();
	const start = (
		runId: string,
		work: () => Promise<PipelineResult>,
		failed: (error: unknown) => PipelineResult,
	): "wait" => {
		const task: { result: PipelineResult | null } = { result: null };
		tasks.set(runId, task);
		void work()
			.catch(failed)
			.then((result) => {
				task.result = result;
			});
		return "wait";
	};
	return async (run) => {
		const task = tasks.get(run.id);
		if (task) {
			if (!task.result) return "wait";
			tasks.delete(run.id);
			return task.result;
		}
		const ref = run.safety;
		if (!ref || (ref.kind !== "vm-snapshot" && ref.kind !== "vm-backup"))
			return null;
		const machine = d.machineOf(run.itemId);
		if (!machine) return d.loaded && !d.loaded() ? "wait" : null;
		const name = machine.name;
		if (ref.kind === "vm-backup") {
			const text = `neod restarted during the update of ${name}. A backup of the VM was made before the run (${ref.backupId}); the VM was not restored by itself. Look at it and restore the backup from Backups if it is not right, then release the hold`;
			return {
				outcome: "failed",
				summary: cut(`Interrupted: ${text}`),
				level: "warn",
				hold: cut(text, 500),
			};
		}

		if (ref.merge === "untouched")
			return start(
				run.id,
				async () => {
					await d.safety.release(machine, ref);
					const text = `neod restarted after the upgrade of ${name} failed to start; nothing in the VM was changed and its safety snapshot is merged`;
					return {
						outcome: "failed",
						summary: cut(text),
						level: "warn",
						hold: cut(`The upgrade did not start in ${name}: ${text}`, 500),
						safety: null,
					};
				},
				(error) => {
					const text = `The upgrade did not start in ${name} and its safety snapshot could not be merged after neod restarted (${messageOf(error)}). ${BY_HAND(name)}`;
					return {
						outcome: "failed",
						summary: cut(text),
						level: "warn",
						hold: cut(text, 500),
						safety: ref,
					};
				},
			);

		if (ref.merge === "updated")
			return start(
				run.id,
				async () => {
					await d.safety.release(machine, ref);
					return {
						outcome: "updated",
						summary: cut(
							`neod restarted after the update of ${name}; the safety snapshot is merged`,
						),
						safety: null,
					};
				},
				(error) => {
					const text = `${name} was updated, but its safety snapshot could not be merged after neod restarted (${messageOf(error)}). ${BY_HAND(name)}`;
					return {
						outcome: "updated",
						summary: cut(text),
						level: "warn",
						hold: cut(text, 500),
						safety: ref,
					};
				},
			);

		const overlay = await d.safety.overlay(machine);
		const holdOnly = (text: string): PipelineResult => ({
			outcome: "failed",
			summary: cut(`Interrupted: ${text}`),
			level: "warn",
			hold: cut(text, 500),
		});
		// the layer on the VM is not this run's: whatever it is, it is not put back or merged here
		if (overlay && overlay.id !== run.id)
			return holdOnly(
				`neod restarted during the update of ${name}; the VM runs on a layer that is not this run's safety snapshot (another run's, or snapshots of your own on top). It was not touched. ${BY_HAND(name)}`,
			);
		// no layer and nothing saved: the revert had finished, or the snapshot is gone; nothing is left to put back
		if (!overlay && !(await d.safety.hasSavedState(ref)))
			return holdOnly(
				`neod restarted during the update of ${name}; no safety snapshot of this run is in place any more and none is saved, so nothing was put back. Look at the machine and release the hold`,
			);
		// The unit was never started in the VM (neo stopped before the upgrade job got that far): nothing in the guest changed,
		// so a power-off and a revert would only throw away what the guest wrote since the snapshot. The layer is merged, or, with
		// no layer yet, the saved state is cleaned up.
		if (d.upgradeStarted(run) === "no") {
			const none = `neod restarted before the upgrade started in ${name}; nothing in the VM was changed`;
			return start(
				run.id,
				async () => {
					if (overlay) await d.safety.release(machine, ref);
					else await d.safety.discard(ref);
					return {
						outcome: "failed",
						summary: cut(
							`${none}${overlay ? " and its safety snapshot is merged" : ""}`,
						),
						level: "warn",
						hold: cut(
							`${none}${overlay ? "; its safety snapshot is merged" : ""}`,
							500,
						),
						safety: null,
					};
				},
				(error) => {
					const text = `${none}, but its safety snapshot could not be merged (${messageOf(error)}). ${BY_HAND(name)}`;
					return {
						outcome: "failed",
						summary: cut(text),
						level: "warn",
						hold: cut(text, 500),
						// the merge stays owed: the next run finds the layer and merges it
						safety: { ...ref, merge: "untouched" },
					};
				},
			);
		}
		// The upgrade may have run. Putting the VM back throws away what the guest wrote since the snapshot: automatically only
		// while that is a short time (the upgrade and the boot after it). After a long downtime the owner chooses. Only while the
		// layer is there: with no layer and the saved state in place the revert has begun (the disk is already back, so finishing
		// it discards nothing more), and a revert that began after a long upgrade is itself that old (review-7 m-B).
		const age = d.now ? d.now() - run.startedAt : 0;
		if (overlay && age > MAX_REVERT_AGE_MS)
			return holdOnly(longDowntimeHold(name, run.id, age));
		return start(
			run.id,
			async () => {
				await d.safety.revert(machine, ref, new AbortController().signal);
				const text = `neod restarted during the update of ${name}; the VM was put back as it was before the run`;
				return {
					outcome: "reverted",
					summary: cut(`Interrupted: ${text}`),
					level: "warn",
					hold: cut(text, 500),
					safety: null,
				};
			},
			(error) => {
				const text = `neod restarted during the update of ${name} and the VM could not be put back (${messageOf(error)}); look at the machine`;
				return {
					outcome: "failed",
					summary: cut(text),
					level: "error",
					hold: cut(text, 500),
				};
			},
		);
	};
}
