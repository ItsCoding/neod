import {
	type BoxId,
	type ImageFromDiskInput,
	type ImageFromDiskPlan,
	isVmDiskPool,
	NeoError,
} from "@neo/shared";
import type { Context } from "../context.js";
import {
	holdUntilEnded,
	imageWritten,
	reportWritten,
} from "../machines/create-claims.js";
import { boxNeed, type Release } from "../machines/guard.js";
import type { MachineService } from "../machines/service.js";
import { imageFromDiskPlan } from "./identity.js";

/**
 * Starts the job that makes an image of the library from a disk of a machine. Everything that can be said before is said here; the
 * machine is held for the whole job (it cannot be started meanwhile), and the room for the two files in the staging folder and for the
 * image in the library is reserved. `add` starts the job, once the name in the library was found free.
 */
export async function startImageFromDisk(
	ctx: Context,
	machines: MachineService,
	input: ImageFromDiskInput,
	add: (
		params: Record<string, unknown>,
		place: { box: BoxId; name: string },
	) => Promise<{ id: string }>,
): Promise<{ jobId: string; plan: ImageFromDiskPlan }> {
	const dirs = ctx.services.exports;
	if (!dirs) throw new NeoError("UNAVAILABLE", "Exports are not enabled");
	const { machine, target, name } = input;
	const detail = await machines.driver.get(machine);
	if (!detail)
		throw new NeoError("NOT_FOUND", `The machine ${machine} does not exist`);
	const from = detail.box ?? "local";
	const box = input.box ?? from;
	if (detail.offline)
		throw new NeoError(
			"UNAVAILABLE",
			`${machine} is on a box that is away right now`,
		);
	if (detail.state !== "stopped")
		throw new NeoError(
			"CONFLICT",
			`Shut down ${machine} before making an image of its disk`,
		);
	const disk = detail.disks.find((d) => d.target === target);
	if (!disk)
		throw new NeoError("NOT_FOUND", `${machine} has no disk ${target}`);
	if (
		!isVmDiskPool(disk.pool) ||
		!disk.volume ||
		(disk.format !== "qcow2" && disk.format !== "raw")
	)
		throw new NeoError(
			"INVALID",
			"An image can be made of disks in the neod machine storage only",
		);
	// a disk with an external snapshot is only the part that changed since
	const snapshots = await machines.driver.snapshots(machine);
	if (snapshots.some((s) => s.kind === "external"))
		throw new NeoError(
			"CONFLICT",
			`Delete the external snapshots of ${machine} before making an image of its disk`,
		);
	await machines.places.readyFor([disk]);
	await machines.assertSettled(machine, "an image of its disk");

	const held: Release[] = [await machines.hold(machine, "export", from)];
	const release = () => {
		for (const give of held.splice(0)) give();
	};
	try {
		// the copy and the image next to it, then the image in the library
		const reserveBytes = disk.allocationBytes * 2;
		const imageBytes = disk.allocationBytes;
		const staging = await machines.guard.check({
			bytes: reserveBytes,
			purpose: "export",
			staging: dirs.stagingDir,
			output: dirs.stagingDir,
		});
		held.push(staging);
		held.push(
			await machines.guard.check({
				bytes: imageBytes,
				purpose: "image",
				...boxNeed(box),
			}),
		);
		const plan = imageFromDiskPlan(machine, detail.os.family);
		const job = await add(
			{
				name,
				...(box === "local" ? {} : { box }),
				origin: { kind: "machine", ref: machine },
				machine,
				...(from === "local" ? {} : { machineBox: from }),
				target,
				pool: disk.pool,
				volume: disk.volume,
				sourceFormat: disk.format,
				stagingDir: dirs.stagingDir,
				reserveBytes,
				imageBytes,
				contains: plan.contains,
			},
			{ box, name },
		);
		reportWritten(
			ctx.services.jobs,
			job.id,
			staging,
			imageWritten(reserveBytes),
		);
		holdUntilEnded(ctx.services.jobs, job.id, release);
		return { jobId: job.id, plan };
	} catch (error) {
		release();
		throw error;
	}
}
