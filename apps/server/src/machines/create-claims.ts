import { statSync } from "node:fs";
import { join } from "node:path";
import { type BoxId, poolOfPlace, type VmPoolName } from "@neo/shared";
import { DiskExportParams } from "../jobs/kinds/disk-export.js";
import { ImageFromDiskParams } from "../jobs/kinds/image-from-disk.js";
import {
	copiedBytes,
	MachineCreateParams,
} from "../jobs/kinds/machine-create.js";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import { boxNeed, poolNeed, type Release } from "./guard.js";
import type { MachineService } from "./service.js";

/**
 * Keeps what a `machine.create` job claims (its machine name, the source of a clone) until the work of the job is over
 * for good: its row is final AND the unit has stopped. A cancel flips the row at once while the job still undoes what
 * it did, and the name and the source must stay claimed until then.
 */
export function holdUntilEnded(
	jobs: JobService,
	jobId: string,
	release: () => void,
): void {
	let done = false;
	const finish = () => {
		if (done) return;
		done = true;
		release();
	};
	let settling = false;
	jobs.watch(jobId, (view) => {
		if (!isFinal(view.state) || settling) return;
		settling = true;
		jobs.ended(jobId).then(finish, finish);
	});
}

/**
 * Tells the disk guard how much of a job's reserved room is on disk by now, from the job's progress (`writtenAt` maps a
 * percentage to bytes). The reservation shrinks with it, so what the job has written is not counted twice (once as
 * missing free space, once as reserved).
 */
export function reportWritten(
	jobs: JobService,
	jobId: string,
	room: Release,
	writtenAt: (percent: number) => number,
): void {
	if (!room.progress) return;
	let unwatch: (() => void) | undefined;
	let over = false;
	unwatch = jobs.watch(jobId, (view) => {
		if (isFinal(view.state)) {
			over = true;
			unwatch?.();
			return;
		}
		if (typeof view.progress === "number")
			room.progress?.(writtenAt(Math.min(Math.max(view.progress, 0), 100)));
	});
	if (over) unwatch();
}

/** An export writes the staging copy first (half of what it reserved), then the converted file (the progress). */
export const exportWritten =
	(reserveBytes: number) =>
	(percent: number): number =>
		reserveBytes / 2 + (reserveBytes / 2) * (percent / 100);

/** Making an image writes the copy of the disk first, then the image next to it (the progress). */
export const imageWritten = exportWritten;

/** Bytes a file holds on disk (a sparse file counts what it uses); 0 when it is not there. */
function allocated(path: string): number {
	try {
		return statSync(path).blocks * 512;
	} catch {
		return 0;
	}
}

/** Takes a job's room back from the guard; a guard that cannot (or a pool that is gone) leaves the job unguarded. */
async function restoreRoom(
	jobs: JobService,
	jobId: string,
	machines: MachineService,
	reserveBytes: number | undefined,
	where:
		| {
				purpose: "create" | "disk" | "image";
				box?: BoxId;
				pool?: VmPoolName;
		  }
		| { purpose: "export"; staging: string; output: string },
	writtenAt: (percent: number) => number,
	writtenNow: number,
): Promise<Release | undefined> {
	if (reserveBytes === undefined || !machines.guard.restore) return undefined;
	try {
		const room = await machines.guard.restore({
			bytes: reserveBytes,
			writtenBytes: writtenNow,
			...where,
		});
		reportWritten(jobs, jobId, room, writtenAt);
		return room;
	} catch {
		return undefined;
	}
}

/**
 * On start: the create jobs that survived a restart of neo (their units are not children of neo.service) claim their
 * name and their clone source again. Without it the owner could start the source while its disks are being copied, and
 * the job would report a damaged clone as a success. They also take their disk room again (`reserveBytes` of the
 * params, less what the job has written), and so do the export jobs: after a restart a second request would otherwise
 * be told the room is free that these jobs are still filling.
 */
export async function restoreCreateClaims(
	jobs: JobService,
	machines: MachineService,
): Promise<void> {
	for (const { id, params } of jobs.activeParams("machine.create")) {
		const parsed = MachineCreateParams.safeParse(params);
		if (!parsed.success) continue;
		const { name, source, reserveBytes, box, copies = [] } = parsed.data;
		const imageBytes = copies.reduce(
			(sum, c) => sum + (c.there ? 0 : c.bytes),
			0,
		);
		const unreserve = machines.reserveName(name);
		let unhold: (() => void) | null = null;
		if (source.kind === "clone") {
			try {
				// a clone is made on the computer of its source
				unhold = await machines.hold(source.from, "export", box ?? "local");
			} catch {
				// busy for another reason: the job's own check of the source state covers it
			}
		}
		// How much of the disk is written is not known after a restart: the job's progress says it from here on.
		const room = await restoreRoom(
			jobs,
			id,
			machines,
			reserveBytes,
			{
				purpose: "create",
				...boxNeed(box ?? "local"),
				...poolNeed(poolOfPlace(parsed.data.place ?? "system")),
			},
			// with images to copy, the job's percentage counts their bytes only
			(percent) =>
				copies.length > 0 ? 0 : ((reserveBytes ?? 0) * percent) / 100,
			0,
		);
		const image =
			imageBytes > 0
				? await restoreRoom(
						jobs,
						id,
						machines,
						imageBytes,
						{ purpose: "image", ...boxNeed(box ?? "local") },
						(percent) => copiedBytes(copies, percent),
						0,
					)
				: undefined;
		holdUntilEnded(jobs, id, () => {
			unreserve();
			room?.();
			image?.();
			unhold?.();
		});
	}
	// A job that makes an image of a disk holds its machine too, and the room in the staging folder and in the library.
	for (const { id, params } of jobs.activeParams("image.from-disk")) {
		const parsed = ImageFromDiskParams.safeParse(params);
		if (!parsed.success) continue;
		const p = parsed.data;
		const held: (Release | undefined)[] = [];
		try {
			held.push(await machines.hold(p.machine, "export", p.machineBox));
		} catch {
			// busy for another reason: the job looks at the machine again itself
		}
		held.push(
			await restoreRoom(
				jobs,
				id,
				machines,
				p.reserveBytes,
				{
					purpose: "export",
					staging: p.stagingDir,
					output: p.stagingDir,
				},
				imageWritten(p.reserveBytes),
				allocated(join(p.stagingDir, id, "disk.img")) +
					allocated(join(p.stagingDir, id, "image.qcow2")),
			),
			await restoreRoom(
				jobs,
				id,
				machines,
				p.imageBytes,
				{ purpose: "image", ...boxNeed(p.box ?? "local") },
				() => 0,
				0,
			),
		);
		holdUntilEnded(jobs, id, () => {
			for (const give of held) give?.();
		});
	}
	// An export job holds its machine for as long as it runs; its unit outlives a restart of neo too.
	for (const { id, params } of jobs.activeParams("disk.export")) {
		const name = (params as { name?: unknown } | null)?.name;
		if (typeof name !== "string") continue;
		const parsed = DiskExportParams.safeParse(params);
		let unhold: (() => void) | null = null;
		try {
			unhold = await machines.hold(
				name,
				"export",
				parsed.success ? (parsed.data.box ?? "local") : undefined,
			);
		} catch {
			continue;
		}
		let room: Release | undefined;
		if (parsed.success) {
			const p = parsed.data;
			const output =
				p.destination === "nas" && p.nasDir ? p.nasDir : p.exportsDir;
			// What the unit has written so far: the staging copy and the part file of the converted disk.
			const written =
				allocated(join(p.stagingDir, id, "disk.img")) +
				allocated(join(output, `.${id}.part`));
			room = await restoreRoom(
				jobs,
				id,
				machines,
				p.reserveBytes,
				{ purpose: "export", staging: p.stagingDir, output },
				// A running machine's job spends its first progress on the copy in the pool: that is not this room.
				p.running ? () => 0 : exportWritten(p.reserveBytes ?? 0),
				written,
			);
		}
		// The copy of a running machine in the pool: the job may be filling it, nothing is known to be written yet.
		const scratch =
			parsed.success && parsed.data.running
				? await restoreRoom(
						jobs,
						id,
						machines,
						parsed.data.scratchBytes,
						{ purpose: "disk" },
						() => 0,
						0,
					)
				: undefined;
		holdUntilEnded(jobs, id, () => {
			room?.();
			scratch?.();
			unhold?.();
		});
	}
}
