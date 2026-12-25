import { constants } from "node:fs";
import { chmod, copyFile, link, mkdir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { POOL_DIRS } from "@neo/host";
import {
	DiskTarget,
	DomainName,
	ExportFormat,
	IsoName,
	NeoError,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import type { ResticSetup } from "../../backups/docker/restic.js";
import {
	backupFolder,
	jobSetup,
	ResticRepoParams,
	type VmResticJobDeps,
} from "../../backups/vm-restic.js";
import { type NasRules, validateNasPath } from "../../iso/nas.js";
import { defineJob } from "../service.js";
import {
	assertSelfContained,
	defaultRunTool,
	INFO_LIMITS,
	parseInfo,
	type RunTool,
} from "./machine-create.js";
import { boxesOf, JobBox, undoNeeds, vmOfJob, whileAway } from "./on-box.js";

export const DiskExportParams = z.object({
	name: DomainName,
	/** The box the machine is on (absent: this server): its disk is copied there and streamed here. */
	box: JobBox,
	target: DiskTarget,
	pool: z.literal("neo-vms"),
	volume: IsoName,
	/** The format the volume is read as; named by the router from what libvirt says about the disk. */
	sourceFormat: z.enum(["qcow2", "raw"]),
	format: ExportFormat,
	destination: z.enum(["exports", "nas"]),
	exportsDir: NormalisedAbsolutePath,
	stagingDir: NormalisedAbsolutePath,
	/** The NAS folder the router saw; the job checks it again when it starts. */
	nasDir: NormalisedAbsolutePath.nullable(),
	/**
	 * An export "to the NAS" while the Docker backups have a repository: the file is a snapshot there (encrypted, tag `export:<machine>:<disk>`)
	 * and nothing else is written to the NAS. The password is the vault's.
	 */
	restic: ResticRepoParams.optional(),
	/** `yyyymmdd-hhmm` of the request. */
	stamp: z.string().regex(/^\d{8}-\d{4}$/),
	/**
	 * The room the disk guard reserved for this job (the staging copy plus the output). Kept in the params so a restart of
	 * neo can take the same reservation again; absent in jobs started before it existed.
	 */
	reserveBytes: z.number().int().nonnegative().optional(),
	/**
	 * The machine was not stopped when the export was asked for (2c.6): the job takes a point-in-time copy of the disk
	 * with `backupDisk` instead of reading the volume, and the machine stays up.
	 */
	running: z.boolean().optional(),
	/** The room the guard reserved in the machine pool for that copy, kept for a restart like `reserveBytes`. */
	scratchBytes: z.number().int().nonnegative().optional(),
});
export type DiskExportParams = z.infer<typeof DiskExportParams>;

const EXTENSION: Record<ExportFormat, string> = {
	vhdx: "vhdx",
	vmdk: "vmdk",
	raw: "img",
	"qcow2-compressed": "qcow2",
};
export const exportExtension = (format: ExportFormat): string =>
	EXTENSION[format];

/** Letters, digits and single dashes only: whatever the machine is called, the file name is safe on every file system. */
function safePart(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60);
}

/** `<machine>-<target>-<yyyymmdd-hhmm>`, built from safe parts only. */
export function exportBaseName(
	name: string,
	target: string,
	stamp: string,
): string {
	return `${safePart(name) || "machine"}-${safePart(target) || "disk"}-${stamp}`;
}

/** File systems without hard links (many SMB/CIFS and FUSE mounts of a NAS) answer with one of these. */
const NO_HARD_LINKS = new Set([
	"EPERM",
	"ENOTSUP",
	"EOPNOTSUPP",
	"EXDEV",
	"ENOSYS",
]);

/**
 * Gives `part` its final name in its own directory without ever replacing a file: a hard link fails if the name is
 * taken, then `-2`, `-3` ... The part file is removed after the link. Where the file system has no hard links the file
 * is copied exclusively instead (slower, and a failed copy is removed).
 */
async function publish(
	part: string,
	dir: string,
	base: string,
	ext: string,
	linkFile: typeof link = link,
): Promise<string> {
	for (let n = 1; n < 1000; n++) {
		const name = `${base}${n === 1 ? "" : `-${n}`}.${ext}`;
		const dest = join(dir, name);
		try {
			try {
				await linkFile(part, dest);
			} catch (error) {
				if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? ""))
					throw error;
				try {
					await copyFile(part, dest, constants.COPYFILE_EXCL);
					await chmod(dest, 0o600);
				} catch (copyError) {
					if ((copyError as NodeJS.ErrnoException).code !== "EEXIST")
						await rm(dest, { force: true }).catch(() => {});
					throw copyError;
				}
			}
			await rm(part, { force: true });
			return name;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	throw new NeoError("CONFLICT", "Too many exports of this disk with one name");
}

/**
 * Exports a disk of a stopped machine as VHDX, VMDK, raw or compressed qcow2 (2b.1). The volume is copied to a staging
 * directory of this job (`vol-download --sparse`), converted by `qemu-img` on that copy (never on a pool file, L13) into
 * a hidden part file next to the destination, and given its final name without overwriting anything. Staging and the
 * part file go in every case. The guest wrote this disk, so the job is `offline`.
 */
export function createDiskExportJob(
	deps: {
		nas?: NasRules;
		runTool?: RunTool;
		link?: typeof link;
		resticDeps?: () => VmResticJobDeps;
	} = {},
) {
	const runTool = deps.runTool ?? defaultRunTool;
	return defineJob({
		kind: "disk.export",
		params: DiskExportParams,
		steps: () => ["Copy the disk", "Convert", "Clean up"],
		target: (p) => `${p.name} ${p.target}`,
		offline: true,
		stopTimeoutSec: 120,
		readWritePaths: (p) =>
			p.destination === "nas" && p.nasDir && !p.restic ? [p.nasDir] : [],
		boxes: (p) => boxesOf(p),
		// a stopped export removes its scratch copy through libvirt
		stopAfter: (p) => undoNeeds(p),
		async run(ctx) {
			const p = ctx.params;
			const vm = vmOfJob(ctx.host, p.box);
			// the scratch copy of a machine on another box is removed there, also after a broken connection (the box's own driver's
			// reconnect is waited for a while; what is left is swept by the job's id in the name, `BackupService.sweepScratch`)
			const drop = (volume: string): Promise<void> =>
				p.box
					? whileAway(() => vm.deleteVolume(p.pool, volume))
					: vm.deleteVolume(p.pool, volume);
			// Re-validated now: the folder may have changed since the request.
			let destDir: string;
			// The repository password is a file the server left in the job's folder (read now, before the long copy).
			const sender: ResticSetup | null = p.restic
				? await jobSetup(p.restic, ctx, deps.resticDeps?.())
				: null;
			if (p.restic) {
				// The converted file is made in the job's own staging folder and becomes a snapshot of the repository.
				destDir = join(p.stagingDir, ctx.id, "out");
			} else if (p.destination === "nas") {
				if (!p.nasDir)
					throw new NeoError("INVALID", "No NAS folder is set for exports");
				destDir = await validateNasPath(p.nasDir, deps.nas);
			} else {
				destDir = p.exportsDir;
			}
			const mustBeStopped = async (when: string): Promise<void> => {
				const detail = await vm.get(p.name);
				if (!detail)
					throw new NeoError("NOT_FOUND", `${p.name} does not exist`);
				if (detail.state !== "stopped")
					throw new NeoError(
						"CONFLICT",
						when === "before"
							? `Shut down ${p.name} before exporting`
							: `${p.name} was started while its disk was copied; shut it down and export again`,
					);
			};
			if (!p.running) await mustBeStopped("before");
			// What backupDisk writes is a standalone qcow2, whatever the disk itself is.
			const copyFormat = p.running ? "qcow2" : p.sourceFormat;

			const stage = join(p.stagingDir, ctx.id);
			const copy = join(stage, "disk.img");
			const part = join(destDir, `.${ctx.id}.part`);
			/** The point-in-time copy in the machine pool; set while it exists and is not yet deleted. */
			let scratch: string | null = null;
			try {
				await mkdir(stage, { recursive: true, mode: 0o700 });
				if (p.destination === "exports" || p.restic)
					await mkdir(destDir, { recursive: true, mode: 0o700 });
				ctx.step(0, "running");
				ctx.progress(null, "Copying the disk");
				if (p.running) {
					// The machine keeps running: libvirt writes the state at this moment into a file of the pool, which is
					// moved out like any volume and removed at once (the pool is not a place to leave a disk-sized file).
					const made = await vm.backupDisk(p.name, p.target, {
						id: ctx.id,
						// Asked for, but backupDisk cannot quiesce yet (libvirt's backup-begin has no --quiesce): the copy is
						// crash-consistent, as the export dialog says.
						quiesce: true,
						scratchDir: POOL_DIRS["neo-vms"],
						signal: ctx.signal,
						onProgress: (percent) =>
							ctx.progress(
								percent,
								`Copying the disk, ${Math.floor(percent)} %`,
							),
					});
					scratch = basename(made.file);
					ctx.progress(null, "Copying the disk out of the pool");
					await vm.downloadVolume(p.pool, scratch, copy);
					await drop(scratch);
					scratch = null;
				} else {
					await vm.downloadVolume(p.pool, p.volume, copy);
					// A copy of a disk the guest was writing to is not a backup.
					await mustBeStopped("after");
				}
				// `qemu-img convert` follows the backing file an overlay names (an external snapshot) with neo's rights, and
				// the pool files are not neo's to read (L13): only a copy that is one file is converted.
				try {
					assertSelfContained(
						parseInfo(
							await runTool(
								"qemu-img",
								["info", "--output=json", "-f", copyFormat, "--", copy],
								{ signal: ctx.signal, ...INFO_LIMITS },
							),
						),
						copyFormat,
						copy,
					);
				} catch (error) {
					if (error instanceof NeoError && error.code === "INVALID")
						throw new NeoError(
							"CONFLICT",
							`The disk ${p.target} of ${p.name} cannot be exported as it is (${error.message.replace(/^That image cannot be used: /, "")}). Delete the external snapshots of ${p.name} first.`,
						);
					throw error;
				}
				ctx.step(0, "done");

				ctx.step(1, "running");
				ctx.progress(0, "Converting");
				await vm.convertImage(
					copy,
					part,
					p.format,
					(percent) =>
						ctx.progress(percent, `Converting, ${Math.floor(percent)} %`),
					{ sourceFormat: copyFormat, signal: ctx.signal },
				);
				await chmod(part, 0o600);
				const file = await publish(
					part,
					destDir,
					exportBaseName(p.name, p.target, p.stamp),
					exportExtension(p.format),
					deps.link,
				);
				ctx.step(1, "done");

				ctx.step(2, "running");
				const sizeBytes = (await stat(join(destDir, file))).size;
				let snapshotId: string | undefined;
				if (sender) {
					ctx.progress(0, "Sending the export to the repository");
					const made = await backupFolder(
						sender,
						destDir,
						["export", `export:${p.name}:${p.target}`],
						{
							signal: ctx.signal,
							onPercent: (percent) =>
								ctx.progress(
									percent,
									`Sending the export to the repository, ${Math.floor(percent)} %`,
								),
						},
					);
					snapshotId = made.snapshotId;
				}
				await rm(stage, { recursive: true, force: true });
				ctx.step(2, "done");
				return {
					file: basename(file),
					sizeBytes,
					destination: p.destination,
					...(snapshotId ? { snapshotId } : {}),
				};
			} finally {
				// Whatever happened, the pool copy goes (a failure of the export itself is the error that matters).
				if (scratch) await drop(scratch).catch(() => {});
				await rm(part, { force: true }).catch(() => {});
				await rm(stage, { recursive: true, force: true }).catch(() => {});
			}
		},
	});
}

export const diskExportJob = createDiskExportJob();
