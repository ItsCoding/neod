import { chmod, mkdir, rm, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type HelperClient, headOf, type VmDriver } from "@neo/host";
import {
	type BackupManifest,
	type FirmwareReadResult,
	itemTag,
	machineItemId,
	NeoError,
} from "@neo/shared";
import { watchOverlay } from "../../backups/overlay-watch.js";
import { qcow2HeaderProblem } from "../../backups/qcow2-header.js";
import {
	backupFolder,
	backupTag,
	jobSetup,
	vmTag,
} from "../../backups/vm-restic.js";
import { streamDiskToRestic } from "../../backups/vm-stream.js";
import type { JobContext } from "../service.js";
import { GIB, MAX_DISK_GIB } from "./machine-create.js";
import type { VmBackupJobDeps, VmBackupParams } from "./vm-backup.js";
import {
	disksToBackUp,
	FIRMWARE_KEY_FILE,
	manifestMachine,
	poolDir,
	takeFirmwareKey,
	type VmBackupResult,
	writeBackupMeta,
} from "./vm-backup-meta.js";

// The stream route of the `vm.backup` job: every disk is read where it lies and goes straight into the restic repository, one
// snapshot each ("part"); a last small snapshot ("head") holds the manifest, the definition and the firmware files. A running
// machine gets a disk-only external snapshot first, so that the files that are read do not change, and the layers are merged back
// whatever happens. No disk is ever written to a local folder. A backup is the head: it is made only after every disk came
// through whole and the machine is back on its disks.

/** How often the room in the VM pool is looked at while a running machine's disks are read. */
const WATCH_MS = 15_000;
/** Free room that stays on top of what merging the layers needs. */
const FLOOR_BYTES = GIB;

const reason = (error: unknown): string =>
	error instanceof Error ? error.message : "unknown error";

/** The watchdog's refusal; how it ends is added once the merge is over. */
class PoolFull extends NeoError {
	constructor(free: number, overlay: number) {
		super(
			"CONFLICT",
			`The machine wrote ${(overlay / GIB).toFixed(1)} GiB while it was being backed up and the disk that holds the VM pool got too full (${(free / GIB).toFixed(1)} GiB free)`,
		);
	}
}

/**
 * A disk that names another file (a base image) would be kept without it, and a restore refuses such a disk: the header is looked
 * at before the disk is read, so that the backup says so instead of becoming one that cannot be restored.
 */
async function assertWholeDisk(
	vm: VmDriver,
	volume: string,
	target: string,
	machine: string,
): Promise<void> {
	const head = await headOf(vm, "neo-vms", volume);
	// A qcow2 file of no bytes is a disk a crash truncated (it always has a header): saving it as an empty disk would hide the
	// damage.
	if (head.length === 0)
		throw new NeoError(
			"CONFLICT",
			`The disk file of ${target} of ${machine} is empty (0 bytes). It looks damaged, so it is not backed up as an empty disk`,
		);
	const why = qcow2HeaderProblem(head, {
		maxVirtualBytes: MAX_DISK_GIB * GIB,
	});
	if (why)
		throw new NeoError(
			"CONFLICT",
			`The disk ${target} of ${machine} cannot be backed up this way: ${why}`,
		);
}

export async function runStreamBackup(
	ctx: JobContext<VmBackupParams>,
	deps: VmBackupJobDeps,
	/** The drivers of this server: the route is not offered on another box (the job kind says which box a backup works on). */
	{ vm, helper }: { vm: VmDriver; helper: HelperClient },
): Promise<VmBackupResult> {
	const p = ctx.params;
	if (!p.restic)
		throw new NeoError(
			"INVALID",
			"Disks are only read in place for a backup into the repository",
		);
	// the server never asks this of another box: it has no operations for it
	if (p.box && p.box !== "local")
		throw new NeoError(
			"INVALID",
			"Disks are only read in place on this server",
		);
	// the staging folder only ever holds the head: a few MiB
	const staging = join(
		p.stagingDir ?? process.env.NEO_STAGING_DIR ?? "/var/lib/neo/staging",
		ctx.id,
	);
	// stopped by the owner (the job) or by the watchdog
	const abort = new AbortController();
	const onCancel = () => abort.abort(ctx.signal.reason);
	ctx.signal.addEventListener("abort", onCancel, { once: true });
	if (ctx.signal.aborted) onCancel();
	try {
		ctx.step(0, "running");
		const setup = await jobSetup(p.restic, ctx, deps.resticDeps?.());
		const detail = await vm.get(p.machine);
		if (!detail) throw new NeoError("NOT_FOUND", `${p.machine} does not exist`);
		if (detail.id !== p.uuid)
			throw new NeoError("CONFLICT", `${p.machine} is a different machine now`);
		const { included, excluded } = disksToBackUp(p, detail);
		for (const disk of included)
			if (disk.pool !== "neo-vms" || disk.format !== "qcow2")
				throw new NeoError(
					"CONFLICT",
					`The disk ${disk.target} of ${p.machine} cannot be read in place (not a qcow2 image in neod's machine storage); try again`,
				);
		const running = detail.state !== "stopped";
		await mkdir(staging, { mode: 0o700, recursive: true });
		await chmod(staging, 0o700);
		// the definition on the disks themselves, taken before a layer is in front of them
		const domainXml = await vm.dumpXml(p.machine);
		ctx.step(0, "done");

		ctx.step(1, "running");
		let firmware: FirmwareReadResult | null = null;
		const needFirmware = detail.firmware !== "bios" || detail.tpm;
		const readFirmware = () =>
			helper.call("vm.firmware.read", { name: p.machine, uuid: p.uuid });
		const tags = [
			vmTag(p.uuid),
			backupTag(p.backupId),
			itemTag(machineItemId(p.uuid)),
		];
		const disks: BackupManifest["disks"] = [];
		const parts: string[] = [];

		/** Reads the disks one after the other; `volumeOf` names the file that holds still. */
		const readDisks = async (volumeOf: (target: string) => string) => {
			let index = 0;
			for (const disk of included) {
				abort.signal.throwIfAborted();
				const volume = volumeOf(disk.target);
				const share = 100 / included.length;
				const from = index * share;
				const label = `Reading ${disk.target}`;
				ctx.progress(from, label);
				await assertWholeDisk(vm, volume, disk.target, p.machine);
				const source = await vm.readVolume("neo-vms", volume, {
					signal: abort.signal,
				});
				const file = `${disk.target}.qcow2`;
				const sent = await streamDiskToRestic({
					setup: { ...setup, docker: ctx.host.docker },
					source,
					filename: file,
					tags: [...tags, "part:disk", `disk:${disk.target}`],
					signal: abort.signal,
					onBytes: (bytes) => {
						const percent = Math.min(100, (bytes / source.bytes) * 100);
						ctx.progress(
							from + (percent / 100) * share,
							`${label}, ${Math.floor(percent)} %`,
						);
					},
				});
				parts.push(sent.snapshotId);
				disks.push({
					target: disk.target,
					file,
					format: "qcow2",
					pool: "neo-vms",
					virtualSize: disk.capacityBytes,
					bytes: sent.bytes,
					sha256: sent.sha256,
					snapshot: sent.snapshotId,
				});
				// A copy of a disk the guest was writing to is not a backup.
				if (!running && (await vm.get(p.machine))?.state !== "stopped")
					throw new NeoError(
						"CONFLICT",
						`${p.machine} was started while its disk was copied; try again`,
					);
				index += 1;
			}
		};

		if (!running) {
			if (needFirmware) firmware = await readFirmware();
			await readDisks((target) => {
				const disk = included.find((d) => d.target === target);
				return disk?.volume as string;
			});
		} else {
			const targets = included.map((d) => d.target);
			const support = await vm.backupSnapshotSupport(p.machine, targets);
			if (!support.ok) throw new NeoError("CONFLICT", support.reason);
			abort.signal.throwIfAborted();
			let failure: unknown;
			let watch: { stop(): void } | null = null;
			try {
				const made = await vm.beginBackupSnapshot(p.machine, ctx.id, targets);
				// the point in time of the copy: the UEFI and TPM state is read at it
				if (needFirmware) firmware = await readFirmware();
				watch = watchOverlay({
					freeBytes:
						deps.watch?.freeBytes ??
						(() =>
							statfs((deps.poolDirOf ?? poolDir)("neo-vms")).then(
								(s) => s.bavail * s.bsize,
							)),
					overlayBytes: () => vm.backupOverlayBytes(p.machine, ctx.id),
					floorBytes: FLOOR_BYTES,
					everyMs: deps.watch?.everyMs ?? WATCH_MS,
					onLow: ({ free, overlay }) =>
						abort.abort(new PoolFull(free, overlay)),
					log: (line) => ctx.log(line),
				});
				await readDisks((target) => {
					const base = made.disks.find((d) => d.target === target)?.base;
					if (!base)
						throw new NeoError("INTERNAL", `No frozen file for ${target}`);
					return base;
				});
			} catch (error) {
				failure = error;
			}
			watch?.stop();
			// Whatever happened, also a snapshot whose answer never came: the machine goes back onto its disks. Not stopped by
			// a cancel: the job's stop time is long enough for it.
			let mergeFailure: unknown;
			try {
				await vm.endBackupSnapshot(p.machine, ctx.id);
			} catch (error) {
				mergeFailure = error;
				ctx.log(`the machine's disks could not be merged: ${reason(error)}`);
			}
			if (failure instanceof PoolFull)
				throw new NeoError(
					"CONFLICT",
					`${failure.message}; neod stopped the backup and ${mergeFailure ? "could not merge the machine's disks yet (it tries again within the hour)" : "merged the machine's disks again"}. Free up space, or back it up while it is shut down`,
				);
			if (failure) throw failure;
			if (mergeFailure)
				throw new NeoError(
					"UNAVAILABLE",
					`The backup was read, but merging the machine's disks failed: ${reason(mergeFailure)}. neod tries again within the hour`,
				);
		}
		ctx.signal.throwIfAborted();
		ctx.step(1, "done");

		ctx.step(2, "running");
		const key = p.encryptFirmware ? await takeFirmwareKey(ctx.dir ?? "") : null;
		const consistent = running ? "crash-consistent" : "stopped";
		const { manifest, extraBytes } = await writeBackupMeta({
			dir: staging,
			manifestBase: {
				v: 2,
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
			domainXml,
			log: (line) => ctx.log(line),
		});
		ctx.step(2, "done");

		ctx.step(3, "running");
		ctx.signal.throwIfAborted();
		ctx.progress(0, "Sending the backup to the repository");
		const head = await backupFolder(setup, staging, [...tags, "part:head"], {
			signal: ctx.signal,
		});
		ctx.step(3, "done");
		return {
			dir: "restic",
			snapshotId: head.snapshotId,
			parts,
			bytes: disks.reduce((sum, d) => sum + d.bytes, 0) + extraBytes,
			consistent,
			firmwareEncrypted: manifest.firmwareEncrypted,
		};
	} finally {
		ctx.signal.removeEventListener("abort", onCancel);
		await rm(staging, { recursive: true, force: true }).catch(() => {});
		await unlink(join(ctx.dir ?? "", FIRMWARE_KEY_FILE)).catch(() => {});
	}
}
