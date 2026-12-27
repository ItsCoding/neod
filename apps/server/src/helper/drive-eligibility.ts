import type { Drive, DriveUse } from "@neo/shared";

// Which drives neo may change (spec 2 and 5 of docs/superpowers/specs/2026-12-15-backups-overview-disk-design.md): a removable drive
// or an internal disk that nothing uses. Pure, so `disk.drives` (read only, D1) and the operations that change a drive (D2: mount,
// format, partition) judge a drive by the same rule: D2 reads the drives again at the time of the operation, builds the facts
// again and calls `eligibility` again; it never trusts an answer the page got earlier. The rule is a deny list that fails closed:
// anything it does not understand locks the drive.

/** What the helper knows about the host besides the drive itself. All lists hold device paths of whole drives (`/dev/sda`). */
export interface DriveFacts {
	/** False when the root file system is not on a block device that lsblk lists (a container, a network root): no drive is then known to be free of the system. */
	systemKnown: boolean;
	/** Drives holding `/`, `/boot`, `/boot/efi`, `/usr`, `/var` or `/etc`, followed through partitions, LVM, LUKS and RAID. */
	systemDisks: readonly string[];
	/** Drives under neo's own data (`/var/lib/neo`, the encrypted state volume). */
	stateDisks: readonly string[];
	/** Drives under the folder of the machines' disks. */
	poolDisks: readonly string[];
	/** Drives something else holds (a device-mapper or bcache device the helper has no name for). */
	heldDisks: readonly string[];
	/** Libvirt's files could not be read: any drive may be a machine's. */
	machineDisksUnknown?: boolean;
	/** The loop-device test aid is on (the root-owned file `/etc/neo/drives-allow-loop` exists). Never set on a real install. */
	allowLoop?: boolean;
	/** The old system disk, kept as the way back (`/etc/neo/system-move.json`); `keptReason` is the sentence. Matched by serial and table id. */
	keptDisks?: readonly string[];
	keptReason?: string;
	/** The disk a system move writes to, or that holds a newer copy of the system; `moveTargetReason` is the sentence. */
	moveTargetDisks?: readonly string[];
	moveTargetReason?: string;
	/** The record of a system move exists but cannot be read: no internal drive may be changed. */
	moveRecordBroken?: boolean;
	/** How far an in-place encryption of the system disk is (0 to 100); set only while it runs or is paused. */
	encryptingPercent?: number | null;
	/** The pass failed and is tried again: the reason says so. */
	encryptingFailed?: boolean;
}

const LOOP_PATH = /^\/dev\/loop\d+$/;

export const NO_FACTS: DriveFacts = {
	systemKnown: true,
	systemDisks: [],
	stateDisks: [],
	poolDisks: [],
	heldDisks: [],
};

/** The part of a drive `eligibility` reads. */
export type DriveForEligibility = Pick<
	Drive,
	"path" | "sizeBytes" | "readOnly" | "removable" | "partitions" | "use"
>;

export interface Eligibility {
	changeable: boolean;
	/** A sentence for the owner; null when the drive is changeable. */
	lockedReason: string | null;
}

const locked = (reason: string): Eligibility => ({
	changeable: false,
	lockedReason: reason,
});

/** What a member of a pool is called, by the file system `lsblk` shows on it. */
const POOL_NAMES: ReadonlyMap<string, string> = new Map([
	["zfs_member", "A ZFS disk, alone or part of a pool."],
	["ceph_bluestore", "A disk of a Ceph cluster."],
	["bcache", "A bcache disk."],
	["drbd", "A DRBD disk."],
	["bcachefs", "A bcachefs disk, alone or part of a pool."],
	["stratis", "A Stratis disk."],
]);

/** Why a member of a pool is locked. neod erases none of them: that is done where the pool is known. */
function poolReason(drive: DriveForEligibility): string {
	const types = drive.partitions.map((p) => p.fsType ?? "");
	const name =
		types.map((t) => POOL_NAMES.get(t)).find((n) => n !== undefined) ??
		(types.includes("btrfs")
			? "A disk of a btrfs file system over several disks."
			: "Part of a pool that spans disks.");
	return `${name} Clear it elsewhere first, then neod can use it.`;
}

/** Every use on the drive itself and on its partitions, each once. */
export function usesOf(drive: DriveForEligibility): Set<DriveUse> {
	const uses = new Set<DriveUse>(drive.use);
	for (const partition of drive.partitions)
		for (const use of partition.use) uses.add(use);
	return uses;
}

/** The first mount point of the drive (the shortest path first, so `/srv` is named before `/srv/data`). */
function firstMountpoint(drive: DriveForEligibility): string | null {
	const all = drive.partitions.flatMap((p) => p.mountpoints);
	all.sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
	return all[0] ?? null;
}

export function eligibility(
	drive: DriveForEligibility,
	facts: DriveFacts,
): Eligibility {
	const uses = usesOf(drive);
	if (drive.sizeBytes <= 0) return locked("There is no medium in this drive");
	if (uses.has("system") || facts.systemDisks.includes(drive.path))
		return locked(
			uses.has("encrypting") && facts.encryptingPercent != null
				? facts.encryptingFailed
					? `Encryption stopped at ${facts.encryptingPercent} %`
					: `Being encrypted: ${facts.encryptingPercent} %`
				: "Holds the system",
		);
	if (uses.has("neo-state") || facts.stateDisks.includes(drive.path))
		return locked("Holds neod's own data");
	if (uses.has("vm-pool") || facts.poolDisks.includes(drive.path))
		return locked("Holds the disks of the machines");
	// A system move (install/tools/system-move/): the way back and the new disk are not for Format, whatever else is on them.
	if (uses.has("old-system") || facts.keptDisks?.includes(drive.path))
		return locked(facts.keptReason || "The old system disk: the way back");
	if (uses.has("move-target") || facts.moveTargetDisks?.includes(drive.path))
		return locked(
			facts.moveTargetReason || "Being prepared as the new system disk",
		);
	if (facts.moveRecordBroken && !drive.removable)
		return locked(
			"The record of the system move cannot be read (/etc/neo/system-move.json)",
		);
	if (uses.has("data-disk")) return locked("A data disk of neod");
	if (uses.has("machine-disk"))
		return locked("A virtual machine uses this disk");
	if (facts.machineDisksUnknown)
		return locked("neod cannot tell which disks the virtual machines use");
	const mountpoint = firstMountpoint(drive);
	if (mountpoint !== null)
		return locked(`A partition is mounted at ${mountpoint}`);
	if (uses.has("mounted") || uses.has("nas"))
		return locked("A partition of it is mounted");
	if (uses.has("swap")) return locked("A partition is used as swap");
	if (uses.has("lvm")) return locked("Part of an LVM volume group");
	if (uses.has("raid")) return locked("Part of a RAID array");
	if (uses.has("pool")) return locked(poolReason(drive));
	if (uses.has("luks")) return locked("An encrypted volume of it is open");
	if (facts.heldDisks.includes(drive.path))
		return locked("Another device uses this drive");
	// Nothing above applies, but the root file system is on no drive that is listed (a container, a network root): this drive
	// could be the one it lives on, so it is not offered. The reasons above come first because they say more.
	// (The test aid of D2, the root-owned file `drives-allow-loop`, frees a loop device of this: a loop device is never the system.)
	if (
		!facts.systemKnown &&
		!(facts.allowLoop === true && LOOP_PATH.test(drive.path))
	)
		return locked("neod cannot tell which drive holds the system");
	if (drive.readOnly) return locked("The drive is write protected");
	// A removable drive, or an internal disk that no partition of uses: both reach here only when nothing above applies.
	return { changeable: true, lockedReason: null };
}
