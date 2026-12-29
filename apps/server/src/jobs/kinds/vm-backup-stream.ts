import { chmod, mkdir, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { HelperClient, VmDriver } from "@neo/host";
import {
	type BackupManifest,
	type FirmwareReadResult,
	isVmDiskPool,
	itemTag,
	machineItemId,
	NeoError,
	type VmPoolName,
} from "@neo/shared";
import {
	backupFolder,
	backupTag,
	jobSetup,
	vmTag,
} from "../../backups/vm-restic.js";
import { STALL_MS, streamDiskToRestic } from "../../backups/vm-stream.js";
import { poolsOf } from "../../machines/places.js";
import type { JobContext } from "../service.js";
import type { VmBackupJobDeps, VmBackupParams } from "./vm-backup.js";
import {
	type BackupLayer,
	boxLayer,
	LayerGone,
	localLayer,
	PoolFull,
} from "./vm-backup-layer.js";
import {
	diskProblem,
	disksToBackUp,
	FIRMWARE_KEY_FILE,
	manifestMachine,
	takeFirmwareKey,
	type VmBackupResult,
	writeBackupMeta,
} from "./vm-backup-meta.js";

// The stream route of the `vm.backup` job: every disk is read where it lies and goes straight into the restic repository, one
// snapshot each ("part"); a last small snapshot ("head") holds the manifest, the definition and the firmware files. A running
// machine gets a disk-only external snapshot first, so that the files that are read do not change, and the layers are merged back
// whatever happens. No disk is ever written to a local folder. A backup is the head: it is made only after every disk came
// through whole and the machine is back on its disks. The machine may be on another box: its drivers are then that box's, the
// repository and its password stay here, and the layer is kept by a unit of that box (`vm-backup-layer.ts`).

export async function runStreamBackup(
	ctx: JobContext<VmBackupParams>,
	deps: VmBackupJobDeps,
	/** The drivers of the box the machine is on. */
	{ vm, helper }: { vm: VmDriver; helper: HelperClient },
): Promise<VmBackupResult> {
	const p = ctx.params;
	if (!p.restic)
		throw new NeoError(
			"INVALID",
			"Disks are only read in place for a backup into the repository",
		);
	const boxed = p.box !== undefined && p.box !== "local";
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
			if (!isVmDiskPool(disk.pool) || disk.format !== "qcow2")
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
				const pool = disk.pool as VmPoolName;
				const share = 100 / included.length;
				const from = index * share;
				const label = `Reading ${disk.target}`;
				ctx.progress(from, label);
				const problem = await diskProblem(
					vm,
					pool,
					volume,
					disk.target,
					p.machine,
				);
				if (problem) throw new NeoError("CONFLICT", problem);
				const source = await vm.readVolume(pool, volume, {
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
					pool,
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
			// on another box a unit there keeps the layer; here the job does it itself
			const layer: BackupLayer = boxed
				? boxLayer(ctx, deps, vm, abort.signal)
				: localLayer(ctx, deps, vm, () => poolsOf(included));
			let failure: unknown;
			let watch: { stop(): void } | null = null;
			try {
				const made = await layer.begin(targets);
				// the point in time of the copy: the UEFI and TPM state is read at it
				if (needFirmware) firmware = await readFirmware();
				watch = layer.watch(abort);
				await readDisks((target) => {
					const base = made.find((d) => d.target === target)?.base;
					if (!base)
						throw new NeoError("INTERNAL", `No frozen file for ${target}`);
					return base;
				});
			} catch (error) {
				// what the watch stopped fails with words of its own (a read that was cut, restic's start): its reason is the one
				const why: unknown = abort.signal.reason;
				failure =
					why instanceof PoolFull || why instanceof LayerGone ? why : error;
			}
			watch?.stop();
			// merges, whatever happened, and returns only when what was read can be kept (the head below is the backup)
			await layer.end(targets, failure);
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
		// a few MiB: one that takes this long is a NAS that went away, and the job would hold the machine for ever
		const late = AbortSignal.timeout(STALL_MS);
		const head = await backupFolder(setup, staging, [...tags, "part:head"], {
			signal: AbortSignal.any([ctx.signal, late]),
		}).catch((error: unknown) => {
			if (!late.aborted) throw error;
			throw new NeoError(
				"UNAVAILABLE",
				"The repository did not take the backup's last snapshot within 15 minutes (is the NAS still there?)",
			);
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
