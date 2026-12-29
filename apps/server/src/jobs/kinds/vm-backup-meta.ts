import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { firmwareElsewhere, headOf, POOL_DIRS, type VmDriver } from "@neo/host";
import {
	type BackupManifest,
	type FirmwareReadResult,
	isVmDiskPool,
	type MachineDetail,
	NeoError,
	type PoolName,
	type VmPoolName,
	vmPoolDir,
} from "@neo/shared";
import { sealFirmware } from "../../backups/key.js";
import {
	MANIFEST_FILE,
	renderSums,
	SUMS_FILE,
	sha256File,
} from "../../backups/manifest.js";
import { qcow2HeaderProblem } from "../../backups/qcow2-header.js";
import { isStagedNvram } from "../../helper/firmware.js";
import { FIRMWARE_KEY_FILE } from "../files.js";
import { GIB, MAX_DISK_GIB } from "./machine-create.js";

// What both routes of the `vm.backup` job do alike: which disks are read, the UEFI and TPM state, the definition, the manifest
// and the checksums of the folder that goes to the share or into the repository.

/**
 * Why the file of a disk is not a backup of that disk when it is read on its own, or null. A disk that names another file (a
 * base image, a data file) would be kept without it, and a restore refuses such a disk: asked of the header before the route
 * is chosen (a running machine is then copied the old way) and again before the disk is read.
 */
export async function diskProblem(
	vm: Pick<VmDriver, "readVolume">,
	pool: VmPoolName,
	volume: string,
	target: string,
	machine: string,
): Promise<string | null> {
	const head = await headOf(vm, pool, volume);
	// A qcow2 file of no bytes is a disk a crash truncated (it always has a header): saving it as an empty disk would hide the
	// damage.
	if (head.length === 0)
		return `The disk file of ${target} of ${machine} is empty (0 bytes). It looks damaged, so it is not backed up as an empty disk`;
	const why = qcow2HeaderProblem(head, {
		maxVirtualBytes: MAX_DISK_GIB * GIB,
	});
	return why
		? `The disk ${target} of ${machine} cannot be backed up this way: ${why}`
		: null;
}

/** What the job reports; the server writes it into the backup's row. */
export type VmBackupResult = {
	/** The backup's folder on the share, or `restic`. */
	dir: string;
	/** The restic snapshot that holds the manifest (for the stream route: the head). */
	snapshotId?: string;
	/** Stream route: the restic snapshots of the disks. */
	parts?: string[];
	bytes: number;
	consistent: BackupManifest["consistent"];
	firmwareEncrypted: boolean;
};

/** The file a backup's firmware key is handed over in: written by the server into the job's directory, read once, deleted. */
export { FIRMWARE_KEY_FILE };

/** The directory of a pool that holds machine disks. */
export function poolDir(pool: PoolName): string {
	if (isVmDiskPool(pool)) return vmPoolDir(pool);
	const dir = (POOL_DIRS as Record<string, string | undefined>)[pool];
	if (!dir)
		throw new NeoError("INVALID", `No directory is known for the pool ${pool}`);
	return dir;
}

/** Reads the 32-byte key the server left in the job's directory, and removes the file at once. Waits a little for it. */
export async function takeFirmwareKey(
	dir: string,
	waitMs = 60_000,
): Promise<Buffer> {
	if (dir === "")
		throw new NeoError("INTERNAL", "The job has no directory for its key");
	const path = join(dir, FIRMWARE_KEY_FILE);
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			const text = await readFile(path, "utf8");
			await unlink(path).catch(() => {});
			const key = Buffer.from(text.trim(), "base64");
			if (key.length !== 32)
				throw new NeoError("INVALID", "The firmware key is not valid");
			return key;
		} catch (error) {
			if (error instanceof NeoError) throw error;
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (Date.now() > deadline)
				throw new NeoError(
					"UNAVAILABLE",
					"The key for the firmware files never arrived",
				);
			await new Promise((r) => setTimeout(r, 100));
		}
	}
}

/** Writes a file 0600 (explicit chmod: the share may squash and the umask is not a promise). */
async function put(path: string, data: Buffer | string): Promise<void> {
	await writeFile(path, data, { mode: 0o600 });
	await chmod(path, 0o600);
}

/** Why a disk of a machine cannot go into a backup, with what to do about it; null when it can. */
export function diskRefusal(
	machine: string,
	disk: MachineDetail["disks"][number],
): string | null {
	const name = `The disk ${disk.target} of ${machine}`;
	if (!isVmDiskPool(disk.pool) || !disk.volume) {
		const at = disk.path ? `lies at ${disk.path},` : "is";
		return `${name} cannot be backed up: it ${at} outside neod's machine storage. Bring it in with "Move disk" on the machine's Hardware tab, or leave this disk out of the backup.`;
	}
	return disk.readonly
		? `${name} is read-only and cannot be backed up; leave it out of the backup.`
		: null;
}

/** The disks a backup reads, and the ones the owner left out. */
export function disksToBackUp(
	p: { machine: string; excludeDisks: readonly string[] },
	detail: MachineDetail,
): {
	included: MachineDetail["disks"];
	excluded: BackupManifest["excluded"];
} {
	const included: MachineDetail["disks"] = [];
	const excluded: BackupManifest["excluded"] = [];
	for (const disk of detail.disks) {
		if (p.excludeDisks.includes(disk.target)) {
			excluded.push({
				target: disk.target,
				pool: disk.pool,
				virtualSize: disk.capacityBytes,
			});
			continue;
		}
		const refusal = diskRefusal(p.machine, disk);
		if (refusal) throw new NeoError("CONFLICT", refusal);
		included.push(disk);
	}
	if (included.length === 0)
		throw new NeoError(
			"INVALID",
			"Every disk is left out: there is nothing to back up",
		);
	return { included, excluded };
}

export const manifestMachine = (
	p: { uuid: string },
	detail: MachineDetail,
): BackupManifest["machine"] => ({
	uuid: p.uuid,
	name: detail.name,
	title: detail.title,
	preset: detail.preset,
	arch: detail.arch,
	firmware: detail.firmware,
	tpm: detail.tpm,
});

/**
 * Writes the firmware files (sealed when `key` is given), `domain.xml`, `manifest.json` and `SHA256SUMS` into `dir`. The
 * checksums cover the files of the folder only: a disk that is a snapshot of its own (`snapshot` in the manifest) is not one.
 * `extraBytes` is what the firmware files take.
 */
export async function writeBackupMeta(opts: {
	dir: string;
	manifestBase: Omit<
		BackupManifest,
		"nvram" | "tpm" | "domainXml" | "firmwareEncrypted"
	>;
	firmware: FirmwareReadResult | null;
	key: Buffer | null;
	backupId: string;
	domainXml: string;
	log: (line: string) => void;
}): Promise<{ manifest: BackupManifest; extraBytes: number }> {
	const { dir, manifestBase, firmware, key, backupId } = opts;
	const sealed = key !== null;
	let nvram: BackupManifest["nvram"] = null;
	let tpm: BackupManifest["tpm"] = null;
	let extraBytes = 0;
	const store = async (file: string, content: Buffer): Promise<string> => {
		const stored = key
			? Buffer.from(sealFirmware(key, backupId, file, content), "utf8")
			: content;
		await put(join(dir, file), stored);
		extraBytes += stored.length;
		return sha256File(join(dir, file));
	};
	if (firmware?.nvram) {
		const file = sealed ? "nvram.qcow2.enc" : "nvram.qcow2";
		nvram = {
			file,
			sha256: await store(file, Buffer.from(firmware.nvram, "base64")),
		};
	}
	if (firmware?.tpm && firmware.tpm.length > 0) {
		await mkdir(join(dir, "tpm"), { mode: 0o700 });
		await chmod(join(dir, "tpm"), 0o700);
		const files: NonNullable<BackupManifest["tpm"]>["files"] = [];
		for (const f of firmware.tpm) {
			const file = `tpm/${f.name}${sealed ? ".enc" : ""}`;
			files.push({
				name: f.name,
				file,
				sha256: await store(file, Buffer.from(f.data, "base64")),
			});
		}
		tpm = { files };
	}
	// (staged UEFI variables of a move are named there too; they are not of the TPM folder)
	const tpmSkipped = (firmware?.skipped ?? []).filter(
		(entry) => !isStagedNvram(entry, manifestBase.machine.uuid),
	);
	if (tpmSkipped.length > 0)
		opts.log(`not copied from the TPM directory: ${tpmSkipped.join(", ")}`);
	// The helper reads at libvirt's usual places only: state the definition keeps elsewhere is not in here. A remark, so it
	// never fails the backup.
	try {
		const elsewhere = firmwareElsewhere(opts.domainXml, [
			manifestBase.machine.name,
		]);
		if (elsewhere.length > 0) {
			const where = [...new Set(elsewhere.map((f) => f.text))].join(" and ");
			opts.log(
				`not in this backup: ${where}. neod does not reach that state, so a restore starts with a fresh one (docs/vm-backups.md)`,
			);
		}
	} catch {
		opts.log(
			"neod could not tell from the definition whether UEFI or TPM state is kept in another place",
		);
	}

	await put(join(dir, "domain.xml"), opts.domainXml);
	const domainSha = await sha256File(join(dir, "domain.xml"));
	const { excluded, keyFingerprint, ...head } = manifestBase;
	const manifest: BackupManifest = {
		...head,
		excluded,
		domainXml: { file: "domain.xml", sha256: domainSha },
		nvram,
		tpm,
		firmwareEncrypted: sealed && (nvram !== null || tpm !== null),
		keyFingerprint: sealed ? keyFingerprint : null,
	};
	await put(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
	const entries = [
		...manifest.disks
			.filter((d) => d.snapshot === undefined)
			.map((d) => ({ file: d.file, sha256: d.sha256 })),
		{ file: "domain.xml", sha256: domainSha },
		...(nvram ? [{ file: nvram.file, sha256: nvram.sha256 }] : []),
		...(tpm?.files.map((f) => ({ file: f.file, sha256: f.sha256 })) ?? []),
		{
			file: MANIFEST_FILE,
			sha256: await sha256File(join(dir, MANIFEST_FILE)),
		},
	];
	await put(join(dir, SUMS_FILE), renderSums(entries));
	return { manifest, extraBytes };
}
