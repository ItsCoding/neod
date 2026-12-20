import { rm, stat } from "node:fs/promises";
import { basename } from "node:path";
import { IsoName, NormalisedAbsolutePath } from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../service.js";

const Params = z.object({
	uploadId: z.string().regex(/^[a-f0-9]{32}$/),
	name: IsoName,
	/** `<uploads dir>/<uploadId>.part` */
	file: NormalisedAbsolutePath,
	sha256: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
});

/**
 * Copies a staged upload into the `neo-iso` pool as a raw volume. No partial volume is ever left listed: when the copy
 * fails the volume made here is deleted again. The staging file goes in every case.
 */
export const isoUploadJob = defineJob({
	kind: "iso.upload",
	params: Params,
	steps: () => ["Create the image", "Copy the upload"],
	target: (p) => p.name,
	async run(ctx) {
		const { name, file, uploadId } = ctx.params;
		if (basename(file) !== `${uploadId}.part`)
			throw new Error("the staging file does not belong to this upload");
		const vm = ctx.host.vm;
		let created = false;
		try {
			const size = (await stat(file)).size;
			ctx.step(0, "running");
			ctx.progress(null, "Creating the image");
			await vm.createVolume("neo-iso", name, size, "raw");
			created = true;
			ctx.step(0, "done");
			ctx.step(1, "running");
			ctx.progress(null, "Copying the upload into the library");
			await vm.uploadVolume("neo-iso", name, file);
			ctx.step(1, "done");
			return { name, sizeBytes: size };
		} catch (error) {
			if (created) await vm.deleteVolume("neo-iso", name).catch(() => {});
			throw error;
		} finally {
			await rm(file, { force: true });
		}
	},
});
