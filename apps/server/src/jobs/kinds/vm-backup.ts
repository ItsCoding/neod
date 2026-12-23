import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	statfs,
	unlink,
	writeFile,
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
import { sealFirmware } from "../../backups/key.js";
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
import { isStagedNvram } from "../../helper/firmware.js";
import { defineJob, type JobContext } from "../service.js";
import {
	type AwayWait,
	boxesOf,
	helperOfJob,
	JobBox,
	vmOfJob,
	whileAway,
} from "./on-box.js";

/** The file a backup's firmware key is handed over in: written by the server into the job's directory, read once, deleted. */
export const FIRMWARE_KEY_FILE = "firmware.key";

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
});
export type VmBackupParams = z.infer<typeof VmBackupParams>;

/** The directory of a pool that holds machine disks. */
export function poolDir(pool: PoolName): string {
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

/** Writes a file 0600 (explicit chmod: the share may squash and the umask is not a promise). */
async function put(path: string, data: Buffer | string): Promise<void> {
	await writeFile(path, data, { mode: 0o600 });
	await chmod(path, 0o600);
}

/**
 * Backs up one machine to a folder on a share (4.3a). Writes into `.partial-<job>/`, renames it to `<yyyymmdd-hhmmss>`
 * when everything is in place and verified by its own checksums; any failure removes the partial folder and the pool
 * scratch copy. A running machine is copied from libvirt's point-in-time copy (`backupDisk`), a stopped one from its
 * volume. The UEFI and TPM state is read by the helper right after the copy point of the first disk.
 */
export function createVmBackupJob(
	deps: {
		poolDirOf?: (pool: PoolName) => string;
		/** Room in a folder after a failed move (default: `statfs`); tests give a fixed number. */
		freeBytes?: (dir: string) => Promise<number>;
		/** The restic side (cache folder): only read when a backup goes into the repository. The password is a file of the job. */
		resticDeps?: () => VmResticJobDeps;
		/** How long the removal of a scratch copy on another box waits for the box to come back (a seam: tests make it short). */
		awayWait?: AwayWait;
	} = {},
) {
	const dirOf = deps.poolDirOf ?? poolDir;
	return defineJob({
		kind: "vm.backup",
		params: VmBackupParams,
		steps: () => ["Prepare", "Copy the disks", "UEFI and TPM state", "Finish"],
		target: (p) => p.machine,
		offline: true,
		stopTimeoutSec: 180,
		readWritePaths: (p) => (p.machineDir ? [p.machineDir] : []),
		boxes: (p) => boxesOf(p),
		async run(ctx: JobContext<VmBackupParams>) {
			const p = ctx.params;
			const vm = vmOfJob(ctx.host, p.box);
			const helper = helperOfJob(ctx.host, p.box);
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

				const included: typeof detail.disks = [];
				const excluded: BackupManifest["excluded"] = [];
				for (const disk of detail.disks) {
					if (p.excludeDisks.includes(disk.target as never)) {
						excluded.push({
							target: disk.target,
							pool: disk.pool,
							virtualSize: disk.capacityBytes,
						});
						continue;
					}
					if (disk.readonly || !isVmDiskPool(disk.pool) || !disk.volume)
						throw new NeoError(
							"CONFLICT",
							`The disk ${disk.target} of ${p.machine} is not in neod's machine storage; leave it out of the backup`,
						);
					included.push(disk);
				}
				if (included.length === 0)
					throw new NeoError(
						"INVALID",
						"Every disk is left out: there is nothing to back up",
					);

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

				// ---- firmware state ----
				ctx.step(2, "running");
				const sealed = p.encryptFirmware;
				const key = sealed ? await takeFirmwareKey(ctx.dir ?? "") : null;
				let nvram: BackupManifest["nvram"] = null;
				let tpm: BackupManifest["tpm"] = null;
				let extra = 0;
				const store = async (
					file: string,
					content: Buffer,
				): Promise<string> => {
					const stored = key
						? Buffer.from(sealFirmware(key, p.backupId, file, content), "utf8")
						: content;
					await put(join(partial, file), stored);
					extra += stored.length;
					return sha256File(join(partial, file));
				};
				if (firmware?.nvram) {
					const file = sealed ? "nvram.qcow2.enc" : "nvram.qcow2";
					nvram = {
						file: file as "nvram.qcow2" | "nvram.qcow2.enc",
						sha256: await store(
							sealed ? "nvram.qcow2.enc" : "nvram.qcow2",
							Buffer.from(firmware.nvram, "base64"),
						),
					};
				}
				if (firmware?.tpm && firmware.tpm.length > 0) {
					await mkdir(join(partial, "tpm"), { mode: 0o700 });
					await chmod(join(partial, "tpm"), 0o700);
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
					(entry) => !isStagedNvram(entry, p.uuid),
				);
				if (tpmSkipped.length > 0)
					ctx.log(
						`not copied from the TPM directory: ${tpmSkipped.join(", ")}`,
					);
				ctx.step(2, "done");

				// ---- definition, manifest, checksums, rename ----
				ctx.step(3, "running");
				const xml = await vm.dumpXml(p.machine);
				await put(join(partial, "domain.xml"), xml);
				const domainSha = await sha256File(join(partial, "domain.xml"));
				const manifest: BackupManifest = {
					v: 1,
					machine: {
						uuid: p.uuid,
						name: detail.name,
						title: detail.title,
						preset: detail.preset,
						arch: detail.arch,
						firmware: detail.firmware,
						tpm: detail.tpm,
					},
					createdAt: p.createdAt,
					neoVersion: p.neoVersion,
					consistent,
					disks,
					excluded,
					domainXml: { file: "domain.xml", sha256: domainSha },
					nvram,
					tpm,
					firmwareEncrypted: sealed && (nvram !== null || tpm !== null),
					keyFingerprint: sealed ? p.keyFingerprint : null,
				};
				await put(
					join(partial, MANIFEST_FILE),
					`${JSON.stringify(manifest, null, 2)}\n`,
				);
				const entries = [
					...disks.map((d) => ({ file: d.file, sha256: d.sha256 })),
					{ file: "domain.xml", sha256: domainSha },
					...(nvram ? [{ file: nvram.file, sha256: nvram.sha256 }] : []),
					...(tpm?.files.map((f) => ({ file: f.file, sha256: f.sha256 })) ??
						[]),
					{
						file: MANIFEST_FILE,
						sha256: await sha256File(join(partial, MANIFEST_FILE)),
					},
				];
				await put(join(partial, SUMS_FILE), renderSums(entries));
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
