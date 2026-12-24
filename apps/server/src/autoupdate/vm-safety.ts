import { randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { HelperClient, VmDriver } from "@neo/host";
import {
	type FirmwareFile,
	type FirmwareReadResult,
	type Machine,
	NeoError,
	type PowerAction,
	type SafetyRef,
} from "@neo/shared";
import {
	backupFirmwareKey,
	openFirmware,
	sealFirmware,
} from "../backups/key.js";
import type { WaitResult } from "../jobs/wait.js";

// The safety copy of a VM before an upgrade (spec 3.4). The method is the one AU0 verified on the NUC: a disk-only external
// snapshot (the libvirt side is `safetySnapshot` of the VM driver), plus a copy of the UEFI and TPM state that libvirt does
// not snapshot. The saved definition and the sealed firmware live in a folder of neo's own state, one per run, so a neo that
// restarts in the middle can still finish with a revert. Where the machine cannot have a snapshot, a full VM backup is the
// copy instead (a revert then restores it over the machine).

const LEFTOVER = "an earlier safety snapshot is still there";
const NAME_PREFIX = "neo-au-";
const RUN_ID = /^[a-z0-9][a-z0-9-]{7,63}$/;
const STOP_WAIT_MS = 2 * 60_000;
const STOP_POLL_MS = 1000;
const BACKUP_WAIT_MS = 3 * 3_600_000;
const NVRAM_FILE = "nvram.sealed";
/** Written when a revert has put the disk and the firmware back and only the start is left. */
const REVERTED = "reverted";
const TPM_DIR = "tpm";

export interface VmSafetyDeps {
	driver: Pick<
		VmDriver,
		| "safetySupport"
		| "safetySnapshot"
		| "revertSafetySnapshot"
		| "releaseSafetySnapshot"
		| "dumpXml"
	>;
	machines: {
		list(): Machine[];
		power(name: string, action: PowerAction, opId: string): Promise<void>;
		/** Takes the machine while its snapshot is made (a backup refuses meanwhile, and this refuses while a backup runs). */
		hold?(name: string, op: "snapshot"): Promise<() => void>;
	};
	/** The root helper: reads and writes the UEFI and TPM state (`vm.firmware.read`, `vm.firmware.write`). */
	helper: Pick<HelperClient, "call">;
	backups: {
		/** Whether the machine has a NAS target for its VM backups. */
		hasTarget(machine: Machine): boolean;
		/** Starts the VM backup an update takes first, with the machine's own target; it stays 30 days. */
		runBeforeUpdate(input: {
			name: string;
		}): Promise<{ backupId: string; jobId: string }>;
		/** Starts the restore of a backup over the (stopped) machine it was made from. */
		restoreOver(backupId: string, name: string): Promise<{ jobId: string }>;
	};
	/** neo's data key; without it the firmware state is not copied. */
	dataKey: Buffer | null;
	/** neo's state folder: the saved definition and the sealed firmware go to `<stateDir>/auto-update/vm/<runId>/`. */
	stateDir: string;
	wait: (
		jobId: string,
		timeoutMs: number,
		signal: AbortSignal,
	) => Promise<WaitResult>;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface VmSafety {
	/** "snapshot" when the driver supports it, "backup" when a backup target is set, else null with a reason. */
	method(
		machine: Machine,
	): Promise<{ method: "snapshot" | "backup" | null; reason: string | null }>;
	/** `note` is told what the copy does not cover (the UEFI and TPM state, without a data key). */
	take(
		machine: Machine,
		runId: string,
		signal: AbortSignal,
		note?: (text: string) => void,
	): Promise<SafetyRef>;
	/** Powers the machine off, puts the copy back, starts it. */
	revert(machine: Machine, ref: SafetyRef, signal: AbortSignal): Promise<void>;
	/**
	 * The upgrade is kept: merges the snapshot, or does nothing for a backup (the normal retention owns it). Only neo's own
	 * overlay of that run is merged; a machine with snapshots of the owner, or on another file, is refused (CONFLICT).
	 */
	release(machine: Machine, ref: SafetyRef): Promise<void>;
	/** Deletes the saved state of a run whose snapshot was never taken or is not needed (no layer is touched). */
	discard(ref: SafetyRef): Promise<void>;
	/**
	 * Whether the machine runs on a safety overlay now: the run it belongs to (`id`), or `id: null` when the disk is on top of
	 * neo's overlay or does not name a run (not something neo may merge on its own). `null`: no overlay.
	 */
	overlay(machine: Machine): Promise<{ id: string | null } | null>;
	/** Whether the saved state of this snapshot (the folder of its run: definition, firmware) is still on disk, so a revert can be finished. */
	hasSavedState(ref: SafetyRef): Promise<boolean>;
}

const needsFirmware = (m: Machine): boolean => m.firmware !== "bios" || m.tpm;

function runIdOf(ref: Extract<SafetyRef, { kind: "vm-snapshot" }>): string {
	const id = ref.name.startsWith(NAME_PREFIX)
		? ref.name.slice(NAME_PREFIX.length)
		: "";
	if (!RUN_ID.test(id))
		throw new NeoError("INVALID", "This is not a safety snapshot of neod");
	return id;
}

function checkRunId(runId: string): string {
	if (!RUN_ID.test(runId))
		throw new NeoError("INVALID", "The run id is not valid");
	return runId;
}

export function createVmSafety(d: VmSafetyDeps): VmSafety {
	const dirOf = (runId: string) => join(d.stateDir, "auto-update", "vm", runId);
	const live = (machine: Machine): Machine =>
		d.machines.list().find((m) => m.id === machine.id) ?? machine;

	async function put(path: string, data: Buffer | string): Promise<void> {
		await writeFile(path, data, { mode: 0o600 });
		await chmod(path, 0o600);
	}

	/** Saves what the helper read, sealed. Throws (and saves nothing) when something the machine has is missing: the copy is all of it or none. */
	async function saveFirmware(
		machine: Machine,
		runId: string,
		dir: string,
	): Promise<void> {
		const key = backupFirmwareKey(d.dataKey as Buffer, runId);
		const state: FirmwareReadResult = await d.helper.call("vm.firmware.read", {
			name: machine.name,
			uuid: machine.id,
		});
		// "all there" means what the machine has: a copy that misses its UEFI variables or its TPM state is not one, and a revert
		// must not claim it put them back
		if (machine.firmware !== "bios" && !state.nvram)
			throw new Error("the helper found no UEFI variables file to copy");
		if (machine.tpm && (!state.tpm || state.tpm.length === 0))
			throw new Error("the helper found no TPM state to copy");
		if (state.nvram)
			await put(
				join(dir, NVRAM_FILE),
				sealFirmware(
					key,
					runId,
					NVRAM_FILE,
					Buffer.from(state.nvram, "base64"),
				),
			);
		if (state.tpm && state.tpm.length > 0) {
			await mkdir(join(dir, TPM_DIR), { mode: 0o700 });
			await chmod(join(dir, TPM_DIR), 0o700);
			for (const f of state.tpm) {
				const file = `${TPM_DIR}/${f.name}.sealed`;
				await put(
					join(dir, file),
					sealFirmware(key, runId, file, Buffer.from(f.data, "base64")),
				);
			}
		}
	}

	/** The firmware files of a run, opened; null when none were saved. */
	async function loadFirmware(
		runId: string,
		dir: string,
	): Promise<{ nvram?: string; tpm?: FirmwareFile[] } | null> {
		if (!d.dataKey) return null;
		const key = backupFirmwareKey(d.dataKey, runId);
		const out: { nvram?: string; tpm?: FirmwareFile[] } = {};
		try {
			out.nvram = openFirmware(
				key,
				runId,
				NVRAM_FILE,
				await readFile(join(dir, NVRAM_FILE), "utf8"),
			).toString("base64");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const names = await readdir(join(dir, TPM_DIR)).catch(() => [] as string[]);
		const tpm: FirmwareFile[] = [];
		for (const file of names.sort()) {
			if (!file.endsWith(".sealed")) continue;
			const rel = `${TPM_DIR}/${file}`;
			tpm.push({
				name: file.slice(0, -".sealed".length),
				data: openFirmware(
					key,
					runId,
					rel,
					await readFile(join(dir, rel), "utf8"),
				).toString("base64"),
			});
		}
		if (tpm.length > 0) out.tpm = tpm;
		return out.nvram !== undefined || out.tpm !== undefined ? out : null;
	}

	async function powerOff(
		machine: Machine,
		signal: AbortSignal,
	): Promise<void> {
		if (live(machine).state !== "stopped")
			await d.machines.power(machine.name, "forceOff", randomUUID());
		const deadline = Date.now() + STOP_WAIT_MS;
		while (live(machine).state !== "stopped") {
			if (signal.aborted || Date.now() > deadline)
				throw new NeoError(
					"UNAVAILABLE",
					`${machine.name} did not stop for the revert`,
				);
			await d.sleep(STOP_POLL_MS, signal);
		}
	}

	return {
		async method(machine) {
			const support = await d.driver.safetySupport(machine.name);
			if (support.ok) return { method: "snapshot", reason: null };
			// not a machine that cannot have one: an earlier run left its snapshot, and it must be cleaned up first
			if (support.leftover) return { method: null, reason: LEFTOVER };
			if (d.backups.hasTarget(machine))
				return { method: "backup", reason: null };
			return {
				method: null,
				reason: `No safety copy possible: set a backup target for this machine (${support.reason})`,
			};
		},

		async take(machine, runIdIn, signal, note) {
			const runId = checkRunId(runIdIn);
			const support = await d.driver.safetySupport(machine.name);
			if (!support.ok) {
				if (support.leftover) throw new NeoError("CONFLICT", LEFTOVER);
				if (!d.backups.hasTarget(machine))
					throw new NeoError(
						"CONFLICT",
						`No safety copy possible: set a backup target for this machine (${support.reason})`,
					);
				const started = await d.backups.runBeforeUpdate({
					name: machine.name,
				});
				const state = await d.wait(started.jobId, BACKUP_WAIT_MS, signal);
				if (state !== "succeeded")
					throw new NeoError(
						"UNAVAILABLE",
						`The backup of ${machine.name} before the update ${state === "timeout" ? "did not finish in time" : "did not succeed"}`,
					);
				return { kind: "vm-backup", backupId: started.backupId };
			}

			const dir = dirOf(runId);
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await chmod(dir, 0o700);
			const first = await (async () => {
				let release: (() => void) | undefined;
				try {
					release = await d.machines.hold?.(machine.name, "snapshot");
					// the definition is on disk before the snapshot exists: a neo that dies after it can still revert
					const xml = await d.driver.dumpXml(machine.name);
					await put(join(dir, "pre.xml"), xml);
					return {
						xml,
						made: await d.driver.safetySnapshot(machine.name, runId),
					};
				} catch (error) {
					await rm(dir, { recursive: true, force: true });
					throw error;
				} finally {
					release?.();
				}
			})();
			// the driver read the definition under its own check, right before the snapshot: that one is what a revert defines.
			// (The snapshot exists now: a file that cannot be rewritten leaves the first read, it never undoes the snapshot.)
			if (first.made.savedXml !== first.xml)
				await put(join(dir, "pre.xml"), first.made.savedXml).catch(
					() => undefined,
				);
			// the firmware is read right after the snapshot, so it is the state of that moment (give or take a boot variable)
			let firmware = true;
			if (needsFirmware(machine)) {
				firmware = false;
				if (d.dataKey) {
					try {
						await saveFirmware(machine, runId, dir);
						firmware = true;
					} catch (error) {
						note?.(
							`UEFI and TPM state not saved: ${error instanceof Error ? error.message : "the helper failed"}`.slice(
								0,
								200,
							),
						);
						// what was written of it is not a copy
						await rm(join(dir, NVRAM_FILE), { force: true });
						await rm(join(dir, TPM_DIR), { recursive: true, force: true });
					}
				} else note?.("UEFI and TPM state not saved");
			}
			return { kind: "vm-snapshot", name: `${NAME_PREFIX}${runId}`, firmware };
		},

		async revert(machine, ref, signal) {
			if (ref.kind === "vm-backup") {
				await powerOff(machine, signal);
				const started = await d.backups.restoreOver(ref.backupId, machine.name);
				const state = await d.wait(started.jobId, BACKUP_WAIT_MS, signal);
				if (state !== "succeeded")
					throw new NeoError(
						"UNAVAILABLE",
						`Restoring the backup of ${machine.name} ${state === "timeout" ? "did not finish in time" : "did not succeed"}`,
					);
				await d.machines.power(machine.name, "start", randomUUID());
				return;
			}
			if (ref.kind !== "vm-snapshot")
				throw new NeoError("INVALID", "This copy cannot be reverted");
			const runId = runIdOf(ref);
			const dir = dirOf(runId);
			// A revert that neo's restart cut off after the disk and the firmware were back only has the start left; it is marked
			// before the start, so that a call that follows never puts the older firmware over a machine that has run since.
			const done = await stat(join(dir, REVERTED)).then(
				() => true,
				() => false,
			);
			if (!done) {
				let savedXml: string;
				try {
					savedXml = await readFile(join(dir, "pre.xml"), "utf8");
				} catch {
					throw new NeoError(
						"NOT_FOUND",
						"The saved definition of the safety snapshot is gone",
					);
				}
				await powerOff(machine, signal);
				await d.driver.revertSafetySnapshot(machine.name, runId, savedXml);
				const firmware = ref.firmware ? await loadFirmware(runId, dir) : null;
				if (firmware) {
					const args = {
						name: machine.name,
						uuid: machine.id,
						...(firmware.nvram !== undefined ? { nvram: firmware.nvram } : {}),
						...(firmware.tpm ? { tpm: firmware.tpm } : {}),
					};
					try {
						await d.helper.call("vm.firmware.write", {
							...args,
							step: "stage",
						});
					} catch (error) {
						await d.helper
							.call("vm.firmware.write", {
								name: machine.name,
								uuid: machine.id,
								step: "revert",
							})
							.catch(() => undefined);
						throw error;
					}
					// a commit that fails half way leaves its files for a revert (the helper no longer undoes it itself): put back
					await d.helper
						.call("vm.firmware.write", {
							name: machine.name,
							uuid: machine.id,
							step: "commit",
						})
						.catch(async (error: unknown) => {
							await d.helper
								.call("vm.firmware.write", {
									name: machine.name,
									uuid: machine.id,
									step: "revert",
								})
								.catch(() => undefined);
							throw error;
						});
				}
				await put(join(dir, REVERTED), "1");
			}
			if (live(machine).state === "stopped")
				await d.machines.power(machine.name, "start", randomUUID());
			await rm(dir, { recursive: true, force: true });
		},

		async hasSavedState(ref) {
			if (ref.kind !== "vm-snapshot") return false;
			return stat(dirOf(runIdOf(ref))).then(
				(s) => s.isDirectory(),
				() => false,
			);
		},

		async release(machine, ref) {
			if (ref.kind !== "vm-snapshot") return;
			const runId = runIdOf(ref);
			await d.driver.releaseSafetySnapshot(machine.name, runId);
			await rm(dirOf(runId), { recursive: true, force: true });
		},

		async discard(ref) {
			if (ref.kind !== "vm-snapshot") return;
			await rm(dirOf(runIdOf(ref)), { recursive: true, force: true });
		},

		async overlay(machine) {
			const support = await d.driver.safetySupport(machine.name);
			if (support.ok || !support.leftover) return null;
			return { id: support.leftoverId ?? null };
		},
	};
}
