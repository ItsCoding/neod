import {
	type AptPackage,
	DEFAULT_AUTO_UPDATE,
	type HeldPart,
	type Machine,
	type RunStep,
	resolveSettings,
	type SafetyRef,
	VM_AUTO_SUDO_HASH,
	type VmCheckView,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { PipelineResult, RunRecorder } from "./service.js";
import type { ItemRow, RunRow } from "./store.js";
import {
	createVmPipeline,
	createVmSettle,
	runUpgradeStarted,
	type VmPipelineDeps,
	vmBlocked,
} from "./vm-pipeline.js";

const MACHINE_ID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const RUN_ID = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const SNAPSHOT: SafetyRef = {
	kind: "vm-snapshot",
	name: `neo-au-${RUN_ID}`,
	firmware: true,
};
const OLD_REF: SafetyRef = {
	kind: "vm-snapshot",
	name: "neo-au-aaaaaaaa-0000-4000-8000-000000000001",
	firmware: true,
};
const MIN = 60_000;

const pkg = (name: string): AptPackage => ({
	name,
	from: "1.0",
	to: "1.1",
	origin: "Debian:13/stable",
	security: false,
	sizeBytes: 1,
	restarts: null,
});

interface Opts {
	packages?: number;
	allowReboot?: boolean;
	backup?: boolean;
	method?: { method: "snapshot" | "backup" | null; reason: string | null };
	upgrade?: "succeeded" | "failed";
	upgradeMessage?: string;
	/** After the upgrade a reboot is needed. */
	rebootNeeded?: boolean;
	/** How long the VM stays away after the reboot command; "never": it does not come back. */
	downMs?: number | "never";
	/** The boot id stays the same after the reboot command. */
	sameBootId?: boolean;
	revertFails?: boolean;
	/** After the revert the VM does not come back. */
	revertNoReturn?: boolean;
	/** The VM runs on a safety overlay when the run starts (an earlier run left it): which run it belongs to. */
	overlay?: { id: string | null } | null;
	/** What the store says about runs by id (the one the overlay belongs to). */
	runs?: Record<string, { outcome: string | null; safety: SafetyRef | null }>;
	sudoValid?: boolean;
	aptUpdateCode?: number;
	aptUpdateStderr?: string;
	takeFails?: boolean;
	rebootStderr?: string;
	rebootCode?: number;
	/** The reboot command exits non-zero and the machine reboots anyway. */
	rebootsAnyway?: boolean;
	/** With `rebootsAnyway`: the guest still answers as the old boot this long after the command (the shutdown has not begun). */
	rebootLateMs?: number;
	coverage?: "ok" | "not-covered";
	abortDuringUpgrade?: boolean;
	/** The upgrade job runs for 3 hours (the wait times out). */
	upgradeTimesOut?: boolean;
	/** How ending the upgrade job goes (default: it ends). */
	endJob?: "ends" | "not-in-time" | "throws";
	/** The run is cancelled while it waits for the VM after the reboot command. */
	abortDuringReboot?: boolean;
	releaseFails?: boolean;
	/** Reading the boot id in the VM fails (nothing to tell a reboot from). */
	noBootId?: boolean;
	/** The copy that was taken has no UEFI and TPM state in it. */
	noFirmware?: boolean;
	/** After a failed job: whether the unit was started in the VM (default: yes). */
	started?: "yes" | "no" | "unknown";
	/** The name of the VM (default "web-vm"). */
	vmName?: string;
}

function rig(o: Opts = {}) {
	const calls: string[] = [];
	const timeouts: (number | null)[] = [];
	const touched = new Set<string>();
	let clock = 1_000_000;
	const steps: {
		name: string;
		state: RunStep["state"];
		detail: string | null;
	}[] = [];
	const held: HeldPart[] = [];
	const safetyLog: (SafetyRef | null)[] = [];
	const abort = new AbortController();
	const rec: RunRecorder = {
		async step(name, fn) {
			const s = {
				name,
				state: "running" as RunStep["state"],
				detail: null as string | null,
			};
			steps.push(s);
			try {
				const r = await fn({
					detail: (t) => {
						s.detail = t;
					},
					job: () => {},
				});
				s.state = "done";
				return r;
			} catch (e) {
				s.state = "failed";
				s.detail = e instanceof Error ? e.message : String(e);
				throw e;
			}
		},
		skip: (name, detail) => steps.push({ name, state: "skipped", detail }),
		leave: (name, detail) => steps.push({ name, state: "running", detail }),
		log: () => {},
		held: (p) => held.push(p),
		safety: (r) => {
			safetyLog.push(r);
			calls.push(`rec.safety ${r ? r.kind : "null"}`);
		},
	};

	let bootId = "boot-1";
	let upgraded = false;
	let rebootedAt: number | null = null;
	let reverted = false;
	// a reboot that the command did start but the guest has not begun yet: the old boot answers until then
	let bootStartsAt: number | null = null;
	const vmDown = (): boolean => {
		if (bootStartsAt !== null && clock >= bootStartsAt) {
			rebootedAt = bootStartsAt;
			bootId = "boot-2";
			bootStartsAt = null;
		}
		if (reverted && o.revertNoReturn) return true;
		if (rebootedAt === null) return false;
		if (o.downMs === "never") return true;
		return clock - rebootedAt < (o.downMs ?? 0);
	};
	const machine = {
		id: MACHINE_ID,
		name: o.vmName ?? "web-vm",
		state: "running",
		firmware: "uefi",
		tpm: true,
		busy: null,
	} as Machine;

	const view = (): VmCheckView =>
		({
			machineId: MACHINE_ID,
			name: "web-vm",
			coverage: o.coverage ?? "ok",
			reason: null,
			collectedAt: clock,
			dataAt: clock,
			listsAgeMs: 0,
			updates: upgraded
				? []
				: Array.from({ length: o.packages ?? 2 }, (_, i) => pkg(`p${i}`)),
			rebootRequired: upgraded && !!o.rebootNeeded && rebootedAt === null,
			upgrade: null,
		}) as VmCheckView;

	const deps: VmPipelineDeps = {
		machines: () => [machine],
		safety: {
			method: async () => {
				calls.push("safety.method");
				return o.method ?? { method: "snapshot", reason: null };
			},
			take: async (_m, runId, _sig, note) => {
				calls.push(`safety.take ${runId}`);
				if (o.takeFails) throw new Error("libvirt said no");
				note?.("UEFI and TPM state not saved");
				return o.noFirmware ? { ...SNAPSHOT, firmware: false } : SNAPSHOT;
			},
			revert: async (_m, ref) => {
				calls.push(`safety.revert ${ref.kind}`);
				if (o.revertFails)
					throw new Error("could not define the saved definition");
				reverted = true;
				rebootedAt = null;
				bootId = "boot-reverted";
			},
			release: async (_m, ref) => {
				calls.push(
					`safety.release ${ref.kind === "vm-snapshot" ? ref.name : ref.kind}`,
				);
				if (o.releaseFails) throw new Error("merge failed");
			},
			overlay: async () => {
				calls.push("safety.overlay");
				return o.overlay ?? null;
			},
			hasSavedState: async () => false,
			discard: async () => {},
		},
		exec: async (execName, argv, opts) => {
			touched.add(execName);
			const line = argv.join(" ");
			if (line === "sudo -n apt-get update") {
				timeouts.push(opts?.timeoutMs ?? null);
				calls.push("apt-get update");
				return {
					code: o.aptUpdateCode ?? 0,
					stdout: "",
					stderr: o.aptUpdateStderr ?? "",
				};
			}
			if (line === "cat /proc/sys/kernel/random/boot_id") {
				if (vmDown()) throw new Error("ssh: connection refused");
				if (o.noBootId)
					return { code: 1, stdout: "", stderr: "cat: no such file" };
				return { code: 0, stdout: `${bootId}\n`, stderr: "" };
			}
			if (line === "sudo -n systemctl reboot") {
				calls.push("reboot");
				if (o.abortDuringReboot) abort.abort();
				if (o.rebootCode) {
					// the command says it failed, and the machine reboots all the same
					if (o.rebootsAnyway && o.rebootLateMs) {
						bootStartsAt = clock + o.rebootLateMs;
					} else if (o.rebootsAnyway) {
						rebootedAt = clock;
						bootId = "boot-2";
					}
					return {
						code: o.rebootCode,
						stdout: "",
						stderr: o.rebootStderr ?? "",
					};
				}
				rebootedAt = clock;
				if (!o.sameBootId) bootId = "boot-2";
				return { code: 255, stdout: "", stderr: "Connection closed" };
			}
			throw new Error(`unexpected command: ${line}`);
		},
		collect: async () => {
			if (vmDown()) throw new Error("ssh: connection refused");
			calls.push("collect");
			return view();
		},
		startUpgrade: async () => {
			calls.push("upgrade");
			if (o.abortDuringUpgrade) abort.abort();
			return { jobId: "job-upgrade" };
		},
		wait: async () => {
			if (o.abortDuringUpgrade) return "cancelled";
			if (o.upgradeTimesOut) return "timeout";
			if (o.upgrade === "failed") return "failed";
			upgraded = true;
			return "succeeded";
		},
		// the wait does not stop the job: only this does (the job is final when it returns "ends")
		endJob: async (jobId) => {
			calls.push(`endJob ${jobId}`);
			if (o.endJob === "throws") throw new Error("the job service is gone");
			if (o.endJob === "not-in-time") return "timeout";
			return "cancelled";
		},
		jobMessage: () =>
			o.upgradeMessage ?? "apt-get ended with code 100 in web-vm",
		upgradeStarted: () => {
			calls.push("upgradeStarted");
			return o.started ?? "yes";
		},
		sleep: async (ms) => {
			clock += ms;
		},
		now: () => clock,
		runOf: (id) => o.runs?.[id] ?? null,
		mergedLater: (id) => {
			calls.push(`mergedLater ${id}`);
		},
	};
	const pipeline = createVmPipeline(deps);
	const settings = resolveSettings(
		"vm",
		DEFAULT_AUTO_UPDATE,
		{
			mode: "auto",
			allowReboot: o.allowReboot ?? false,
			backupEnabled: o.backup ?? true,
		},
		{ autoSupported: true },
	);
	const item = {
		id: "item-1",
		kind: "vm",
		ref: MACHINE_ID,
		name: "web-vm",
		sudoCheck:
			o.sudoValid === false
				? null
				: { at: 1, ok: true, hash: VM_AUTO_SUDO_HASH, detail: "ok" },
	} as unknown as ItemRow;
	return {
		calls,
		timeouts,
		touched,
		steps,
		held,
		safetyLog,
		run: (): Promise<PipelineResult> =>
			pipeline({ item, settings, runId: RUN_ID, rec, signal: abort.signal }),
		elapsed: () => clock - 1_000_000,
	};
}

describe("the VM pipeline", () => {
	test("no packages: nothing, with no snapshot and no upgrade", async () => {
		const r = rig({ packages: 0 });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "nothing" });
		expect(r.calls).not.toContain("upgrade");
		expect(r.calls.some((c) => c.startsWith("safety.take"))).toBe(false);
		expect(r.calls).toContain("apt-get update");
	});

	test("success without a reboot needed: updated, and the safety snapshot is merged right after the check; no layer is kept", async () => {
		const r = rig();
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated" });
		expect(result.hold).toBeUndefined();
		expect(result.rebootWaiting).toBeFalsy();
		const order = r.calls.filter(
			(c) => c.startsWith("safety.") || c === "upgrade",
		);
		expect(order).toEqual([
			"safety.overlay",
			"safety.method",
			`safety.take ${RUN_ID}`,
			"upgrade",
			`safety.release neo-au-${RUN_ID}`,
		]);
		// the merge is owed once the update is checked, and done: the run keeps no reference to a layer
		expect(r.safetyLog.at(-2)).toEqual({ ...SNAPSHOT, merge: "updated" });
		expect(r.safetyLog.at(-1)).toBeNull();
		expect(r.steps.map((s) => s.name)).toContain("Merge the safety snapshot");
		expect(r.calls).not.toContain("safety.revert snapshot");
	});

	test("the merge comes after the reboot is checked, and a reboot that is waiting does not hold it back", async () => {
		const rebooted = rig({
			rebootNeeded: true,
			allowReboot: true,
			downMs: 2 * MIN,
		});
		await rebooted.run();
		expect(rebooted.calls.indexOf("reboot")).toBeGreaterThan(-1);
		expect(
			rebooted.calls.indexOf(`safety.release neo-au-${RUN_ID}`),
		).toBeGreaterThan(rebooted.calls.indexOf("reboot"));
		const waiting = rig({ rebootNeeded: true, allowReboot: false });
		const result = await waiting.run();
		expect(result).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(waiting.calls).toContain(`safety.release neo-au-${RUN_ID}`);
	});

	test("an update that is fine but whose snapshot cannot be merged: updated with a warning, held, and the run still owes the merge", async () => {
		const r = rig({ releaseFails: true });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated", level: "warn" });
		expect(result.hold).toContain("merge failed");
		expect(result.summary).toContain("could not be merged");
		expect(r.calls).not.toContain("safety.revert vm-snapshot");
		expect(r.safetyLog.at(-1)).toEqual({ ...SNAPSHOT, merge: "updated" });
		expect(r.held[0]).toMatchObject({ what: "web-vm", reason: "other" });
	});

	test("the run is recorded in the database before the snapshot is taken (crash recovery), and the note of the copy goes into the step", async () => {
		const r = rig();
		await r.run();
		const before = r.calls.indexOf("rec.safety vm-snapshot");
		const take = r.calls.indexOf(`safety.take ${RUN_ID}`);
		expect(before).toBeGreaterThanOrEqual(0);
		expect(before).toBeLessThan(take);
		const safety = r.steps.find((s) => s.name === "Safety copy");
		expect(safety?.detail).toContain("UEFI and TPM state not saved");
	});

	test("a reboot that is needed and allowed: reboot, back in 2 minutes with a new boot id, updated", async () => {
		const r = rig({ rebootNeeded: true, allowReboot: true, downMs: 2 * MIN });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated" });
		expect(result.rebootWaiting).toBeFalsy();
		expect(r.calls).toContain("reboot");
		expect(r.calls).not.toContain("safety.revert snapshot");
		expect(r.elapsed()).toBeGreaterThanOrEqual(2 * MIN);
		expect(r.elapsed()).toBeLessThan(10 * MIN);
	});

	test("a reboot that is needed and not allowed: updated, rebootWaiting and a held part", async () => {
		const r = rig({ rebootNeeded: true, allowReboot: false });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(r.calls).not.toContain("reboot");
		expect(r.held).toEqual([
			{
				what: "web-vm",
				reason: "reboot",
				detail: "The VM needs a reboot; allow reboots or reboot it yourself",
			},
		]);
	});

	test("the upgrade fails: the VM is reverted, outcome reverted, level warn, the item is held with the reason", async () => {
		const r = rig({ upgrade: "failed" });
		const result = await r.run();
		expect(r.calls).toContain("safety.revert vm-snapshot");
		expect(result).toMatchObject({ outcome: "reverted", level: "warn" });
		expect(result.hold).toContain("Reverted:");
		expect(result.hold).toContain("apt-get ended with code 100");
		// the snapshot is gone after a revert: the run does not keep a reference to it
		expect(r.safetyLog.at(-1)).toBeNull();
	});

	describe("a job that fails before the upgrade started in the VM changes nothing", () => {
		const refused = "passwordless sudo is not set up for the upgrade";

		test("no power-off and no revert: the snapshot is merged and the failure is reported as it was, held", async () => {
			const r = rig({
				upgrade: "failed",
				started: "no",
				upgradeMessage: refused,
			});
			const result = await r.run();
			expect(result).toMatchObject({ outcome: "failed", level: "warn" });
			expect(result.hold).toContain(refused);
			expect(result.hold).toContain("Nothing in the VM was changed");
			expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
			expect(r.calls).toContain(`safety.release neo-au-${RUN_ID}`);
			expect(r.safetyLog.at(-1)).toBeNull();
			expect(r.steps.map((s) => s.name)).not.toContain("Revert");
		});

		test("a merge that fails leaves the layer marked as to be merged, and says so", async () => {
			const r = rig({
				upgrade: "failed",
				started: "no",
				upgradeMessage: refused,
				releaseFails: true,
			});
			const result = await r.run();
			expect(result).toMatchObject({ outcome: "failed", level: "warn" });
			expect(result.hold).toContain(refused);
			expect(result.hold).toContain("merge failed");
			expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
			expect(r.safetyLog.at(-1)).toEqual({ ...SNAPSHOT, merge: "untouched" });
		});

		test("with no safety copy there is nothing to merge, and still no revert", async () => {
			const r = rig({
				backup: false,
				upgrade: "failed",
				started: "no",
				upgradeMessage: refused,
			});
			const result = await r.run();
			expect(result).toMatchObject({ outcome: "failed", level: "warn" });
			expect(result.hold).toContain(refused);
			expect(
				r.calls.some(
					(c) =>
						c.startsWith("safety.release") || c.startsWith("safety.revert"),
				),
			).toBe(false);
		});

		test("a run that is stopped before the unit started is the same", async () => {
			const r = rig({ abortDuringUpgrade: true, started: "no" });
			const result = await r.run();
			expect(result.outcome).toBe("failed");
			expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
			expect(r.calls).toContain(`safety.release neo-au-${RUN_ID}`);
		});

		test("a stop in the first seconds of the Upgrade ends the upgrade job first; only after it is over is it read whether the unit started, and only then is the snapshot merged (I-1)", async () => {
			const r = rig({ abortDuringUpgrade: true, started: "no" });
			const result = await r.run();
			const end = r.calls.indexOf("endJob job-upgrade");
			const read = r.calls.indexOf("upgradeStarted");
			const merge = r.calls.indexOf(`safety.release neo-au-${RUN_ID}`);
			expect(end).toBeGreaterThan(-1);
			expect(read).toBeGreaterThan(end);
			expect(merge).toBeGreaterThan(read);
			expect(result.outcome).toBe("failed");
			expect(result.hold).toContain("Nothing in the VM was changed");
			expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
			expect(r.safetyLog.at(-1)).toBeNull();
		});

		test("a stop after the unit started ends the job too, then the VM is put back (I-1)", async () => {
			const r = rig({ abortDuringUpgrade: true, started: "yes" });
			const result = await r.run();
			expect(r.calls.indexOf("endJob job-upgrade")).toBeGreaterThan(-1);
			expect(r.calls.indexOf("upgradeStarted")).toBeGreaterThan(
				r.calls.indexOf("endJob job-upgrade"),
			);
			expect(r.calls).toContain("safety.revert vm-snapshot");
			expect(result.outcome).toBe("reverted");
		});

		test("an upgrade that runs past 3 hours ends its job before the VM is put back (I-1)", async () => {
			const r = rig({ upgradeTimesOut: true, started: "yes" });
			const result = await r.run();
			expect(r.calls.indexOf("endJob job-upgrade")).toBeGreaterThan(-1);
			expect(r.calls.indexOf("endJob job-upgrade")).toBeLessThan(
				r.calls.indexOf("safety.revert vm-snapshot"),
			);
			expect(result.outcome).toBe("reverted");
		});

		test("a job that cannot be ended in time may still be running: no revert, no merge, the layer stays owed and the owner is told (I-1)", async () => {
			for (const endJob of ["not-in-time", "throws"] as const) {
				const r = rig({
					abortDuringUpgrade: true,
					started: "no",
					endJob,
				});
				const result = await r.run();
				expect(result.outcome, endJob).toBe("failed");
				expect(result.hold, endJob).toContain("may still be running");
				expect(
					r.calls.some(
						(c) =>
							c.startsWith("safety.revert") || c.startsWith("safety.release"),
					),
					endJob,
				).toBe(false);
				// not read from a job that is not over, and the merge stays owed for the next run
				expect(r.calls, endJob).not.toContain("upgradeStarted");
				expect(r.safetyLog.at(-1), endJob).toEqual({
					...SNAPSHOT,
					merge: "updated",
				});
				expect(r.held[0], endJob).toMatchObject({ reason: "other" });
			}
		});

		test("a stop or a timeout while it cannot be told whether the unit started: the unit may run in the guest, so nothing is merged or reverted, the layer stays owed and the item is held (m-A)", async () => {
			for (const how of [
				{ abortDuringUpgrade: true },
				{ upgradeTimesOut: true },
			]) {
				const r = rig({ ...how, started: "unknown" });
				const result = await r.run();
				const label = JSON.stringify(how);
				expect(result, label).toMatchObject({
					outcome: "failed",
					level: "warn",
				});
				expect(result.hold, label).toContain("may be running");
				expect(result.hold, label).toContain("safety snapshot is kept");
				// the job was ended and then read; the layer is neither merged nor put back
				expect(r.calls, label).toContain("endJob job-upgrade");
				expect(r.calls, label).toContain("upgradeStarted");
				expect(
					r.calls.some(
						(c) =>
							c.startsWith("safety.revert") || c.startsWith("safety.release"),
					),
					label,
				).toBe(false);
				expect(r.safetyLog.at(-1), label).toEqual({
					...SNAPSHOT,
					merge: "updated",
				});
				expect(r.held[0], label).toMatchObject({
					what: "web-vm",
					reason: "other",
				});
			}
		});

		test("a stop with no safety copy and an unclear start only holds and says so (m-A)", async () => {
			const r = rig({
				backup: false,
				abortDuringUpgrade: true,
				started: "unknown",
			});
			const result = await r.run();
			expect(result.hold).toContain("may be running");
			expect(r.held[0]).toMatchObject({ reason: "other" });
			expect(r.safetyLog.at(-1) ?? null).toBeNull();
		});

		test("a job that did not need ending (it failed by itself) is not cancelled again", async () => {
			const r = rig({ upgrade: "failed", started: "no" });
			await r.run();
			expect(r.calls.some((c) => c.startsWith("endJob"))).toBe(false);
		});

		test("when it cannot be told whether the unit started: not rolled back, not merged, the layer stays owed and the item is held (m-E)", async () => {
			const r = rig({ upgrade: "failed", started: "unknown" });
			const result = await r.run();
			expect(result).toMatchObject({ outcome: "failed", level: "warn" });
			expect(result.hold).toContain("may be running");
			expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
			expect(r.calls.some((c) => c.startsWith("safety.release"))).toBe(false);
			expect(r.safetyLog.at(-1)).toEqual({ ...SNAPSHOT, merge: "updated" });
			expect(r.held[0]).toMatchObject({ what: "web-vm", reason: "other" });
		});

		test("the hold of an unclear start does not suggest that neod checks the VM: the owner releases it once the upgrade in the VM is over (the unit is named), the next run then merges the layer; it fits 500 characters with a 40-character VM name (m-F)", async () => {
			const name = "v".repeat(40);
			for (const how of [
				{ abortDuringUpgrade: true },
				{ upgrade: "failed" as const },
			]) {
				const r = rig({ ...how, started: "unknown", vmName: name });
				const result = await r.run();
				const label = JSON.stringify(how);
				const hold = result.hold ?? "";
				expect(hold, label).not.toContain("quiet");
				expect(hold, label).toContain("Release the hold");
				expect(hold, label).toContain("is over");
				expect(hold, label).toContain("systemctl status neo-apt-upgrade");
				expect(hold, label).toContain("next run");
				expect(hold, label).toContain("merges");
				expect(hold, label).toContain(name);
				expect(hold.length, label).toBeLessThanOrEqual(500);
				expect(hold, label).not.toContain("…");
			}
		});

		test("a job that failed by itself during the start command (the ssh connection dropped, no stop, no timeout) may have left the unit running: hold, layer kept (m-E)", async () => {
			const r = rig({
				upgrade: "failed",
				started: "unknown",
				upgradeMessage: "ssh: connection closed (exit 255) in web-vm",
			});
			const result = await r.run();
			expect(result.outcome).toBe("failed");
			expect(result.hold).toContain("connection closed");
			expect(result.hold).toContain("may be running");
			expect(r.calls.some((c) => c.startsWith("endJob"))).toBe(false);
			expect(r.calls.some((c) => c.startsWith("safety.release"))).toBe(false);
			expect(r.safetyLog.at(-1)).toEqual({ ...SNAPSHOT, merge: "updated" });
			expect(r.held[0]).toMatchObject({ reason: "other" });
		});

		test("a job that did start the upgrade and failed still takes the VM back", async () => {
			const r = rig({ upgrade: "failed", started: "yes" });
			const result = await r.run();
			expect(result.outcome).toBe("reverted");
			expect(r.calls).toContain("safety.revert vm-snapshot");
		});
	});

	test("a run that is cancelled while it waits for the VM after the reboot does not revert an upgrade that finished: it stops waiting, ends updated with a warning and a hold, and the merge stays owed", async () => {
		const r = rig({
			rebootNeeded: true,
			allowReboot: true,
			downMs: "never",
			abortDuringReboot: true,
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated", level: "warn" });
		expect(result.hold).toContain("stopped");
		expect(result.hold).toContain("not reverted");
		expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
		// it did not poll for the 10 minutes after the cancel
		expect(r.elapsed()).toBeLessThan(2 * MIN);
		// the VM is not known to run, so nothing is merged now; the layer is marked so that it is found and merged later
		expect(r.calls.some((c) => c.startsWith("safety.release"))).toBe(false);
		expect(r.safetyLog.at(-1)).toEqual({ ...SNAPSHOT, merge: "updated" });
		expect(r.steps.find((s) => s.name === "Reboot")?.detail).toContain(
			"stopped waiting",
		);
	});

	test("a boot id that cannot be read stops the run at the Check: a reboot could not be told from no reboot", async () => {
		const r = rig({ noBootId: true, rebootNeeded: true, allowReboot: true });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "failed", level: "warn" });
		expect(result.summary).toContain("boot id");
		expect(r.calls.some((c) => c.startsWith("safety.take"))).toBe(false);
		expect(r.calls).not.toContain("upgrade");
		expect(r.calls).not.toContain("reboot");
	});

	test("the package list refresh of the Check gets a longer timeout than a short command (a slow mirror must not fail every run)", async () => {
		const r = rig();
		await r.run();
		expect(r.timeouts).toHaveLength(1);
		expect(r.timeouts[0]).toBeGreaterThanOrEqual(10 * MIN);
	});

	test("the revert says what it put back: the UEFI and TPM state only when the copy has them", async () => {
		const full = rig({ upgrade: "failed" });
		await full.run();
		expect(full.steps.find((s) => s.name === "Revert")?.detail).toBe(
			"The disk, UEFI and TPM state are back as before the run",
		);
		const bare = rig({ upgrade: "failed", noFirmware: true });
		const result = await bare.run();
		const detail = bare.steps.find((s) => s.name === "Revert")?.detail ?? "";
		expect(detail).toContain("The disk is back as before the run");
		expect(detail).toContain("UEFI and TPM state were not saved");
		expect(detail).not.toContain("are back");
		expect(result.outcome).toBe("reverted");
	});

	test("the VM is not back 10 minutes after the reboot: reverted", async () => {
		const r = rig({ rebootNeeded: true, allowReboot: true, downMs: "never" });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "reverted", level: "warn" });
		expect(result.hold).toContain("did not come back");
		expect(r.calls).toContain("safety.revert vm-snapshot");
	});

	test("the revert itself fails: failed, level error, the item is held", async () => {
		const r = rig({ upgrade: "failed", revertFails: true });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "failed", level: "error" });
		expect(result.hold).toBeTruthy();
		expect(result.summary).toContain("could not define the saved definition");
	});

	test("the VM does not come back after the revert: failed, level error, held", async () => {
		const r = rig({ upgrade: "failed", revertNoReturn: true });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "failed", level: "error" });
		expect(result.hold).toBeTruthy();
	});

	test("no safety method: held with the reason, and no upgrade was started", async () => {
		const reason =
			"No safety copy possible: set a backup target for this machine";
		const r = rig({ method: { method: null, reason } });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "held", hold: reason });
		expect(r.calls).not.toContain("upgrade");
		expect(r.held).toEqual([
			{ what: "web-vm", reason: "backup-missing", detail: reason },
		]);
	});

	describe("a VM found on a safety overlay when the run starts", () => {
		const OLD = "aaaaaaaa-0000-4000-8000-000000000001";
		const owed: SafetyRef = { ...OLD_REF, merge: "updated" };

		test("the run of that overlay was an update that is kept: the overlay is merged, then the run goes on", async () => {
			const r = rig({
				overlay: { id: OLD },
				runs: { [OLD]: { outcome: "updated", safety: owed } },
			});
			const result = await r.run();
			expect(result).toMatchObject({ outcome: "updated" });
			expect(
				r.calls.indexOf(
					`safety.release ${OLD_REF.kind === "vm-snapshot" ? OLD_REF.name : ""}`,
				),
			).toBeLessThan(r.calls.indexOf(`safety.take ${RUN_ID}`));
		});

		test("the history of that earlier run stops listing a snapshot once this run has merged it, and not before (M-8)", async () => {
			const done = rig({
				overlay: { id: OLD },
				runs: { [OLD]: { outcome: "updated", safety: owed } },
			});
			await done.run();
			const merged = done.calls.indexOf(`mergedLater ${OLD}`);
			expect(merged).toBeGreaterThan(
				done.calls.indexOf(
					`safety.release ${OLD_REF.kind === "vm-snapshot" ? OLD_REF.name : ""}`,
				),
			);
			expect(merged).toBeGreaterThan(-1);
			const failed = rig({
				releaseFails: true,
				overlay: { id: OLD },
				runs: { [OLD]: { outcome: "updated", safety: owed } },
			});
			await failed.run();
			expect(failed.calls.some((c) => c.startsWith("mergedLater"))).toBe(false);
		});

		test("so is the overlay of a run whose upgrade never started (merge owed, the run ended failed)", async () => {
			const r = rig({
				overlay: { id: OLD },
				runs: {
					[OLD]: {
						outcome: "failed",
						safety: { ...OLD_REF, merge: "untouched" },
					},
				},
			});
			const result = await r.run();
			expect(result).toMatchObject({ outcome: "updated" });
			expect(
				r.calls.some((c) => c.startsWith("safety.release neo-au-aaaaaaaa")),
			).toBe(true);
		});

		test("the merge is done even when nothing is waiting", async () => {
			const r = rig({
				packages: 0,
				overlay: { id: OLD },
				runs: { [OLD]: { outcome: "updated", safety: owed } },
			});
			const result = await r.run();
			expect(result).toMatchObject({ outcome: "nothing" });
			expect(r.calls.some((c) => c.startsWith("safety.release"))).toBe(true);
		});

		test("a merge that fails holds the item, with no upgrade and no snapshot taken", async () => {
			const r = rig({
				releaseFails: true,
				overlay: { id: OLD },
				runs: { [OLD]: { outcome: "updated", safety: owed } },
			});
			const result = await r.run();
			expect(result).toMatchObject({ outcome: "held" });
			expect(result.hold).toContain("merge failed");
			expect(r.calls).not.toContain("upgrade");
			expect(r.calls.some((c) => c.startsWith("safety.take"))).toBe(false);
			expect(r.held[0]).toMatchObject({ reason: "other" });
		});

		test("an overlay of a run that did not end in a kept update (a revert failed, say) is never merged: held with the way out", async () => {
			for (const run of [
				{ outcome: "failed" as const, safety: OLD_REF },
				{ outcome: "reverted" as const, safety: OLD_REF },
				{ outcome: null, safety: OLD_REF },
				null,
			]) {
				const r = rig({
					overlay: { id: OLD },
					runs: run ? { [OLD]: run } : {},
				});
				const result = await r.run();
				expect(result.outcome).toBe("held");
				expect(result.hold).toContain("safety snapshot");
				expect(result.hold).toContain("blockcommit");
				expect(r.calls.some((c) => c.startsWith("safety.release"))).toBe(false);
				expect(r.calls).not.toContain("upgrade");
			}
		});

		test("a disk that is not exactly neod's overlay (snapshots of the owner on top) is never touched: held", async () => {
			const r = rig({ overlay: { id: null } });
			const result = await r.run();
			expect(result.outcome).toBe("held");
			expect(r.calls.some((c) => c.startsWith("safety.release"))).toBe(false);
			expect(r.calls).not.toContain("upgrade");
		});
	});

	test("backup off and the upgrade fails: failed, level warn, held, and nothing to revert", async () => {
		const r = rig({ backup: false, upgrade: "failed" });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "failed", level: "warn" });
		expect(result.hold).toBeTruthy();
		expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
		expect(r.calls).not.toContain("safety.method");
		expect(r.steps.find((s) => s.name === "Safety copy")).toMatchObject({
			state: "skipped",
			detail: "Safety copy is off for this item",
		});
	});

	test("the same boot id after the reboot is not back yet, until the timeout", async () => {
		const r = rig({
			rebootNeeded: true,
			allowReboot: true,
			sameBootId: true,
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "reverted" });
		expect(r.elapsed()).toBeGreaterThanOrEqual(10 * MIN);
	});

	test("a stored sudo check that does not count (or is gone) holds the item before anything runs", async () => {
		const r = rig({ sudoValid: false });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "held" });
		expect(result.hold).toMatch(/passwordless sudo/i);
		expect(r.calls).toEqual([]);
		expect(r.held[0]).toMatchObject({ reason: "sudo" });
	});

	test("apt-get update that sudo refuses: held for the sudo rules, nothing else runs", async () => {
		const r = rig({
			aptUpdateCode: 1,
			aptUpdateStderr: "sudo: a password is required",
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "held" });
		expect(result.hold).toMatch(/passwordless sudo/i);
		expect(r.calls).not.toContain("upgrade");
	});

	test("apt-get update that fails for another reason: failed, no hold, nothing taken", async () => {
		const r = rig({
			aptUpdateCode: 100,
			aptUpdateStderr: "E: Failed to fetch",
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "failed", level: "warn" });
		expect(result.hold).toBeUndefined();
		expect(r.calls.some((c) => c.startsWith("safety.take"))).toBe(false);
	});

	test("a snapshot that cannot be taken: failed, the recorded reference is cleared, and no upgrade", async () => {
		const r = rig({ takeFails: true });
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "failed", level: "warn" });
		expect(result.summary).toContain("libvirt said no");
		expect(r.safetyLog.at(-1)).toBeNull();
		expect(r.calls).not.toContain("upgrade");
	});

	test("a VM that is not covered (off, no address) fails the run without touching it", async () => {
		const r = rig({ coverage: "not-covered" });
		const result = await r.run();
		expect(result.outcome).toBe("failed");
		expect(r.calls.some((c) => c.startsWith("safety.take"))).toBe(false);
	});

	test("a reboot that sudo refuses: updated with a reboot waiting and a held part for the rules, no revert", async () => {
		const r = rig({
			rebootNeeded: true,
			allowReboot: true,
			rebootCode: 1,
			rebootStderr: "sudo: a password is required",
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(r.held[0]).toMatchObject({ reason: "sudo" });
		expect(r.calls).not.toContain("safety.revert snapshot");
	});

	test("a reboot command that fails cleanly (not a sudo refusal) and no reboot follows: the finished upgrade is not reverted; updated with a reboot waiting and a hold, at once (M-4)", async () => {
		const r = rig({
			rebootNeeded: true,
			allowReboot: true,
			rebootCode: 1,
			rebootStderr: "Failed to connect to bus: No such file or directory",
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
		// it did not wait for a boot that was never coming
		expect(r.elapsed()).toBeLessThan(2 * MIN);
		expect(r.held[0]).toMatchObject({ what: "web-vm", reason: "reboot" });
		expect(r.held[0]?.detail).toContain("Failed to connect to bus");
		// the update itself is kept
		expect(r.calls).toContain(`safety.release neo-au-${RUN_ID}`);
		expect(r.steps.find((s) => s.name === "Reboot")?.detail).toContain(
			"reboot command failed",
		);
	});

	test("a reboot command that exits non-zero but the machine does reboot: it is waited for as usual (M-4)", async () => {
		const r = rig({
			rebootNeeded: true,
			allowReboot: true,
			rebootCode: 1,
			rebootsAnyway: true,
			downMs: 2 * MIN,
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated" });
		expect(result.rebootWaiting).toBeFalsy();
		expect(r.held).toEqual([]);
		expect(r.elapsed()).toBeGreaterThanOrEqual(2 * MIN);
	});

	test("a reboot command that exits non-zero while the shutdown has not begun yet (the old boot still answers for a moment): the boot id is read again after one poll, and a reboot that then shows is waited for (m-D)", async () => {
		const r = rig({
			rebootNeeded: true,
			allowReboot: true,
			rebootCode: 1,
			rebootsAnyway: true,
			rebootLateMs: 5_000,
			downMs: 2 * MIN,
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated" });
		expect(result.rebootWaiting).toBeFalsy();
		expect(r.held).toEqual([]);
		expect(r.calls.some((c) => c.startsWith("safety.revert"))).toBe(false);
		expect(r.steps.find((s) => s.name === "Reboot")?.detail).toBe(
			"The VM is back",
		);
		expect(r.elapsed()).toBeGreaterThanOrEqual(2 * MIN);
	});

	test("a reboot that fails for good is still told apart after the extra look: one poll later, not a full wait (m-D)", async () => {
		const r = rig({
			rebootNeeded: true,
			allowReboot: true,
			rebootCode: 1,
			rebootStderr: "Failed to connect to bus: No such file or directory",
		});
		const result = await r.run();
		expect(result).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(r.held[0]).toMatchObject({ reason: "reboot" });
		// one poll of 15 seconds, far from the 10 minutes of waiting for a boot that is not coming
		expect(r.elapsed()).toBeGreaterThanOrEqual(15_000);
		expect(r.elapsed()).toBeLessThan(MIN);
	});

	test("a run that is cancelled during the upgrade still reverts, and does not give the VM up half way", async () => {
		const r = rig({ abortDuringUpgrade: true });
		const result = await r.run();
		expect(r.calls).toContain("safety.revert vm-snapshot");
		expect(result.outcome).toBe("reverted");
	});

	test("never touches a VM that is not the item's machine", async () => {
		const r = rig();
		const result = await r.run();
		expect(result.outcome).toBe("updated");
		expect([...r.touched]).toEqual(["web-vm"]);
	});
});

describe("vmBlocked", () => {
	const blocked = (
		busy: string | null,
		jobs: { kind: string; target: string | null }[],
	) =>
		vmBlocked({
			machine: () => ({ name: "web-vm", busy }),
			activeJobs: () => jobs,
		})({ ref: MACHINE_ID, name: "web-vm" });

	test("nothing in the way: a run may start", async () => {
		expect(await blocked(null, [])).toBeNull();
		expect(
			await blocked(null, [{ kind: "vm.backup", target: "other-vm" }]),
		).toBeNull();
	});
	test("a machine the list does not have now (libvirt not read yet) is not run: a run would record a failure and push the next due date a week away (M-5)", async () => {
		const gone = await vmBlocked({
			machine: () => null,
			activeJobs: () => [],
		})({ ref: MACHINE_ID, name: "web-vm" });
		expect(gone).toContain("web-vm");
	});
	test("a VM upgrade of that machine is running", async () => {
		expect(
			await blocked(null, [
				{ kind: "maintenance.vm.upgrade", target: "web-vm" },
			]),
		).toContain("maintenance.vm.upgrade");
	});
	test("the machine is busy in the machine service", async () => {
		expect(await blocked("backup", [])).toContain("busy");
	});
	test("a VM backup or restore of it is running", async () => {
		for (const kind of ["vm.backup", "vm.restore", "vm.backup.verify"])
			expect(await blocked(null, [{ kind, target: "web-vm" }])).toContain(kind);
	});
});

describe("runUpgradeStarted (what a run recorded about the upgrade job)", () => {
	const step = (jobId: string | null) =>
		({ name: "Upgrade", state: "running", jobId }) as unknown as RunStep;
	const other = { name: "Safety copy", state: "done", jobId: null } as RunStep;
	const jobs: Record<
		string,
		{ state: "pending" | "running" | "done" | "failed" }[]
	> = {
		pending: [{ state: "done" }, { state: "pending" }],
		running: [{ state: "done" }, { state: "running" }],
		started: [{ state: "done" }, { state: "done" }, { state: "running" }],
	};
	const of = (steps: RunStep[]) =>
		runUpgradeStarted({ steps }, (id) => jobs[id] ?? null);

	test("no Upgrade step: the job was never started", () => {
		expect(of([other])).toBe("no");
		expect(of([])).toBe("no");
	});
	test("the step has no job (neod stopped while the job was made), or the job is gone: cannot be told", () => {
		expect(of([other, step(null)])).toBe("unknown");
		expect(of([other, step("gone")])).toBe("unknown");
	});
	test("a job: from its own steps (not at the start, in the start, past it)", () => {
		expect(of([step("pending")])).toBe("no");
		expect(of([step("running")])).toBe("unknown");
		expect(of([step("started")])).toBe("yes");
	});
});

describe("createVmSettle", () => {
	const NOW = 5_000_000_000;
	const run = (safety: SafetyRef | null, agoMs = 10 * MIN) =>
		({
			id: RUN_ID,
			itemId: "item-1",
			safety,
			startedAt: NOW - agoMs,
		}) as unknown as RunRow;
	const flush = () => new Promise<void>((r) => setImmediate(r));
	function rig2(
		over: {
			/** Whether the upgrade unit was started in the VM, as the run's records say (default: yes). */
			began?: "yes" | "no" | "unknown";
			overlay?: { id: string | null } | null;
			machine?: boolean;
			revertFails?: boolean;
			releaseFails?: boolean;
			/** The saved definition of the run is still on disk. */
			saved?: boolean;
			/** libvirt was read at least once (default: yes). */
			loaded?: boolean;
			/** The machine's name (default: web-vm). */
			name?: string;
		} = {},
	) {
		const log: string[] = [];
		const settle = createVmSettle({
			now: () => NOW,
			upgradeStarted: () => over.began ?? "yes",
			loaded: () => over.loaded ?? true,
			machineOf: () =>
				over.machine === false
					? null
					: ({ id: MACHINE_ID, name: over.name ?? "web-vm" } as Machine),
			safety: {
				revert: async (_m, ref) => {
					log.push(`revert ${ref.kind}`);
					if (over.revertFails) throw new Error("boom");
				},
				release: async (_m, ref) => {
					log.push(`release ${ref.kind}`);
					if (over.releaseFails) throw new Error("no merge");
				},
				overlay: async () => over.overlay ?? null,
				hasSavedState: async () => over.saved ?? false,
				discard: async () => {
					log.push("discard");
				},
			},
		});
		return { settle, log };
	}
	const MERGE: SafetyRef = { ...SNAPSHOT, merge: "updated" };

	test("a run whose update was checked and whose merge is owed (neod stopped before or in the merge) is merged, not reverted; the run stays open until it is done", async () => {
		const t = rig2({ overlay: { id: RUN_ID } });
		expect(await t.settle(run(MERGE))).toBe("wait");
		await flush();
		expect(t.log).toEqual(["release vm-snapshot"]);
		const result = await t.settle(run(MERGE));
		expect(result).toMatchObject({ outcome: "updated", safety: null });
		expect(result).not.toBe("wait");
		expect(t.log).not.toContain("revert vm-snapshot");
	});

	test("a run whose upgrade never started (merge owed, nothing to put back) is merged and closed as failed, held", async () => {
		const untouched: SafetyRef = { ...SNAPSHOT, merge: "untouched" };
		const t = rig2({ overlay: { id: RUN_ID } });
		expect(await t.settle(run(untouched))).toBe("wait");
		await flush();
		expect(t.log).toEqual(["release vm-snapshot"]);
		const result = (await t.settle(run(untouched))) as PipelineResult;
		expect(result).toMatchObject({
			outcome: "failed",
			level: "warn",
			safety: null,
		});
		expect(result.hold).toContain("did not start");
	});

	test("a merge that fails closes the run as updated with a warning and a hold, and the run keeps the reference", async () => {
		const t = rig2({ overlay: { id: RUN_ID }, releaseFails: true });
		await t.settle(run(MERGE));
		await flush();
		const result = await t.settle(run(MERGE));
		expect(result).toMatchObject({
			outcome: "updated",
			level: "warn",
			safety: MERGE,
		});
		expect((result as PipelineResult).hold).toContain("no merge");
	});

	test("a run whose own overlay is still in place (the update was not checked) is put back in the background; the run stays open until then, then it is reverted with a hold", async () => {
		const t = rig2({ overlay: { id: RUN_ID } });
		expect(await t.settle(run(SNAPSHOT))).toBe("wait");
		// asked again while it works: still waiting, and not started twice
		expect(await t.settle(run(SNAPSHOT))).toBe("wait");
		await flush();
		expect(t.log).toEqual(["revert vm-snapshot"]);
		const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
		expect(result).toMatchObject({ outcome: "reverted", level: "warn" });
		expect(result.hold).toContain("put back as it was");
	});

	test("a revert that fails closes the run as failed (error) with a hold", async () => {
		const t = rig2({ overlay: { id: RUN_ID }, revertFails: true });
		await t.settle(run(SNAPSHOT));
		await flush();
		const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
		expect(result).toMatchObject({ outcome: "failed", level: "error" });
		expect(result.hold).toContain("boom");
	});

	test("neod stopped inside a revert, after the overlay was gone (the VM is off on its base disk): the revert is finished (firmware, start), the item is held", async () => {
		const t = rig2({ overlay: null, saved: true });
		expect(await t.settle(run(SNAPSHOT))).toBe("wait");
		await flush();
		expect(t.log).toEqual(["revert vm-snapshot"]);
		const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
		expect(result).toMatchObject({ outcome: "reverted", level: "warn" });
		expect(result.hold).toContain("put back as it was");
	});

	test("a revert that cannot be finished holds the item with the reason and does not claim the VM is back", async () => {
		const t = rig2({ overlay: null, saved: true, revertFails: true });
		await t.settle(run(SNAPSHOT));
		await flush();
		const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
		expect(result).toMatchObject({ outcome: "failed", level: "error" });
		expect(result.hold).toContain("could not be put back");
		expect(result.hold).toContain("look at the machine");
	});

	describe("neod restarted before the upgrade started (M-1)", () => {
		test("the layer is merged, not reverted: the VM was never touched and its guest writes since the snapshot stay", async () => {
			const t = rig2({ overlay: { id: RUN_ID }, began: "no", saved: true });
			expect(await t.settle(run(SNAPSHOT))).toBe("wait");
			await flush();
			expect(t.log).toEqual(["release vm-snapshot"]);
			const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
			expect(result).toMatchObject({
				outcome: "failed",
				level: "warn",
				safety: null,
			});
			expect(result.hold).toContain("before the upgrade started");
			expect(result.hold).toContain("nothing in the VM was changed");
		});

		test("no layer yet (neod stopped after the saved definition, before the snapshot): only the saved state is cleaned up, no power-off", async () => {
			const t = rig2({ overlay: null, began: "no", saved: true });
			expect(await t.settle(run(SNAPSHOT))).toBe("wait");
			await flush();
			expect(t.log).toEqual(["discard"]);
			const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
			expect(result).toMatchObject({ outcome: "failed", safety: null });
			expect(result.hold).toContain("nothing in the VM was changed");
		});

		test("a merge that fails leaves the merge owed (the next run finds it) and says how to do it by hand", async () => {
			const t = rig2({
				overlay: { id: RUN_ID },
				began: "no",
				releaseFails: true,
			});
			await t.settle(run(SNAPSHOT));
			await flush();
			const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
			expect(result).toMatchObject({
				outcome: "failed",
				level: "warn",
				safety: { ...SNAPSHOT, merge: "untouched" },
			});
			expect(result.hold).toContain("no merge");
			expect(result.hold).toContain("blockcommit");
		});

		test("a long downtime does not matter: nothing ran, so the merge keeps the guest writes", async () => {
			const t = rig2({ overlay: { id: RUN_ID }, began: "no" });
			await t.settle(run(SNAPSHOT, 5 * 24 * 60 * MIN));
			await flush();
			expect(t.log).toEqual(["release vm-snapshot"]);
		});

		test("when it cannot be told whether the unit started, the VM is still put back (the upgrade may have run)", async () => {
			const t = rig2({ overlay: { id: RUN_ID }, began: "unknown" });
			await t.settle(run(SNAPSHOT));
			await flush();
			expect(t.log).toEqual(["revert vm-snapshot"]);
		});
	});

	describe("neod was down for long (M-2)", () => {
		test("an upgrade that may have run, after more than the upgrade and boot time: not put back (that would discard what the guest wrote since); held with the choices", async () => {
			const t = rig2({ overlay: { id: RUN_ID }, began: "yes", saved: true });
			const result = (await t.settle(
				run(SNAPSHOT, 3 * 60 * MIN + 11 * MIN),
			)) as PipelineResult;
			expect(t.log).toEqual([]);
			expect(result).toMatchObject({ outcome: "failed", level: "warn" });
			expect(result.hold).toContain("web-vm");
			expect(result.hold).toContain("loses the guest's writes");
			// keep the update: the merge by hand; go back: the saved definition
			expect(result.hold).toContain("blockcommit");
			expect(result.hold).toContain("pre.xml");
			// the run keeps its reference, so the saved state is not lost
			expect(result.safety).toBeUndefined();
		});

		test("the hold text fits the 500 characters of a hold with the longest VM name (40 characters, `ExistingMachineName`): the whole run id and the last sentence survive, and it says pre.xml does not restore UEFI/TPM state (m-C, m-G)", async () => {
			const name = "v".repeat(40);
			for (const ago of [3 * 60 * MIN + 11 * MIN, 400 * 24 * 60 * MIN]) {
				const t = rig2({
					overlay: { id: RUN_ID },
					began: "yes",
					saved: true,
					name,
				});
				const result = (await t.settle(run(SNAPSHOT, ago))) as PipelineResult;
				const hold = result.hold ?? "";
				expect(hold.length).toBeLessThanOrEqual(500);
				expect(hold).not.toContain("…");
				expect(hold).toContain(name);
				expect(hold).toContain(`auto-update/vm/${RUN_ID}/pre.xml`);
				expect(hold).toContain("blockcommit");
				expect(hold).toMatch(/UEFI\/TPM/);
				expect(hold.endsWith("Release the hold.")).toBe(true);
			}
		});

		test("the Keep choice says the VM has to be running for the blockcommit, and still fits with a 40-character name (m-G)", async () => {
			const name = "v".repeat(40);
			const t = rig2({
				overlay: { id: RUN_ID },
				began: "yes",
				saved: true,
				name,
			});
			const result = (await t.settle(
				run(SNAPSHOT, 400 * 24 * 60 * MIN),
			)) as PipelineResult;
			const hold = result.hold ?? "";
			expect(hold).toMatch(/Keep[^.]*VM running/);
			expect(hold).toContain(name);
			expect(hold.length).toBeLessThanOrEqual(500);
			expect(hold).not.toContain("…");
			expect(hold.endsWith("Release the hold.")).toBe(true);
		});

		test("a name too long for the text is left out of it, not the rest (m-C)", async () => {
			const t = rig2({
				overlay: { id: RUN_ID },
				began: "yes",
				saved: true,
				name: "v".repeat(200),
			});
			const result = (await t.settle(
				run(SNAPSHOT, 4 * 60 * MIN),
			)) as PipelineResult;
			const hold = result.hold ?? "";
			expect(hold.length).toBeLessThanOrEqual(500);
			expect(hold).not.toContain("…");
			expect(hold).toContain(`auto-update/vm/${RUN_ID}/pre.xml`);
			expect(hold.endsWith("Release the hold.")).toBe(true);
		});

		test("within that time it is still put back by itself", async () => {
			const t = rig2({ overlay: { id: RUN_ID }, began: "yes" });
			await t.settle(run(SNAPSHOT, 3 * 60 * MIN + 9 * MIN));
			await flush();
			expect(t.log).toEqual(["revert vm-snapshot"]);
		});

		test("a revert neod was in when it stopped (the layer is gone, the saved state is there) is finished whatever the age: the disk is already back, nothing more is discarded (m-B)", async () => {
			const t = rig2({ overlay: null, began: "yes", saved: true });
			expect(await t.settle(run(SNAPSHOT, 5 * 60 * MIN))).toBe("wait");
			await flush();
			expect(t.log).toEqual(["revert vm-snapshot"]);
			const result = (await t.settle(
				run(SNAPSHOT, 5 * 60 * MIN),
			)) as PipelineResult;
			expect(result).toMatchObject({ outcome: "reverted", safety: null });
		});

		test("a run whose merge is owed is merged whatever the downtime (merging loses nothing)", async () => {
			const t = rig2({ overlay: { id: RUN_ID } });
			await t.settle(run(MERGE, 9 * 24 * 60 * MIN));
			await flush();
			expect(t.log).toEqual(["release vm-snapshot"]);
		});
	});

	test("the VM sits on the overlay of another run, or on a layer that is not neod's alone: no revert, held", async () => {
		for (const overlay of [
			{ id: "aaaaaaaa-0000-4000-8000-000000000001" },
			{ id: null },
		]) {
			const t = rig2({ overlay, saved: true });
			const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
			expect(result).toMatchObject({ outcome: "failed", level: "warn" });
			expect(result.hold).toContain("not touched");
			expect(result.hold).toContain("blockcommit");
			expect(t.log).toEqual([]);
		}
	});

	test("nothing in place and nothing saved (the revert had finished, or the snapshot is gone): held, not reverted", async () => {
		const t = rig2({ overlay: null, saved: false });
		const result = (await t.settle(run(SNAPSHOT))) as PipelineResult;
		expect(result).toMatchObject({ outcome: "failed", level: "warn" });
		expect(result.hold).toContain("web-vm");
		expect(t.log).toEqual([]);
	});

	test("a run that had a backup as its copy is held, and the VM is not restored by itself", async () => {
		const t = rig2();
		const result = (await t.settle(
			run({ kind: "vm-backup", backupId: "b1" }),
		)) as PipelineResult;
		expect(result).toMatchObject({ outcome: "failed", level: "warn" });
		expect(result.hold).toContain("backup");
		expect(t.log).toEqual([]);
	});

	test("libvirt was not read yet (the machine list is empty because it is unknown): the run stays open, nothing is closed as interrupted, put back or merged (M-5)", async () => {
		for (const ref of [
			SNAPSHOT,
			MERGE,
			{ ...SNAPSHOT, merge: "untouched" as const },
		]) {
			const t = rig2({ machine: false, loaded: false });
			expect(await t.settle(run(ref))).toBe("wait");
			expect(t.log).toEqual([]);
		}
		// libvirt answers and the machine is not there: positively gone, the default
		expect(
			await rig2({ machine: false, loaded: true }).settle(run(SNAPSHOT)),
		).toBeNull();
	});

	test("no reference, another kind of reference or a vanished machine: the default (interrupted, no hold)", async () => {
		expect(await rig2().settle(run(null))).toBeNull();
		expect(await rig2({ machine: false }).settle(run(SNAPSHOT))).toBeNull();
		expect(
			await rig2({ machine: false }).settle(
				run({ kind: "vm-backup", backupId: "b1" }),
			),
		).toBeNull();
	});
});
