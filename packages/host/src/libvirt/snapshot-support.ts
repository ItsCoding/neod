import {
	isVmDiskPool,
	type MachineState,
	type Snapshot,
	type SnapshotSupport,
} from "@neo/shared";
import type { ParsedDomain } from "./parse.js";

const BITLOCKER_WARNING =
	"After rolling back, Windows may ask for the BitLocker recovery key.";
const EXTERNAL_WARNING =
	"External snapshots do not include the UEFI variables or the TPM state.";
/** The Hardware tab's label of the switch that adds or removes the channel (2c.3). */
const CLIPBOARD_SWITCH = "Share clipboard with the console";
const NONE_REASON = "Snapshots need qcow2 disks";
const MIXED_REASON =
	"This machine has internal and external snapshots; delete one kind before taking another snapshot";
const SAFETY_REASON =
	"Auto-update's safety snapshot of this machine is in place; wait until it is merged before taking a snapshot";
const BACKUP_REASON =
	"A backup is reading this machine's disks (or neod has not merged its working layer yet); wait until it is done before taking a snapshot";
const RAW_NVRAM_REASON =
	"This machine's UEFI variables are stored raw; live snapshots are not possible";

/**
 * What snapshots a machine can have (L8, L9). The strategy is per machine and never mixed: the snapshots it already
 * has decide; with none, `internal` when every writable disk is qcow2, else `external` when every writable disk is a
 * file in the machine pool (raw imports). A live internal snapshot also needs qcow2 UEFI variables (or BIOS) and,
 * with a TPM, the owner's switch `NEO_TPM_LIVE_SNAPSHOTS=1`; it always carries the RAM. A live external snapshot
 * saves the RAM only when the owner asks for it (`memoryOptional`), and neither kind can save the RAM of a machine
 * with a clipboard channel (QEMU cannot migrate that device); a disk-only external snapshot still works for it.
 */
export function snapshotSupport(
	domain: ParsedDomain,
	_state: MachineState,
	caps: { tpmLiveSnapshots: boolean },
	existing: ReadonlyArray<Pick<Snapshot, "kind">>,
): SnapshotSupport {
	const warnings = domain.tpm ? [BITLOCKER_WARNING] : [];
	const writable = domain.disks.filter((d) => !d.readonly);
	const hasInternal = existing.some((s) => s.kind === "internal");
	const hasExternal = existing.some((s) => s.kind === "external");
	const refuse = (reason: string): SnapshotSupport => ({
		strategy: "none",
		offline: { allowed: false, reason },
		live: { allowed: false, reason, includesMemory: true },
		warnings,
	});
	// auto-update's overlay is merged into the base later; a snapshot taken on top of it would be lost with it
	if (writable.some((d) => d.volume?.includes(".neo-au-")))
		return refuse(SAFETY_REASON);
	// the same for the working layer of a backup: it is merged away too
	if (writable.some((d) => d.volume?.includes(".neo-bk-")))
		return refuse(BACKUP_REASON);
	if (hasInternal && hasExternal) return refuse(MIXED_REASON);

	const qcow2 = writable.every((d) => d.format === "qcow2");
	const fileBacked =
		writable.length > 0 &&
		writable.every((d) => isVmDiskPool(d.pool) && d.volume !== null);
	const strategy: "internal" | "external" | null = hasExternal
		? "external"
		: hasInternal
			? "internal"
			: qcow2
				? "internal"
				: fileBacked
					? "external"
					: null;
	if (strategy === null) return refuse(NONE_REASON);
	if (strategy === "internal" && !qcow2) return refuse(NONE_REASON);
	if (strategy === "external" && !fileBacked) return refuse(NONE_REASON);

	const tpmRefused =
		domain.tpm && !caps.tpmLiveSnapshots
			? `Machines with a TPM are snapshotted while shut down (the TPM state in live snapshots is not verified yet). Shut down ${domain.name} to take a snapshot.`
			: null;
	const vdagentReason = `The clipboard channel of ${domain.name} stops QEMU from saving its running state. Shut down ${domain.name} to take a snapshot, or turn off "${CLIPBOARD_SWITCH}" under Hardware and restart it.`;

	if (strategy === "external") {
		const live: SnapshotSupport["live"] = tpmRefused
			? { allowed: false, reason: tpmRefused, includesMemory: true }
			: domain.vdagent
				? {
						allowed: true,
						reason: null,
						// QEMU: "The vdagent chardev doesn't yet support migration": the disk is saved, the RAM cannot be.
						includesMemory: false,
					}
				: {
						allowed: true,
						reason: null,
						includesMemory: true,
						memoryOptional: true,
					};
		return {
			strategy: "external",
			offline: { allowed: true, reason: null },
			live,
			warnings: [
				...warnings,
				EXTERNAL_WARNING,
				...(domain.vdagent && !tpmRefused
					? [
							`The clipboard channel of ${domain.name} stops QEMU from saving its memory, so a snapshot of the running machine keeps the disk only. Turn off "${CLIPBOARD_SWITCH}" under Hardware and restart the machine to include the memory.`,
						]
					: []),
			],
		};
	}

	let live: SnapshotSupport["live"] = {
		allowed: true,
		reason: null,
		includesMemory: true,
	};
	if (domain.firmware !== "bios" && domain.nvramFormat !== "qcow2")
		live = { allowed: false, reason: RAW_NVRAM_REASON, includesMemory: true };
	else if (domain.vdagent)
		// QEMU: "cannot migrate domain: The vdagent chardev doesn't yet support migration" (found by the 2a.23 e2e).
		live = { allowed: false, reason: vdagentReason, includesMemory: true };
	else if (tpmRefused)
		live = { allowed: false, reason: tpmRefused, includesMemory: true };
	return {
		strategy: "internal",
		offline: { allowed: true, reason: null },
		live,
		warnings,
	};
}
