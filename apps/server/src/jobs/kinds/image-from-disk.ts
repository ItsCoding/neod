import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	DiskTarget,
	DomainName,
	ImageOrigin,
	IsoName,
	imageNameTaken,
	NeoError,
	NormalisedAbsolutePath,
	VmPoolName,
} from "@neo/shared";
import { z } from "zod";
import { readImageHead } from "../../images/heads.js";
import { seenImage } from "../../images/staged.js";
import { defineJob } from "../service.js";
import { type RunTool, toolsOf } from "./machine-create.js";
import {
	boxesOf,
	JobBox,
	leftoverNotes,
	undoNeeds,
	vmOfJob,
	whileAway,
} from "./on-box.js";
import {
	assertOneFile,
	copyStoppedDisk,
	snapshotAdvice,
} from "./stopped-disk.js";

export const ImageFromDiskParams = z.object({
	/** The new image and the box whose library it goes into, called as in the jobs of uploads and downloads. */
	name: IsoName,
	box: JobBox,
	origin: ImageOrigin,
	machine: DomainName,
	/** The box the machine is on; its disk is read there. */
	machineBox: JobBox,
	target: DiskTarget,
	pool: VmPoolName,
	volume: IsoName,
	/** What the machine's definition says, never what the disk looks like: a guest writes the first bytes of a raw one. */
	sourceFormat: z.enum(["qcow2", "raw"]),
	stagingDir: NormalisedAbsolutePath,
	/** What the disk guard reserved in the staging folder and in the library; a restart of neod takes it again. */
	reserveBytes: z.number().int().nonnegative(),
	imageBytes: z.number().int().nonnegative(),
	/** What is in the image, in the server's words (`imageFromDiskPlan`). */
	contains: z.string().max(1000).optional(),
});
export type ImageFromDiskParams = z.infer<typeof ImageFromDiskParams>;

/** The boxes it works on: the machine's, and the one whose library gets the image. */
const boxesOfImage = (p: ImageFromDiskParams) => [
	...new Set([...boxesOf(p), ...boxesOf({ box: p.machineBox })]),
];

/**
 * Makes an image of the library from a disk of a machine that is off: the disk is copied into a staging folder, turned into a compressed
 * QCOW2 file there by `qemu-img` as neo, and added to the library. The disk itself is only read. A guest wrote it, so the job has no
 * network. What it leaves on a cut is a half image, which the library knows as not whole.
 */
export function createImageFromDiskJob(deps: { runTool?: RunTool } = {}) {
	return defineJob<ImageFromDiskParams>({
		kind: "image.from-disk",
		params: ImageFromDiskParams,
		steps: () => ["Copy the disk", "Make the image", "Add it to the library"],
		target: (p) => p.name,
		boxes: boxesOfImage,
		offline: true,
		stopTimeoutSec: 120,
		stopAfter: (p) => undoNeeds(p),
		async run(ctx) {
			const runTool = deps.runTool ?? toolsOf(ctx.host);
			const p = ctx.params;
			const source = vmOfJob(ctx.host, p.machineBox);
			const library = vmOfJob(ctx.host, p.box);
			const stage = join(p.stagingDir, ctx.id);
			const copy = join(stage, "disk.img");
			const made = join(stage, "image.qcow2");
			const left = leftoverNotes(ctx, p.box);
			const volume = {
				kind: "volume" as const,
				pool: "neo-iso",
				name: p.name,
			};
			let created = false;
			try {
				if (p.contains) ctx.log(p.contains);
				await mkdir(stage, { recursive: true, mode: 0o700 });
				ctx.step(0, "running");
				ctx.progress(null, "Copying the disk");
				await copyStoppedDisk(
					source,
					{ machine: p.machine, pool: p.pool, volume: p.volume },
					copy,
					{
						before: `Shut down ${p.machine} before making an image of its disk`,
						after: `${p.machine} was started while its disk was copied; shut it down and try again`,
					},
				);
				await assertOneFile(
					runTool,
					copy,
					p.sourceFormat,
					ctx.signal,
					(why) =>
						`No image can be made of the disk ${p.target} of ${p.machine} (${why}).${snapshotAdvice(why, p.machine)}`,
				);
				ctx.step(0, "done");

				ctx.step(1, "running");
				ctx.progress(0, "Making the image");
				await source.convertImage(
					copy,
					made,
					"qcow2-compressed",
					(percent) =>
						ctx.progress(percent, `Making the image, ${Math.floor(percent)} %`),
					{ sourceFormat: p.sourceFormat, signal: ctx.signal },
				);
				await rm(copy, { force: true });
				// neod's own file, looked at like every other one that gets into the library
				const head = await readImageHead(made, p.name);
				const fileBytes = (await stat(made)).size;
				ctx.step(1, "done");

				ctx.step(2, "running");
				ctx.progress(null, "Adding the image to the library");
				left.note(volume);
				try {
					await library.createVolume("neo-iso", p.name, fileBytes, "raw");
				} catch (error) {
					// the name was taken: that image is someone else's
					if (error instanceof NeoError && error.code === "CONFLICT") {
						left.clear(volume);
						throw new NeoError("CONFLICT", imageNameTaken(p.name));
					}
					throw error;
				}
				created = true;
				await left.mark(volume, library);
				await library.uploadVolume("neo-iso", p.name, made);
				await left.mark(volume, library);
				ctx.step(2, "done");
				left.clear(volume);
				const image = await seenImage(library, p.name, {
					...head,
					compressed: false,
					fileBytes,
				});
				return {
					name: p.name,
					sizeBytes: fileBytes,
					...(image ? { image } : {}),
					...(p.contains ? { contains: p.contains } : {}),
				};
			} catch (error) {
				if (created) {
					const remove = () => library.deleteVolume("neo-iso", p.name);
					const removed = await (boxesOf(p).length > 0
						? whileAway(remove)
						: remove()
					).then(
						() => true,
						() => false,
					);
					if (removed) left.clear(volume);
				}
				throw error;
			} finally {
				await rm(stage, { recursive: true, force: true }).catch(() => {});
			}
		},
	});
}

export const imageFromDiskJob = createImageFromDiskJob();
