import {
	chmod,
	mkdir,
	rename,
	rm,
	stat,
	statfs,
	unlink,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { backupVolumeName, POOL_DIRS } from "@neo/host";
import {
	type BackupConsistency,
	BackupId,
	type BackupManifest,
	DiskTarget,
	DomainName,
	EpochMs,
	type FirmwareReadResult,
	isVmDiskPool,
	itemTag,
	MachineUuid,
	machineItemId,
	NeoError,
	NormalisedAbsolutePath,
	type PoolName,
} from "@neo/shared";
import { z } from "zod";
import type { ResticSetup } from "../../backups/docker/restic.js";
import { backupDirName, partialDirName } from "../../backups/layout.js";
import {
	MANIFEST_FILE,
	renderSums,
	SUMS_FILE,
	sha256File,
} from "../../backups/manifest.js";
import {
	backupFolder,
	backupTag,
	jobSetup,
	ResticRepoParams,
	type VmResticJobDeps,
	vmTag,
} from "../../backups/vm-restic.js";
import { defineJob, type JobContext } from "../service.js";
import {
	type AwayWait,
	boxesOf,
	helperOfJob,
	JobBox,
	undoNeeds,
	vmOfJob,
	whileAway,
} from "./on-box.js";
import {
	disksToBackUp,
	FIRMWARE_KEY_FILE,
	manifestMachine,
	poolDir,
	takeFirmwareKey,
	type VmBackupResult,
	writeBackupMeta,
} from "./vm-backup-meta.js";
import { runStreamBackup } from "./vm-backup-stream.js";

export { FIRMWARE_KEY_FILE, poolDir, takeFirmwareKey };

export const VmBackupParams = z.object({
	machine: DomainName,
	uuid: MachineUuid,
	/**
	 * The box the machine is on (absent: this server). Its disks are copied there (a running machine through a scratch volume of that
	 * box, named by this job's id) and streamed here; the firmware state is read from that box's helper.
	 */
	box: JobBox,
	backupId: BackupId,
	kind: z.enum(["manual", "scheduled"]),
	/** The machine's folder on the share, made and confined by the server: `/mnt/neo/<mount>/<folder>/<machine dir>`. Absent for a backup into the restic repository. */
	machineDir: NormalisedAbsolutePath.optional(),
	/**
	 * The restic repository of the Docker backups: the backup is written into a staging folder of this job and handed to restic
	 * as one snapshot (tags `vm:<uuid>`, `backup:<id>`); neo writes nothing to the share. The password is the vault's.
	 */
	restic: ResticRepoParams.optional(),
	/** Where the job keeps its staging folder in the restic case (`NEO_STAGING_DIR`, default `/var/lib/neo/staging`). */
	stagingDir: NormalisedAbsolutePath.optional(),
	excludeDisks: z.array(DiskTarget).max(32).default([]),
	encryptFirmware: z.boolean(),
	/** First 16 hex of the data key's hash, written into the manifest; the key itself arrives in a file (see above). */
	keyFingerprint: z
		.string()
		.regex(/^[0-9a-f]{16}$/)
		.nullable(),
	/** The instant of the backup; names the folder. */
	createdAt: EpochMs,
	neoVersion: z.string().max(64).default("unknown"),
	/**
	 * `copy`: every disk is copied (into the pool for a running machine, then into a staging folder). `stream`: the disks are read
	 * in place into the repository (`vm-backup-stream.ts`). The server chooses; a job queued before there was a choice copies.
	 */
	route: z.enum(["copy", "stream"]).default("copy"),
	/** Stream route: how much the machine may write meanwhile that the server reserved room for. */
	budgetBytes: z.number().int().nonnegative().optional(),
	/** What the owner calls the box of `box`, for the job's words. */
	boxName: z.string().max(200).optional(),
});
export type VmBackupParams = z.infer<typeof VmBackupParams>;

const sparseExt = (format: "qcow2" | "raw") => format;

/** Less room than this after a failed move means the move filled the disk. */
const FULL_BYTES = 64 * 2 ** 20;

const freeOn = (dir: string): Promise<number> =>
	statfs(dir).then((s) => s.bavail * s.bsize);

/**
 * libvirt's `vol-download` answers every failure of the stream with "cannot receive data from volume <name>", also when
 * the write into the destination failed because the disk is full (a first backup of a 130 GB disk ended like this after
 * 52 minutes). When that is the message, look at the room in the destination and say so; otherwise keep the message and
 * say that it carries no cause.
 */
export async function explainMove(
	error: unknown,
	dir: string,
	file: string,
	/** Where the backup is written, for the advice ("on this host", "on the NAS share"). */
	where: string,
	freeBytes: (dir: string) => Promise<number> = freeOn,
): Promise<unknown> {
	if (
		!(error instanceof NeoError) ||
		!/cannot receive data from volume/i.test(error.message)
	)
		return error;
	let free: number | null = null;
	let timer: NodeJS.Timeout | undefined;
	try {
		// A share that hangs must not hold the report back.
		free = await Promise.race([
			freeBytes(dir),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("timeout")), 5_000);
			}),
		]);
	} catch {
		free = null;
	} finally {
		clearTimeout(timer);
	}
	if (free !== null && free < FULL_BYTES)
		return new NeoError(
			"CONFLICT",
			`The disk is full: ${error.message}. Moving the copy of ${file} filled it up (${(free / 2 ** 20).toFixed(1)} MB free where the backup is written). Free up space ${where} and try again`,
		);
	return new NeoError(
		error.code,
		`${error.message}. libvirt gives no reason for this; its log (journalctl -u virtqemud -u virtstoraged) may have one`,
	);
}

export interface VmBackupJobDeps {
	poolDirOf?: (pool: PoolName) => string;
	/** Room in a folder after a failed move (default: `statfs`); tests give a fixed number. */
	freeBytes?: (dir: string) => Promise<number>;
	/** The restic side (cache folder): only read when a backup goes into the repository. The password is a file of the job. */
	resticDeps?: () => VmResticJobDeps;
	/** How long the removal of a scratch copy on another box waits for the box to come back (a seam: tests make it short). */
	awayWait?: AwayWait;
	/** The stream route's look at the room in the VM pool while it reads (a seam: tests make it quick and full). */
	watch?: { everyMs?: number; freeBytes?: () => Promise<number> };
	/** A machine on another box: how long, and how often, a refusal that passes is asked again (a seam). */
	busyWait?: { maxMs: number; pollMs: number };
	/** A machine on another box: without a renewal for this long the reading stops (a seam). */
	lostMs?: number;
}

/**
 * Backs up one machine to a folder on a share (4.3a). Writes into `.partial-<job>/`, renames it to `<yyyymmdd-hhmmss>`
 * when everything is in place and verified by its own checksums; any failure removes the partial folder and the pool
 * scratch copy. A running machine is copied from libvirt's point-in-time copy (`backupDisk`), a stopped one from its
 * volume. The UEFI and TPM state is read by the helper right after the copy point of the first disk.
 */
export function createVmBackupJob(deps: VmBackupJobDeps = {}) {
	const dirOf = deps.poolDirOf ?? poolDir;
	return defineJob({
		kind: "vm.backup",
		params: VmBackupParams,
		steps: () => ["Prepare", "Copy the disks", "UEFI and TPM state", "Finish"],
		target: (p) => p.machine,
		offline: true,
		// a cancel of the stream route still has to merge what the machine wrote meanwhile into its disks: that can be many GiB
		stopTimeoutSec: 900,
		// ... and a virsh that switches or merges disks must not be cut off by the cancel: libvirtd would go on without it
		signalMainOnly: (p) => p.route === "stream",
		readWritePaths: (p) => (p.machineDir ? [p.machineDir] : []),
		boxes: (p) => boxesOf(p),
		// a stopped backup merges the disks back, or removes its scratch copy, through libvirt
		stopAfter: (p) => undoNeeds(p),
		async run(ctx: JobContext<VmBackupParams>): Promise<VmBackupResult> {
			const p = ctx.params;
			const vm = vmOfJob(ctx.host, p.box);
			const helper = helperOfJob(ctx.host, p.box);
			if (p.route === "stream")
				return runStreamBackup(ctx, deps, { vm, helper });
			if (!p.restic && !p.machineDir)
				throw new NeoError("INVALID", "The backup has no folder to go to");
			// A folder backup is written next to its final name on the share; a restic backup into a staging folder of this job.
			const partial = p.restic
				? join(
						p.stagingDir ??
							process.env.NEO_STAGING_DIR ??
							"/var/lib/neo/staging",
						ctx.id,
					)
				: join(p.machineDir as string, partialDirName(ctx.id));
			const finalDir = join(
				p.machineDir ?? partial,
				backupDirName(p.createdAt),
			);
			let scratch: { pool: PoolName; volume: string } | null = null;
			/** Scratch copies of finished disks that could not be removed yet (tried again at the end). */
			const stuck: { pool: PoolName; volume: string }[] = [];
			// The repository password (a file the server left in the job's folder, read now: a missing one fails before the copy).
			let sender: ResticSetup | null = null;
			// The scratch copy of a machine on another box is removed there, also after a connection that broke: the job's connection
			// reconnects by itself, so the removal waits for the box for a while. What it cannot remove then is found by the job's id
			// in its name when the box is next there (`BackupService.sweepScratch`).
			const dropScratch = (pool: PoolName, volume: string): Promise<void> =>
				p.box
					? whileAway(() => vm.deleteVolume(pool, volume), deps.awayWait)
					: vm.deleteVolume(pool, volume);
			const stopped = async (): Promise<boolean> =>
				(await vm.get(p.machine))?.state === "stopped";
			const move = (pool: PoolName, volume: string, file: string) =>
				vm
					.downloadVolume(pool, volume, join(partial, file))
					.catch(async (error) => {
						throw await explainMove(
							error,
							partial,
							file,
							p.restic
								? "on this host (neod's staging folder)"
								: "on the NAS share the backup is written to",
							deps.freeBytes,
						);
					});
			try {
				ctx.step(0, "running");
				if (p.restic)
					sender = await jobSetup(p.restic, ctx, deps.resticDeps?.());
				const detail = await vm.get(p.machine);
				if (!detail)
					throw new NeoError("NOT_FOUND", `${p.machine} does not exist`);
				if (detail.id !== p.uuid)
					throw new NeoError(
						"CONFLICT",
						`${p.machine} is a different machine now`,
					);
				const running = detail.state !== "stopped";
				// What the label says is what happened: it follows the freeze backupDisk reports, disk by disk (below).
				// Today libvirt's backup-begin cannot quiesce (backupDisk ignores `quiesce` and reports false), so a running
				// machine is `crash-consistent`; `agent-frozen` returns with the snapshot route.
				let consistent: BackupConsistency = "stopped";
				let frozen = true;

				const { included, excluded } = disksToBackUp(p, detail);

				await mkdir(partial, { mode: 0o700, recursive: true });
				await chmod(partial, 0o700);
				ctx.step(0, "done");

				// ---- the disks (and, right after the copy point of the first one, the firmware state) ----
				ctx.step(1, "running");
				let firmware: FirmwareReadResult | null = null;
				const readFirmware = async () =>
					helper.call("vm.firmware.read", {
						name: p.machine,
						uuid: p.uuid,
					});
				const needFirmware = detail.firmware !== "bios" || detail.tpm;
				const disks: BackupManifest["disks"] = [];
				let index = 0;
				for (const disk of included) {
					ctx.signal.throwIfAborted();
					const pool = disk.pool as PoolName;
					const volume = disk.volume as string;
					const format: "qcow2" | "raw" = running
						? "qcow2"
						: disk.format === "raw"
							? "raw"
							: "qcow2";
					const file = `${disk.target}.${sparseExt(format)}`;
					const label = `Copying ${disk.target}`;
					const from = (index / included.length) * 100;
					const share = 100 / included.length;
					ctx.progress(from, label);
					if (running) {
						// The scratch copy is known by its name before the call that makes it (the job's id and the disk): an answer that is
						// lost after the box made it still ends with the copy removed, as far as the box can be reached.
						scratch = { pool, volume: backupVolumeName(ctx.id, disk.target) };
						const made = await vm.backupDisk(p.machine, disk.target, {
							id: ctx.id,
							quiesce: true,
							scratchDir: dirOf(pool),
							signal: ctx.signal,
							// The copy point of the first disk: the UEFI and TPM state is read at that moment.
							onBegun: async () => {
								if (index === 0 && needFirmware)
									firmware = await readFirmware();
							},
							onProgress: (percent) =>
								ctx.progress(
									from + (percent / 100) * share * 0.5,
									`${label}, ${Math.floor(percent)} %`,
								),
						});
						scratch = { pool, volume: basename(made.file) };
						frozen = frozen && made.quiesced;
						ctx.progress(
							from + share * 0.5,
							`${label}: moving it to the share`,
						);
						await move(pool, scratch.volume, file);
						const gone = scratch;
						scratch = null;
						// The copy is complete and checked: a scratch copy that cannot be removed now does not fail the backup. It is tried
						// again at the end, and what stays is found by the job's id in its name (`BackupService.sweepScratch`).
						await dropScratch(gone.pool, gone.volume).catch((error) => {
							stuck.push(gone);
							ctx.log(
								`the scratch copy ${gone.volume} could not be removed yet: ${error instanceof Error ? error.message : "?"}`,
							);
						});
					} else {
						if (index === 0 && needFirmware) firmware = await readFirmware();
						await move(pool, volume, file);
						// A copy of a disk the guest was writing to is not a backup.
						if (!(await stopped()))
							throw new NeoError(
								"CONFLICT",
								`${p.machine} was started while its disk was copied; try again`,
							);
					}
					await chmod(join(partial, file), 0o600);
					const bytes = (await stat(join(partial, file))).size;
					// A qcow2 disk file of no bytes is a disk a crash truncated (a qcow2 file always has a header): saving it as an
					// empty disk would hide the damage, and a restore would make a machine that cannot start.
					if (bytes === 0 && format === "qcow2")
						throw new NeoError(
							"CONFLICT",
							`The disk file of ${disk.target} of ${p.machine} is empty (0 bytes). It looks damaged, so it is not backed up as an empty disk`,
						);
					ctx.progress(from + share * 0.9, `${label}: checking the copy`);
					const sha256 = await sha256File(join(partial, file), ctx.signal);
					disks.push({
						target: disk.target,
						file,
						format,
						pool,
						virtualSize: disk.capacityBytes,
						bytes,
						sha256,
					});
					index += 1;
				}
				if (running)
					consistent =
						included.length > 1
							? "per-disk"
							: frozen
								? "agent-frozen"
								: "crash-consistent";
				ctx.step(1, "done");

				// ---- firmware state, definition, manifest, checksums ----
				ctx.step(2, "running");
				const key = p.encryptFirmware
					? await takeFirmwareKey(ctx.dir ?? "")
					: null;
				const xml = await vm.dumpXml(p.machine);
				const { manifest, extraBytes: extra } = await writeBackupMeta({
					dir: partial,
					manifestBase: {
						v: 1,
						machine: manifestMachine(p, detail),
						createdAt: p.createdAt,
						neoVersion: p.neoVersion,
						consistent,
						disks,
						excluded,
						keyFingerprint: p.keyFingerprint,
					},
					firmware,
					key,
					backupId: p.backupId,
					domainXml: xml,
					log: (line) => ctx.log(line),
				});
				ctx.step(2, "done");

				// ---- send it, or rename it into place ----
				ctx.step(3, "running");
				ctx.signal.throwIfAborted();
				const total = disks.reduce((sum, d) => sum + d.bytes, 0) + extra;
				if (p.restic) {
					// The staging folder becomes one snapshot of the repository; it is removed below, whatever happens.
					ctx.progress(0, "Sending the backup to the repository");
					const made = await backupFolder(
						sender as NonNullable<typeof sender>,
						partial,
						[
							vmTag(p.uuid),
							backupTag(p.backupId),
							itemTag(machineItemId(p.uuid)),
						],
						{
							signal: ctx.signal,
							onPercent: (percent) =>
								ctx.progress(
									percent,
									`Sending the backup to the repository, ${Math.floor(percent)} %`,
								),
						},
					);
					ctx.step(3, "done");
					return {
						dir: "restic",
						snapshotId: made.snapshotId,
						bytes: total,
						consistent,
						firmwareEncrypted: manifest.firmwareEncrypted,
					};
				}
				// Nothing is replaced: a second backup in one second is refused rather than merged.
				if (
					await stat(finalDir).then(
						() => true,
						() => false,
					)
				)
					throw new NeoError(
						"CONFLICT",
						"A backup of this machine at this second already exists",
					);
				await rename(partial, finalDir);
				ctx.step(3, "done");
				return {
					dir: basename(finalDir),
					bytes: total,
					consistent,
					firmwareEncrypted: manifest.firmwareEncrypted,
				};
			} finally {
				// Whatever happened: the pool copy goes, and a partial folder does not stay on the share.
				if (scratch)
					await dropScratch(scratch.pool, scratch.volume).catch(() => {});
				for (const left of stuck)
					await dropScratch(left.pool, left.volume).catch(() => {});
				await rm(partial, { recursive: true, force: true }).catch(() => {});
				await unlink(join(ctx.dir ?? "", FIRMWARE_KEY_FILE)).catch(() => {});
			}
		},
	});
}

export const vmBackupJob = createVmBackupJob();
