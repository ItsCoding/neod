import { rm, stat } from "node:fs/promises";
import { basename } from "node:path";
import {
	IsoName,
	imageNameTaken,
	NeoError,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import { checkStagedImage, seenImage } from "../../images/staged.js";
import { defineJob } from "../service.js";
import {
	boxesOf,
	JobBox,
	leftoverNotes,
	undoNeeds,
	vmOfJob,
	whileAway,
} from "./on-box.js";

const Params = z.object({
	uploadId: z.string().regex(/^[a-f0-9]{32}$/),
	name: IsoName,
	/** `<uploads dir>/<uploadId>.part` */
	file: NormalisedAbsolutePath,
	sha256: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	/** The box whose library the image goes into; absent means this server. */
	box: JobBox,
});

/**
 * Copies a staged upload into the `neo-iso` pool as a raw volume. A disk image is looked at first (`images/heads.ts`): one that names
 * other files never gets there. No partial volume is ever left listed: when the copy
 * fails the volume made here is deleted again. The staging file goes in every case.
 */
export const isoUploadJob = defineJob({
	kind: "iso.upload",
	params: Params,
	steps: () => ["Create the image", "Copy the upload"],
	target: (p) => p.name,
	boxes: (p) => boxesOf(p),
	// a stopped upload deletes the half-made volume through libvirt
	stopAfter: (p) => undoNeeds(p),
	async run(ctx) {
		const { name, file, uploadId, sha256 } = ctx.params;
		if (basename(file) !== `${uploadId}.part`)
			throw new Error("the staging file does not belong to this upload");
		const vm = vmOfJob(ctx.host, ctx.params.box);
		// On another box what is made there is written down first: a box that is away when the undo runs gets it removed later.
		const left = leftoverNotes(ctx, ctx.params.box);
		const onBox = boxesOf(ctx.params).length > 0;
		const volume = { kind: "volume" as const, pool: "neo-iso", name };
		let created = false;
		try {
			const size = (await stat(file)).size;
			ctx.step(0, "running");
			ctx.progress(null, "Checking the image");
			const checked = await checkStagedImage(file, name);
			ctx.progress(null, "Creating the image");
			left.note(volume);
			try {
				await vm.createVolume("neo-iso", name, size, "raw");
			} catch (error) {
				// the name was taken: that image is someone else's
				if (error instanceof NeoError && error.code === "CONFLICT") {
					left.clear(volume);
					throw new NeoError("CONFLICT", imageNameTaken(name));
				}
				throw error;
			}
			created = true;
			// empty as the box made it: a job that is killed before it wrote anything leaves a volume that is known to be nobody's
			await left.mark(volume, vm);
			ctx.step(0, "done");
			ctx.step(1, "running");
			ctx.progress(null, "Copying the upload into the library");
			await vm.uploadVolume("neo-iso", name, file);
			// the whole image is there: what the volume looks like now is what the server may remove later, and nothing else
			await left.mark(volume, vm);
			ctx.step(1, "done");
			// finished: nothing of it is left over, whatever happens to the process now
			left.clear(volume);
			const image = await seenImage(vm, name, checked);
			return {
				name,
				sizeBytes: size,
				...(sha256 ? { sha256 } : {}),
				...(image ? { image } : {}),
			};
		} catch (error) {
			if (created) {
				const remove = () => vm.deleteVolume("neo-iso", name);
				const removed = await (onBox ? whileAway(remove) : remove()).then(
					() => true,
					() => false,
				);
				if (removed) left.clear(volume);
			}
			throw error;
		} finally {
			await rm(file, { force: true });
		}
	},
});
