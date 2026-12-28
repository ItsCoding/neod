import { statfsSync } from "node:fs";
import { type ExportInput, isVmDiskPool, NeoError } from "@neo/shared";
import type { Context } from "../context.js";
import {
	exportWritten,
	holdUntilEnded,
	reportWritten,
} from "./create-claims.js";
import { boxNeed, poolNeed } from "./guard.js";
import type { MachineService } from "./service.js";

/** `yyyymmdd-hhmm` in UTC: a file name has no time zone, and UTC does not repeat an hour when the clocks change. */
export function exportStamp(ms: number): string {
	const iso = new Date(ms).toISOString();
	return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

/** Free bytes of the file system a folder is on. */
function freeBytes(path: string): number {
	const s = statfsSync(path);
	return s.bavail * s.bsize;
}

/**
 * Starts the export job of one disk of a machine (2b.1; a running one since 2c.6, from a point-in-time copy). The
 * machine is held for the whole job (power and every other change are refused meanwhile), the disk guard is asked for
 * the staging copy plus the output (and for the copy in the machine pool when it runs), and the hold and the reserved
 * room are given back when the job's unit has really ended.
 */
export async function startExport(
	ctx: Context,
	machines: MachineService,
	input: ExportInput,
	free: (path: string) => number = freeBytes,
): Promise<{ jobId: string }> {
	if (!ctx.deps.config.features.includes("machines.export"))
		throw new NeoError("UNAVAILABLE", "This feature is not enabled");
	const dirs = ctx.services.exports;
	if (!dirs) throw new NeoError("UNAVAILABLE", "Exports are not enabled");
	const detail = await machines.driver.get(input.name);
	if (!detail)
		throw new NeoError("NOT_FOUND", `The machine ${input.name} does not exist`);
	const box = detail.box ?? "local";
	if (detail.offline)
		throw new NeoError(
			"UNAVAILABLE",
			`${input.name} is on a box that is away right now; its disk can be exported when the box is back`,
		);
	// A machine that is up is exported from a point-in-time copy libvirt makes while it runs (2c.6).
	const running = detail.state !== "stopped";
	const disk = detail.disks.find((d) => d.target === input.target);
	if (!disk)
		throw new NeoError(
			"NOT_FOUND",
			`${input.name} has no disk ${input.target}`,
		);
	if (!isVmDiskPool(disk.pool) || !disk.volume)
		throw new NeoError(
			"INVALID",
			"Only disks in the neod machine pool can be exported",
		);
	if (disk.format !== "qcow2" && disk.format !== "raw")
		throw new NeoError(
			"INVALID",
			`A disk in the ${disk.format} format cannot be exported`,
		);

	// After an external snapshot the disk is an overlay on a pool file neo may not read (L13): a flattened export would
	// need root, so the owner removes the external snapshots first. The job checks the copy itself as well.
	const snapshots = await machines.driver.snapshots(input.name);
	if (snapshots.some((s) => s.kind === "external"))
		throw new NeoError(
			"CONFLICT",
			`Delete the external snapshots of ${input.name} before exporting its disk`,
		);

	let nasDir: string | null = null;
	// An export "to the NAS" is a snapshot of the backup repository when the host has one (encrypted, the same password and
	// share as the backups); only a host without Docker backups still writes the file to the NAS folder.
	const restic =
		input.destination === "nas"
			? await ctx.services.backups?.exportRepo()
			: null;
	if (input.destination === "nas" && !restic) {
		// A host whose state is locked never writes a plain disk image to the NAS, whatever services it has: without the backup
		// service there is no repository to go to, so the export is refused (the backup service says so itself when it is there).
		if (ctx.services.statelock?.configured && !ctx.services.backups)
			throw new NeoError(
				"UNAVAILABLE",
				"This host keeps its state encrypted: a disk image is not written to the NAS as a plain file, and there is no backup repository to send it to",
			);
		if (
			!ctx.deps.config.features.includes("machines.iso-nas") ||
			!ctx.services.nas
		)
			throw new NeoError("UNAVAILABLE", "The NAS is not enabled");
		nasDir = await ctx.services.nas.folder();
		if (!nasDir)
			throw new NeoError("INVALID", "Set the NAS folder first (Images, NAS)");
		let room: number;
		try {
			room = free(nasDir);
		} catch {
			throw new NeoError("UNAVAILABLE", "The NAS folder cannot be read");
		}
		if (room < disk.allocationBytes)
			throw new NeoError(
				"CONFLICT",
				"There is not enough free space on the NAS",
			);
	}

	await machines.places.readyFor([disk]);
	const release = await machines.hold(input.name, "export", box);
	try {
		// A running machine's copy is written into the machine pool first (and removed before the conversion starts):
		// the pool is asked for that room, on top of the two copies below. Kept until the job has ended, a little more
		// than needed once the copy is gone.
		const scratchBytes = running ? disk.allocationBytes : 0;
		const unscratch = running
			? await machines.guard.check({
					bytes: scratchBytes,
					purpose: "disk",
					...boxNeed(box),
					...poolNeed(disk.pool),
				})
			: () => {};
		try {
			// The copy in staging and the converted file: twice what the disk uses, asked of the file systems the two files
			// really go to (the staging directory and the exports folder or the NAS folder), never of the VM pool.
			const reserveBytes = disk.allocationBytes * 2;
			const unspace = await machines.guard.check({
				bytes: reserveBytes,
				purpose: "export",
				staging: dirs.stagingDir,
				// the converted file of a snapshot export is made in staging too
				output: restic ? dirs.stagingDir : (nasDir ?? dirs.dir),
			});
			try {
				const job = await ctx.services.jobs.start("disk.export", {
					name: input.name,
					...(box === "local" ? {} : { box }),
					target: input.target,
					pool: disk.pool,
					volume: disk.volume,
					sourceFormat: disk.format,
					format: input.format,
					destination: input.destination,
					exportsDir: dirs.dir,
					stagingDir: dirs.stagingDir,
					nasDir,
					...(restic ? { restic } : {}),
					stamp: exportStamp(ctx.deps.clock()),
					reserveBytes,
					...(running ? { running: true, scratchBytes } : {}),
				});
				if (restic) await ctx.services.backups?.givePassword(job.id);
				// The copy and the converted file shrink the reservation as they are written. A running machine's job
				// spends its first progress on the copy in the pool, which is not this room: it keeps the whole reservation.
				if (!running)
					reportWritten(
						ctx.services.jobs,
						job.id,
						unspace,
						exportWritten(reserveBytes),
					);
				holdUntilEnded(ctx.services.jobs, job.id, () => {
					unspace();
					unscratch();
					release();
				});
				return { jobId: job.id };
			} catch (error) {
				unspace();
				throw error;
			}
		} catch (error) {
			unscratch();
			throw error;
		}
	} catch (error) {
		release();
		throw error;
	}
}
