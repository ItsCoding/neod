import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import {
	auditRestoredDomain,
	editDomain,
	NVRAM_DIR,
	parseDomainXml,
	rawXmlProblem,
	type VmDriver,
	withFreedMemory,
} from "@neo/host";
import {
	BackupId,
	type BackupManifest,
	DiskTarget,
	DomainName,
	type FirmwareFile,
	type FirmwareFingerprint,
	isSeedName,
	isVmDiskPool,
	MachineUuid,
	NeoError,
	NormalisedAbsolutePath,
	PoolName,
} from "@neo/shared";
import { z } from "zod";
import type { StreamSetup } from "../../backups/browse/stream.js";
import { openFirmware } from "../../backups/key.js";
import {
	copyHashed,
	readChecked,
	verifyBackupDir,
} from "../../backups/manifest.js";
import { qcow2HeaderProblem } from "../../backups/qcow2-header.js";
import {
	jobSetup,
	ResticRepoParams,
	restoreSnapshot,
	SNAPSHOT_ID,
	type VmResticJobDeps,
} from "../../backups/vm-restic.js";
import { streamDiskFromRestic } from "../../backups/vm-stream.js";
import { identitySeed, quietSeed } from "../../images/seed.js";
import { putSeed, seedImage, seedOf } from "../../images/seed-volumes.js";
import { keepFirmware, keptText } from "../../machines/firmware-kept.js";
import {
	dropFirmwarePending,
	fingerprintAfter,
	fingerprintOf,
	writeFirmwarePending,
} from "../firmware-pending.js";
import { writeOldDisksNote } from "../old-disks.js";
import { defineJob, type JobContext } from "../service.js";
import {
	assertSelfContained,
	defaultRunTool,
	GIB,
	INFO_LIMITS,
	MAX_DISK_GIB,
	parseInfo,
	type RunTool,
} from "./machine-create.js";
import {
	type AwayWait,
	boxesOf,
	goneIsDone,
	helperOfJob,
	JobBox,
	leftoverNotes,
	undoNeeds,
	vmOfJob,
	whileAway,
} from "./on-box.js";
import { poolDir, takeFirmwareKey } from "./vm-backup.js";

export const VmRestoreParams = z.object({
	backupId: BackupId,
	/** The backup's folder, proven by the server to be inside the share (a backup that is a folder; absent for a snapshot). */
	dir: NormalisedAbsolutePath.optional(),
	/** A backup that is a snapshot of the restic repository: where it is, and which snapshot (the password is the vault's). */
	restic: ResticRepoParams.optional(),
	snapshotId: z.string().regex(SNAPSHOT_ID).optional(),
	mode: z.enum(["new", "overwrite"]),
	/** New: the name of the machine to make. Overwrite: the existing machine's name. */
	name: DomainName,
	/** New: a fresh uuid. Overwrite: the existing machine's uuid. */
	uuid: MachineUuid,
	/**
	 * The box the machine is made on (new) or lives on (overwrite); absent: this server. The disks are uploaded into that box's pools and
	 * its helper takes the UEFI and TPM state. A machine is only ever replaced on the box it is on.
	 */
	box: JobBox,
	startAfter: z.boolean().default(false),
	firmware: z.enum(["restore", "fresh"]).default("restore"),
	/** Overwrite: keep the replaced disks in the pool (the safety copy) instead of deleting them. */
	keepOldDisks: z.boolean().default(false),
	diskPool: z.record(DiskTarget, PoolName).default({}),
	/** New: the machine gets an identity of its own at its first start. */
	ownIdentity: z.boolean().optional(),
	/** New: the instance id its cloud-init knows, for the CD that keeps it (`images/seed.ts`). */
	seedInstance: MachineUuid.optional(),
	/** Where the job keeps its copy of a disk while it is checked and uploaded; the staging folder of neo when left out. */
	stagingDir: NormalisedAbsolutePath.optional(),
});
export type VmRestoreParams = z.infer<typeof VmRestoreParams>;

/** What a restore did about the first start of its new machine: the job's result says it, `FirstStarts` follows it. */
export const RestoredFirstStart = z.object({
	/** It gets an identity of its own; else it is the machine of the backup again. */
	own: z.boolean(),
	instance: MachineUuid,
	/** The machine of the backup. */
	source: z.string(),
	windows: z.boolean(),
	/** False when its CD could not be put into its drive: `FirstStarts` does it later. */
	cd: z.boolean(),
});
export type RestoredFirstStart = z.infer<typeof RestoredFirstStart>;

/** `52:54:00:xx:xx:xx`: unicast, locally administered, the prefix libvirt itself uses. */
export function newMac(random: () => Buffer = () => randomBytes(3)): string {
	const b = random();
	return `52:54:00:${[...b].map((x) => x.toString(16).padStart(2, "0")).join(":")}`;
}

/** The firmware files of a backup in memory, opened (and decrypted) before anything is touched. */
async function loadFirmware(
	dir: string,
	manifest: BackupManifest,
	backupId: string,
	keyDir: string,
): Promise<{ nvram: string | null; tpm: FirmwareFile[] }> {
	const sealed = manifest.firmwareEncrypted;
	const key = sealed ? await takeFirmwareKey(keyDir) : null;
	const open = async (file: string, sha256: string): Promise<Buffer> => {
		// Read once and checked against the hash of the verified manifest: the folder may have changed since.
		const raw = await readChecked(join(dir, file), sha256);
		if (!key) return raw;
		try {
			return openFirmware(key, backupId, file, raw.toString("utf8"));
		} catch {
			throw new NeoError(
				"CONFLICT",
				"This backup's UEFI and TPM state was encrypted with another neod key; restore the key file or its recovery code, or restore with a fresh TPM",
			);
		}
	};
	const nvram = manifest.nvram
		? (await open(manifest.nvram.file, manifest.nvram.sha256)).toString(
				"base64",
			)
		: null;
	const tpm: FirmwareFile[] = [];
	for (const f of manifest.tpm?.files ?? [])
		tpm.push({
			name: f.name,
			data: (await open(f.file, f.sha256)).toString("base64"),
		});
	return { nvram, tpm };
}

/**
 * The staged copy of a disk image must be one file that is what the manifest says: libvirt and QEMU follow every file
 * a qcow2 header names (a backing file, an external data file) and give it to the guest, and the header is backup
 * content. Same check as for an imported image (`assertSelfContained`, `qemu-img info` reads the header only, under
 * the job's limits and without the vault key, the database or the network), plus the format of the manifest and a
 * sane virtual size.
 */
async function assertRestorable(
	describe: (file: string) => Promise<string>,
	signal: AbortSignal,
	file: string,
	disk: { target: string; format: "qcow2" | "raw" },
	/** What the image is, for the message, and the largest virtual size it may claim. */
	of: { what: string; maxBytes: number } = {
		what: `The disk ${disk.target}`,
		maxBytes: MAX_DISK_GIB * GIB,
	},
): Promise<void> {
	const refuse = (why: string): NeoError =>
		new NeoError(
			"INVALID",
			`${of.what} of this backup cannot be restored: ${why}`,
		);
	let described: unknown;
	try {
		described = parseInfo(await describe(file));
	} catch {
		signal.throwIfAborted();
		throw refuse(`it is not a readable ${disk.format} image`);
	}
	try {
		assertSelfContained(described, disk.format, file);
	} catch (error) {
		if (error instanceof NeoError)
			throw refuse(error.message.replace(/^That image cannot be used: /, ""));
		throw error;
	}
	const virtual = Number(
		(described as Record<string, unknown>)["virtual-size"],
	);
	if (!Number.isSafeInteger(virtual) || virtual < 1)
		throw refuse("it has no usable size");
	if (virtual > of.maxBytes)
		throw refuse("it claims a size that is larger than allowed");
}

/**
 * A streamed disk goes from the repository straight into its new volume: no copy of it is made here. Its header is checked
 * before the first byte is written (`qemu-img` cannot look at a stream), and its size and SHA-256 are compared with the
 * manifest before the restore goes on. Whichever end fails stops the other.
 */
async function streamDiskInto(opts: {
	vm: VmDriver;
	setup: StreamSetup;
	pool: string;
	volume: string;
	disk: BackupManifest["disks"][number] & { snapshot: string };
	signal: AbortSignal;
	onBytes: (bytes: number) => void;
}): Promise<void> {
	const { disk, vm } = opts;
	const mismatch = new NeoError(
		"INVALID",
		`The disk ${disk.file} in the repository does not match its manifest; nothing was restored`,
	);
	const stop = new AbortController();
	const signal = AbortSignal.any([opts.signal, stop.signal]);
	// What the volume is written from ends with the last byte of the manifest's size, not with the dump: a box that has every byte
	// answers then and drops its source. The dump writes into `sink`, which counts and passes on.
	const source = new PassThrough();
	source.on("error", () => {});
	let got = 0;
	const sink = new Writable({
		write(chunk: Buffer, _encoding, done) {
			got += chunk.length;
			if (got > disk.bytes) return done(mismatch);
			const room = source.write(chunk);
			if (got === disk.bytes) source.end();
			if (room || got === disk.bytes) done();
			else source.once("drain", () => done());
		},
		final(done) {
			done(got < disk.bytes ? mismatch : null);
		},
	});
	sink.on("error", () => {});
	let first: unknown;
	const failed = (error: unknown) => {
		first ??= error;
		stop.abort(error);
		sink.destroy();
		source.destroy();
	};
	let writing: Promise<void> | undefined;
	const dumped = await streamDiskFromRestic({
		setup: opts.setup,
		snapshotId: disk.snapshot,
		filename: disk.file,
		sink,
		signal,
		onBytes: opts.onBytes,
		inspect: (head) => {
			const why = qcow2HeaderProblem(head, {
				maxVirtualBytes: MAX_DISK_GIB * GIB,
			});
			if (why)
				throw new NeoError(
					"INVALID",
					`The disk ${disk.target} of this backup cannot be restored: ${why}`,
				);
			// the volume is only written to from here on
			writing = vm
				.writeVolume(opts.pool as never, opts.volume, disk.bytes, source, {
					signal,
				})
				.catch(failed);
		},
	}).catch(failed);
	await writing;
	opts.signal.throwIfAborted();
	if (first !== undefined) throw first;
	if (dumped?.sha256 !== disk.sha256) throw mismatch;
}

/** An answer of a box that is away (the connection broke: the call may or may not have been done). */
const isAway = (error: unknown): boolean =>
	error instanceof NeoError && error.code === "UNAVAILABLE";

/** The network bridges a definition's adapters name (the definition has been audited and re-written by neod already). */
function bridgesOf(xml: string): string[] {
	return [...xml.matchAll(/<source\s+bridge=(['"])([^'"]{1,40})\1/g)].map(
		(m) => m[2] as string,
	);
}

const QCOW2_MAGIC = Buffer.from([0x51, 0x46, 0x49, 0xfb]);
/** A UEFI variable store is a few hundred KiB; anything claiming more than this is not one. */
const NVRAM_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Restores a backup (4.3c) as a new machine or over the machine it came from. Order matters, and nothing is lost before
 * the new state is in place: the backup is verified and its firmware opened first; new volumes are written under new
 * names; the firmware is staged; the definition is switched; the firmware is committed; only then are the old disks
 * given up. Any failure before that undoes what was done and leaves the old machine as it was.
 */
export function createVmRestoreJob(
	deps: {
		poolDirOf?: (pool: string) => string;
		/** `qemu-img` for the image check (a seam: tests need no qemu). */
		runTool?: RunTool;
		/** Where the job keeps the copy of a disk it checks and uploads. */
		stagingRoot?: string;
		/** The restic side (cache folder): only read when a snapshot is restored. The password is a file of the job. */
		resticDeps?: () => VmResticJobDeps;
		/** How long an undo or a question to a box that is away waits for it to come back (a seam for tests). */
		awayWait?: AwayWait;
	} = {},
) {
	const dirOf = deps.poolDirOf ?? ((p: string) => poolDir(p as never));
	const runTool = deps.runTool ?? defaultRunTool;
	/** The restore itself, from a folder that holds the backup's files (a folder on the share, or a snapshot restored to staging). */
	const restoreFrom = async (
		ctx: JobContext<VmRestoreParams>,
		dir: string,
		/** For a snapshot of the repository: where streamed disks are read from. */
		setup?: StreamSetup,
	) => {
		{
			const p = ctx.params;
			const vm = vmOfJob(ctx.host, p.box);
			const helper = helperOfJob(ctx.host, p.box);
			const onBox = boxesOf(p).length > 0;
			// What this job makes on another box is written down before the call that makes it (see `leftoverNotes`): after a broken
			// connection the server removes it when the box is back, as long as it is provably this job's.
			const left = leftoverNotes(ctx, p.box);
			const overwrite = p.mode === "overwrite";
			const warnings: string[] = [];
			/** Old disks that stay, with why: the server remembers them (`BackupService.recordOldDisks`) and says so until they are gone. */
			const leftDisks: { pool: string; volume: string; why: string }[] = [];

			// ---- 1. verify, open the firmware, check the pools: nothing is changed yet ----
			ctx.step(0, "running");
			// a head restored from the repository may name parts of the repository; a folder of a share may not
			const verified = await verifyBackupDir(dir, {
				allowStreamed: p.restic !== undefined,
				signal: ctx.signal,
				onProgress: (done, total) =>
					ctx.progress(
						(done / total) * 100,
						`Checking file ${done} of ${total}`,
					),
			});
			if (!verified.ok || !verified.manifest)
				throw new NeoError(
					"INVALID",
					`The backup is damaged: ${verified.problems.slice(0, 3).join("; ")}`,
				);
			const manifest = verified.manifest;
			const wantFirmware =
				p.firmware === "restore" &&
				(manifest.nvram !== null || manifest.tpm !== null);
			const firmware = wantFirmware
				? await loadFirmware(dir, manifest, p.backupId, ctx.dir ?? "")
				: null;
			const pools = await vm.pools();
			const poolOf = (target: string, own: string): string =>
				p.diskPool[target] ?? own;
			for (const disk of manifest.disks) {
				const pool = poolOf(disk.target, disk.pool);
				const info = pools.find((x) => x.name === pool);
				if (!isVmDiskPool(pool as never) || !info?.active)
					throw new NeoError(
						"UNAVAILABLE",
						`The storage pool ${pool} is not available`,
					);
			}
			const current = await vm.get(p.name);
			let oldXml = "";
			if (overwrite) {
				if (!current || current.id !== p.uuid)
					throw new NeoError(
						"NOT_FOUND",
						`${p.name} is not the machine of this backup`,
					);
				if (current.state !== "stopped")
					throw new NeoError(
						"CONFLICT",
						`Shut down ${p.name} before restoring over it`,
					);
				for (const disk of manifest.disks)
					if (!current.disks.some((d) => d.target === disk.target))
						throw new NeoError(
							"CONFLICT",
							`${p.name} has no disk ${disk.target} now; restore as a new machine instead`,
						);
				oldXml = await vm.dumpXml(p.name);
			} else if (current) {
				throw new NeoError(
					"CONFLICT",
					`A machine named ${p.name} already exists`,
				);
			}
			// libvirt's UEFI file goes by the name, and a machine that was renamed keeps the one of its old name: a restore must not take or
			// write it. It is asked when a file would be written (a backup of a BIOS machine can carry one too, the helper reads by name) and
			// for a new UEFI machine, whose definition names the file also when nothing is written.
			const assertUefiFileFree = async () => {
				const newUefi = !overwrite && manifest.machine.firmware !== "bios";
				if (!firmware?.nvram && !newUefi) return;
				// the machine that is restored over is no reason
				const owners = (
					await vm.firmwareHolders({ name: p.name, uuid: p.uuid })
				).filter((owner) => !overwrite || owner !== p.name);
				if (owners.length > 0)
					throw new NeoError(
						"CONFLICT",
						`The UEFI file for a machine named ${p.name} belongs to a machine that is there (${owners.slice(0, 3).join(", ")}); restore under another name`,
					);
			};
			await assertUefiFileFree();
			const suffix = overwrite ? `-r${ctx.id.slice(0, 6)}` : "";
			const volumeOf = (target: string) => `${p.name}-${target}${suffix}.qcow2`;
			const existing = new Set<string>();
			for (const pool of new Set(
				manifest.disks.map((d) => poolOf(d.target, d.pool)),
			))
				for (const v of await vm.volumes(pool as never))
					existing.add(`${pool}/${v.name}`);
			for (const disk of manifest.disks) {
				if (
					existing.has(
						`${poolOf(disk.target, disk.pool)}/${volumeOf(disk.target)}`,
					)
				)
					throw new NeoError(
						"CONFLICT",
						`A volume ${volumeOf(disk.target)} exists already`,
					);
			}
			const fileOf = (target: string, pool: string) =>
				`${dirOf(pool)}/${volumeOf(target)}`;
			// A new machine is defined from the backup's own domain.xml, which anyone who can write the share could have
			// changed: it is checked against an allow-list before anything is created (C-1).
			let newXml = "";
			// the drive with the CD neod made for the machine of the backup: that file is the other machine's, this one gets its own
			let oldSeed: { target: string; uuid: string } | undefined;
			if (!overwrite) {
				const backupXml = (
					await readChecked(
						join(dir, manifest.domainXml.file),
						manifest.domainXml.sha256,
						4 * 1024 * 1024,
					)
				).toString("utf8");
				// Before anything parses it: neo's own re-serialization below cannot show a DOCTYPE any more.
				const raw = rawXmlProblem(backupXml);
				if (raw)
					throw new NeoError(
						"INVALID",
						`The machine definition in this backup is not safe to restore: ${raw}`,
					);
				for (const { target, image } of parseDomainXml(backupXml).cdroms) {
					const seed = image && seedOf(image.volume);
					if (seed) oldSeed = { target, uuid: seed.uuid };
				}
				newXml = await editDomain(backupXml, (doc) => {
					doc.ejectCdroms(isSeedName);
					doc.setIdentity({ name: p.name, uuid: p.uuid });
					doc.renewMacs(() => newMac());
					doc.dropDisks(manifest.excluded.map((d) => d.target));
					for (const disk of manifest.disks)
						doc.setDiskFile(
							disk.target,
							fileOf(disk.target, poolOf(disk.target, disk.pool)),
							disk.format,
						);
					if (manifest.machine.firmware !== "bios") {
						doc.setNvramPath(`${NVRAM_DIR}/${p.name}_VARS.qcow2`);
						doc.useStandardNvramTemplate();
					}
				});
				newXml = withFreedMemory(newXml, await vm.capabilities());
				const problems = auditRestoredDomain(newXml, {
					name: p.name,
					uuid: p.uuid,
					disks: Object.fromEntries(
						manifest.disks.map((d) => [
							d.target,
							fileOf(d.target, poolOf(d.target, d.pool)),
						]),
					),
					nvram:
						manifest.machine.firmware === "bios"
							? null
							: `${NVRAM_DIR}/${p.name}_VARS.qcow2`,
				});
				if (problems.length > 0)
					throw new NeoError(
						"INVALID",
						`The machine definition in this backup is not safe to restore: ${problems.slice(0, 3).join("; ")}`,
					);
			}
			// A backup of one box may be restored on the other: what that box cannot run is said now, not after the disks are copied.
			if (!overwrite) {
				const caps = await vm.capabilities();
				if (
					manifest.machine.arch !== "other" &&
					manifest.machine.arch !== caps.arch
				)
					throw new NeoError(
						"INVALID",
						`This backup is of a ${manifest.machine.arch} machine, which cannot run on a ${caps.arch} box`,
					);
				for (const bridge of bridgesOf(newXml))
					if (caps.bridges.length > 0 && !caps.bridges.includes(bridge))
						throw new NeoError(
							"INVALID",
							`The machine is connected to the network bridge ${bridge}, which this box does not have (${caps.bridges.join(", ")}); restore it on the box it came from`,
						);
			}
			ctx.step(0, "done");

			// ---- 2. what has been done, so a failure can undo exactly that ----
			const created: { pool: string; volume: string }[] = [];
			// A new machine whose first one had a CD of neod's, or that shall be a machine of its own, gets its own CD (`images/seed.ts`).
			let firstStart: RestoredFirstStart | undefined;
			const giveSeed = async () => {
				if (!oldSeed && !p.ownIdentity) return;
				const instance = p.ownIdentity
					? p.uuid
					: (p.seedInstance ?? oldSeed?.uuid ?? p.uuid);
				const windows = manifest.machine.preset === "windows11";
				const source = manifest.machine.name;
				firstStart = {
					own: p.ownIdentity === true,
					instance,
					source,
					windows,
					cd: true,
				};
				if (windows) return;
				const drives = (await away(() => vm.get(p.name)))?.cdroms ?? [];
				const free = drives.filter((cd) => !cd.image).at(-1);
				const drive = oldSeed?.target ?? free?.target ?? null;
				if (!drive && drives.length > 0) {
					warnings.push(
						"The machine has no free CD drive for its first start: its guest agent is asked to do it",
					);
					return;
				}
				const image = seedImage(p.uuid);
				const { pool, volume } = image;
				created.push({ pool, volume });
				left.note({ kind: "volume", pool, name: volume });
				await away(() =>
					putSeed(
						vm,
						volume,
						p.ownIdentity
							? identitySeed({ uuid: instance, name: p.name })
							: // the same machine again, under the name it had
								quietSeed({ uuid: instance, name: source }),
					),
				);
				await left.mark({ kind: "volume", pool, name: volume }, vm);
				await away(() => vm.setCdrom(p.name, drive, image));
			};
			// Every flag is set BEFORE the call it stands for: an answer that never came (the connection broke) leaves the box in a state
			// the job does not know, so the undo asks the box what is there (see the catch block) instead of trusting a flag.
			let firmwareTouched = false;
			let before: FirmwareFingerprint = {};
			let after: FirmwareFingerprint = {};
			/** The disks of the machine this restore replaces (none for a new machine). */
			const replacedDisks = () =>
				overwrite
					? (current?.disks ?? [])
							.filter((d) => manifest.disks.some((m) => m.target === d.target))
							.flatMap((d) =>
								d.pool && d.volume
									? [{ pool: d.pool as string, volume: d.volume }]
									: [],
							)
					: [];
			let commitTried = false;
			let committed = false;
			let defineTried = false;
			let defined = false;
			let switchTried = false;
			// What a call to a box that is away waits for (only on another box: this server's own driver does not go away).
			const away = <T>(work: () => Promise<T>): Promise<T> =>
				onBox ? whileAway(work, deps.awayWait) : work();
			// The helper keeps what a step removes or replaces of the UEFI and TPM files: the owner is told where, once.
			let toldKept = false;
			const sayKept = (done: { kept?: string } | undefined): void => {
				if (!done?.kept || toldKept) return;
				toldKept = true;
				ctx.log(keptText(p.name, "its box", done.kept));
			};
			// Each disk is copied once from the share into this job's own folder (read once, never through a symlink,
			// hashed on the way), compared with the verified manifest, checked as an image, and only that copy is uploaded
			// (C-2, I-6): nothing is looked up twice by path on the share, and no image reaches a pool unchecked.
			/** `qemu-img info` of a file of this job (the mock host answers itself). */
			const describeFile =
				(format: "qcow2" | "raw") =>
				(file: string): Promise<string> =>
					vm.describeImage
						? vm.describeImage(file, format)
						: runTool(
								"qemu-img",
								["info", "--output=json", "-f", format, "--", file],
								{ signal: ctx.signal, ...INFO_LIMITS },
							);
			const stage = join(
				p.stagingDir ??
					deps.stagingRoot ??
					process.env.NEO_STAGING_DIR ??
					"/var/lib/neo/staging",
				ctx.id,
			);
			try {
				await mkdir(stage, { recursive: true, mode: 0o700 });
				// The UEFI variable store is a qcow2 image QEMU opens (and writes) too: with plain (unsealed) firmware its
				// header is the share's to choose, so it gets the same check before anything is created (N-2). Bytes that are
				// not a qcow2 header are a raw store, which has no header to follow.
				if (
					firmware?.nvram &&
					Buffer.from(firmware.nvram, "base64")
						.subarray(0, 4)
						.equals(QCOW2_MAGIC)
				) {
					const nvramCopy = join(stage, "nvram.img");
					await writeFile(nvramCopy, Buffer.from(firmware.nvram, "base64"), {
						flag: "wx",
						mode: 0o600,
					});
					await assertRestorable(
						describeFile("qcow2"),
						ctx.signal,
						nvramCopy,
						{ target: "nvram", format: "qcow2" },
						{ what: "The UEFI variable store", maxBytes: NVRAM_MAX_BYTES },
					);
					await rm(nvramCopy, { force: true });
				}
				ctx.step(1, "running");
				let index = 0;
				for (const disk of manifest.disks) {
					ctx.signal.throwIfAborted();
					const pool = poolOf(disk.target, disk.pool);
					const volume = volumeOf(disk.target);
					const copyPath = join(stage, `${disk.target}.img`);
					if (disk.snapshot !== undefined) {
						// only a snapshot's manifest may name parts (checked above), and a snapshot comes with its setup
						if (!setup)
							throw new NeoError("INVALID", "The backup has no repository");
						const say = (percent: number) =>
							ctx.progress(
								((index + percent / 100) / manifest.disks.length) * 100,
								`Copying ${disk.target} into ${pool}, ${Math.floor(percent)} %`,
							);
						say(0);
						left.note({ kind: "volume", pool, name: volume });
						await vm.createVolume(
							pool as never,
							volume,
							Math.max(disk.bytes, 1),
							"raw",
						);
						created.push({ pool, volume });
						await streamDiskInto({
							vm,
							setup,
							pool,
							volume,
							disk: { ...disk, snapshot: disk.snapshot },
							signal: ctx.signal,
							onBytes: (bytes) => say((bytes / Math.max(disk.bytes, 1)) * 100),
						});
						await left.mark({ kind: "volume", pool, name: volume }, vm);
						index += 1;
						continue;
					}
					ctx.progress(
						(index / manifest.disks.length) * 100,
						`Reading ${disk.target} from the backup`,
					);
					const copy = await copyHashed(
						join(dir, disk.file),
						copyPath,
						ctx.signal,
					);
					if (copy.sha256 !== disk.sha256)
						throw new NeoError(
							"INVALID",
							`The backup changed after it was checked (${disk.file}); nothing was restored`,
						);
					await assertRestorable(
						describeFile(disk.format),
						ctx.signal,
						copyPath,
						disk,
					);
					ctx.progress(
						(index / manifest.disks.length) * 100,
						`Copying ${disk.target} into ${pool}`,
					);
					// A raw volume of exactly the file's size: the upload lands on zeros (the qcow2 file is the content).
					left.note({ kind: "volume", pool, name: volume });
					await vm.createVolume(
						pool as never,
						volume,
						Math.max(copy.bytes, 1),
						"raw",
					);
					created.push({ pool, volume });
					await vm.uploadVolume(pool as never, volume, copyPath);
					await left.mark({ kind: "volume", pool, name: volume }, vm);
					await rm(copyPath, { force: true });
					index += 1;
				}
				await rm(stage, { recursive: true, force: true });
				ctx.step(1, "done");

				// ---- 3. firmware, definition, firmware ----
				ctx.step(2, "running");
				// again: the copy of the disks took its time
				await assertUefiFileFree();
				if (firmware) {
					// What the live files hold now (a new machine has none yet), and what they hold after the commit: a commit or a revert
					// replaces live files only while they still hold that, so state the guest wrote meanwhile is never replaced.
					before = overwrite
						? fingerprintOf(
								await away(() =>
									helper.call("vm.firmware.read", {
										name: p.name,
										uuid: p.uuid,
									}),
								),
							)
						: {};
					after = fingerprintAfter(before, firmware);
					// Written where a restart finds it, before the box is touched: whoever ends this job without having settled the state
					// leaves the note, and the server decides by what the box says (`BackupService.recoverFirmware`).
					if (ctx.dir)
						writeFirmwarePending(ctx.dir, {
							box: p.box ?? "local",
							machine: p.name,
							uuid: p.uuid,
							overwrite,
							volumes: manifest.disks.map((d) => volumeOf(d.target)),
							oldVolumes: replacedDisks(),
							oldDisksKept: p.keepOldDisks,
							before,
							after,
						});
					firmwareTouched = true;
					sayKept(
						await helper.call("vm.firmware.write", {
							name: p.name,
							uuid: p.uuid,
							step: "stage",
							...(firmware.nvram !== null ? { nvram: firmware.nvram } : {}),
							...(firmware.tpm.length > 0 ? { tpm: firmware.tpm } : {}),
						}),
					);
				}
				ctx.step(2, "done");

				ctx.step(3, "running");
				if (overwrite) {
					const next = await editDomain(oldXml, (doc) => {
						for (const disk of manifest.disks)
							doc.setDiskFile(
								disk.target,
								fileOf(disk.target, poolOf(disk.target, disk.pool)),
								disk.format,
							);
					});
					// The old disks are written down where a restart finds them before the machine leaves them (see `jobs/old-disks.ts`).
					if (ctx.dir && !p.keepOldDisks)
						writeOldDisksNote(ctx.dir, {
							box: p.box ?? "local",
							machine: p.name,
							uuid: p.uuid,
							disks: replacedDisks(),
						});
					switchTried = true;
					try {
						await vm.defineXml(next, "replace");
					} catch (error) {
						// An answer that never came: the box is asked what the machine is defined on now, and the job goes on from there.
						if (!(onBox && isAway(error))) throw error;
						const now = await away(() => vm.dumpXml(p.name));
						if (!created.some((v) => now.includes(v.volume))) throw error;
					}
				} else {
					left.note({ kind: "machine", name: p.name, uuid: p.uuid });
					defineTried = true;
					try {
						await vm.defineXml(newXml, "create");
					} catch (error) {
						// The name was taken: that machine is someone else's.
						if (error instanceof NeoError && error.code === "CONFLICT") {
							left.clear({ kind: "machine", name: p.name });
							throw error;
						}
						// An answer that never came: the machine is there when it has the UUID this job gave it.
						if (!(onBox && isAway(error))) throw error;
						const found = await away(() => vm.get(p.name));
						if (found?.id !== p.uuid) throw error;
					}
					defined = true;
					// the machine is whole without it: this never costs the restore
					await giveSeed().catch((error: unknown) => {
						if (ctx.signal.aborted) throw error;
						if (firstStart) firstStart.cd = false;
						warnings.push(
							`The CD for its first start could not be put into its drive yet; neod does it later: ${error instanceof Error ? error.message : "?"}`,
						);
					});
					await left.mark({ kind: "machine", name: p.name }, vm);
				}
				if (firmwareTouched) {
					// Over a machine the old state is kept beside the new one until the restore is settled (a commit cannot be undone
					// otherwise). A new machine has no old state: nothing is kept, and nothing after the commit can fail. A commit whose
					// answer was lost is asked again: "nothing is staged" says it was done.
					commitTried = true;
					await away(() =>
						helper
							.call("vm.firmware.write", {
								name: p.name,
								uuid: p.uuid,
								step: "commit",
								// over a machine: only over the state read before the stage (a machine started meanwhile keeps its own)
								...(overwrite ? { keep: true, expect: before } : {}),
							})
							.then(sayKept, (error: unknown) => {
								if (
									error instanceof NeoError &&
									error.code === "NOT_FOUND" &&
									/Nothing is staged/.test(error.message)
								)
									return undefined;
								throw error;
							}),
					);
					committed = true;
					// nothing is kept for a new machine: the state is final
					if (!overwrite && ctx.dir) dropFirmwarePending(ctx.dir);
				}
				ctx.step(3, "done");
			} catch (error) {
				// Undo, newest first, by what the box says is there. The old machine comes back as it was: its definition, its disks and
				// its firmware state.
				await rm(stage, { recursive: true, force: true }).catch(() => {});
				const failed = (what: string) => (e: unknown) =>
					ctx.log(`${what}: ${e instanceof Error ? e.message : "?"}`);
				// True while the machine may still stand on the restored disks (the undo could not move it off them).
				let onRestored = false;
				if (overwrite && switchTried) {
					// Is the machine on the restored disks now? The box is asked; it is put back when it is (and when the box cannot say).
					const now = await away(() => vm.dumpXml(p.name)).catch(() => null);
					if (now === null || created.some((v) => now.includes(v.volume)))
						onRestored = await away(() => vm.defineXml(oldXml, "replace")).then(
							() => false,
							(e: unknown) => {
								failed("the old definition could not be put back")(e);
								return true;
							},
						);
				}
				// A machine this job defined: its answer may have been lost, so the box is asked whether it is there with this UUID.
				let machineThere = defined;
				if (!overwrite && !defined && defineTried)
					machineThere = await away(() => vm.get(p.name)).then(
						(found) => found?.id === p.uuid,
						() => false,
					);
				if (machineThere)
					onRestored = await away(async () => {
						// The delete takes its UEFI and TPM files with it, and those of an earlier machine of this name or identity may be
						// among them: copied aside first. A copy that cannot be made leaves the machine where it is.
						const kept = await keepFirmware(helper, p.uuid, [p.name]);
						sayKept({ kept: kept ?? undefined });
						await vm.deleteMachine(p.name, { deleteDisks: true });
					})
						.catch(goneIsDone)
						.then(
							() => {
								left.clear({ kind: "machine", name: p.name });
								return false;
							},
							(e: unknown) => {
								failed("the new machine could not be removed")(e);
								return true;
							},
						);
				// The firmware state goes back to what it was, but only when the machine is off the restored disks: a machine that is
				// still on them keeps the state that belongs to them, and the server finishes that by the facts (`recoverFirmware`).
				// The owner is told when the machine is left with a state that is not the one of the disks it stands on (m-4).
				let firmwareBehind = false;
				if (firmwareTouched && onRestored) {
					ctx.log(
						"The UEFI and TPM state is left as it is: the machine is still on the restored disks",
					);
					firmwareBehind = !committed;
				} else if (firmwareTouched)
					// A commit that may have happened is put back (the kept copy replaces the committed state, but only while the live files
					// are what the commit wrote); before it, only the staged files go: a kept copy of an earlier restore is never this job's.
					await away(() =>
						helper.call("vm.firmware.write", {
							name: p.name,
							uuid: p.uuid,
							...(commitTried
								? { step: "revert" as const, expect: after, was: before }
								: { step: "discard" as const }),
						}),
					).then(
						(done) => {
							sayKept(done);
							if (ctx.dir) dropFirmwarePending(ctx.dir);
						},
						(e: unknown) => {
							failed("the firmware state could not be put back")(e);
							if (commitTried) firmwareBehind = true;
						},
					);
				for (const v of created.reverse())
					await away(() => vm.deleteVolume(v.pool as never, v.volume)).then(
						() => left.clear({ kind: "volume", pool: v.pool, name: v.volume }),
						(e: unknown) =>
							// already gone (the machine took its disks with it): nothing to leave over
							e instanceof NeoError && e.code === "NOT_FOUND"
								? left.clear({ kind: "volume", pool: v.pool, name: v.volume })
								: failed(`the new disk ${v.volume} could not be removed`)(e),
					);
				if (firmwareBehind)
					throw new NeoError(
						error instanceof NeoError ? error.code : "INTERNAL",
						`${error instanceof Error ? error.message : "The restore failed"}. Do not start ${p.name} yet: its UEFI and TPM state is not the one of the disks it is on; neo puts it right at its next check, and says on Home when it cannot`,
					);
				throw error;
			}

			// ---- 4. the old disks are given up only now ----
			let kept: string[] = [];
			if (overwrite && current) {
				const replaced = current.disks.filter((d) =>
					manifest.disks.some((m) => m.target === d.target),
				);
				if (p.keepOldDisks) {
					kept = replaced.flatMap((d) => (d.volume ? [d.volume] : []));
				} else {
					for (const d of replaced)
						if (d.pool && d.volume)
							await vm.deleteVolume(d.pool, d.volume).catch((e) => {
								// stays in the pool: said in the result, so the server remembers it and the owner can remove it later
								leftDisks.push({
									pool: d.pool as string,
									volume: d.volume as string,
									why:
										e instanceof NeoError && e.code === "CONFLICT"
											? "another machine or a snapshot still uses it"
											: "it could not be deleted",
								});
								warnings.push(
									`The old disk ${d.volume} could not be deleted and stays in the pool: ${e instanceof Error ? e.message : "?"}`,
								);
							});
				}
			}
			// The restore is final: the kept copy of the old firmware state goes (it cannot be settled once the machine runs).
			if (committed && overwrite)
				await away(() =>
					helper.call("vm.firmware.write", {
						name: p.name,
						uuid: p.uuid,
						step: "settle",
					}),
				).then(
					(done) => {
						sayKept(done);
						if (ctx.dir) dropFirmwarePending(ctx.dir);
					},
					// the note stays: neo clears it away later, and the next restore of this machine waits for that
					(e: unknown) =>
						warnings.push(
							`The old UEFI and TPM state could not be cleared away yet; neo does it at its next check: ${e instanceof Error ? e.message : "?"}`,
						),
				);
			if (p.startAfter) {
				try {
					await vm.power(p.name, "start");
				} catch (error) {
					warnings.push(
						`The machine was restored but did not start: ${error instanceof Error ? error.message : "?"}`,
					);
				}
			}
			// All the work is done: nothing of this is left over, whatever happens to the process now.
			if (!overwrite) left.clear({ kind: "machine", name: p.name });
			for (const made of created)
				left.clear({ kind: "volume", pool: made.pool, name: made.volume });
			return {
				name: p.name,
				uuid: p.uuid,
				box: p.box ?? "local",
				firmware: firmware ? "restored" : "fresh",
				...(firstStart ? { firstStart } : {}),
				...(kept.length > 0 ? { keptDisks: kept } : {}),
				...(leftDisks.length > 0 ? { leftDisks } : {}),
				...(warnings.length > 0 ? { warnings } : {}),
			};
		}
	};
	return defineJob({
		kind: "vm.restore",
		params: VmRestoreParams,
		steps: () => [
			"Check the backup",
			"Copy the disks",
			"UEFI and TPM state",
			"Define the machine",
		],
		target: (p) => p.name,
		offline: true,
		stopTimeoutSec: 300,
		// a stopped restore puts the machine back through libvirt (which asks polkit) and the UEFI and TPM state through the helper
		stopAfter: (p) => undoNeeds(p),
		boxes: (p) => boxesOf(p),
		async run(ctx: JobContext<VmRestoreParams>) {
			const p = ctx.params;
			if (!p.restic) {
				if (!p.dir)
					throw new NeoError(
						"INVALID",
						"The backup has no folder to restore from",
					);
				return restoreFrom(ctx, p.dir);
			}
			// A snapshot is restored into a folder of this job first (every file read back and compared, `--verify`), then the
			// folder is restored like any backup folder. It is removed in every case.
			if (!p.snapshotId)
				throw new NeoError(
					"INVALID",
					"The backup has no snapshot to restore from",
				);
			const setup = await jobSetup(p.restic, ctx, deps.resticDeps?.());
			const fetched = join(
				p.stagingDir ??
					deps.stagingRoot ??
					process.env.NEO_STAGING_DIR ??
					"/var/lib/neo/staging",
				`${ctx.id}-snapshot`,
			);
			try {
				ctx.step(0, "running");
				ctx.progress(0, "Fetching the backup from the repository");
				const dir = await restoreSnapshot(setup, p.snapshotId, fetched, {
					verify: true,
					signal: ctx.signal,
					onPercent: (percent) =>
						ctx.progress(
							percent,
							`Fetching the backup from the repository, ${Math.floor(percent)} %`,
						),
				});
				return await restoreFrom(ctx, dir, {
					...setup,
					docker: ctx.host.docker,
				});
			} finally {
				await rm(fetched, { recursive: true, force: true }).catch(() => {});
			}
		},
	});
}

export const vmRestoreJob = createVmRestoreJob();
