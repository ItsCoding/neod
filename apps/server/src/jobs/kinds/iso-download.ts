import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	ISO_UPLOAD,
	IsoDownloadInput,
	imageNameTaken,
	NeoError,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import { fetchToFile } from "../../iso/download.js";
import { defineJob } from "../service.js";
import {
	boxesOf,
	leftoverNotes,
	undoNeeds,
	vmOfJob,
	whileAway,
} from "./on-box.js";

const Params = IsoDownloadInput.extend({
	/** The staging directory (`NEO_UPLOADS_DIR`); the file is `dl-<jobId>.part` in it. */
	dir: NormalisedAbsolutePath,
	/** The most bytes the download may bring: the library limit and the room the disk guard saw when it was started. */
	maxBytes: z.number().int().min(1).max(ISO_UPLOAD.MAX_BYTES),
});

const MIB = 2 ** 20;
const size = (bytes: number): string =>
	bytes >= 1024 * MIB
		? `${(bytes / 1024 / MIB).toFixed(1)} GB`
		: `${Math.round(bytes / MIB)} MB`;

/**
 * Downloads an image from a URL into the `neo-iso` pool as a raw volume (2b.2). The fetch (SSRF rules, redirects,
 * limits, checksum) is `fetchToFile`; this job stages the file, makes the volume and uploads it. A failure deletes the
 * volume made here and the staging file. Unlike the jobs that read images of unknown origin it is NOT `offline`: it
 * exists to use the network (M-14).
 */
export function createIsoDownloadJob(
	deps: { fetch?: typeof fetchToFile } = {},
) {
	const fetch = deps.fetch ?? fetchToFile;
	return defineJob({
		kind: "iso.download",
		params: Params,
		steps: () => ["Download the file", "Add it to the library"],
		target: (p) => p.name,
		boxes: (p) => boxesOf(p),
		// a stopped download deletes the half-made volume through libvirt
		stopAfter: (p) => undoNeeds(p),
		async run(ctx) {
			const { name, url, dir, maxBytes, allowLan, sha256 } = ctx.params;
			const vm = vmOfJob(ctx.host, ctx.params.box);
			const file = join(dir, `dl-${ctx.id}.part`);
			if ((await vm.volumes("neo-iso")).some((v) => v.name === name))
				throw new Error(imageNameTaken(name));
			// On another box what is made there is written down first: a box that is away when the undo runs gets it removed later.
			const left = leftoverNotes(ctx, ctx.params.box);
			const onBox = boxesOf(ctx.params).length > 0;
			const volume = { kind: "volume" as const, pool: "neo-iso", name };
			let created = false;
			try {
				await mkdir(dir, { recursive: true, mode: 0o700 });
				ctx.step(0, "running");
				ctx.progress(null, "Connecting");
				const got = await fetch(new URL(url), file, {
					allowLan,
					maxBytes,
					signal: ctx.signal,
					...(sha256 ? { expectedSha256: sha256 } : {}),
					onProgress: (sent, total) =>
						ctx.progress(
							total ? Math.floor((sent / total) * 100) : null,
							total
								? `${size(sent)} of ${size(total)}`
								: `${size(sent)} downloaded`,
						),
				});
				ctx.step(0, "done");
				ctx.step(1, "running");
				ctx.progress(null, "Adding the image to the library");
				left.note(volume);
				try {
					await vm.createVolume("neo-iso", name, got.bytes, "raw");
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
				await vm.uploadVolume("neo-iso", name, file);
				// the whole image is there: what the volume looks like now is what the server may remove later, and nothing else
				await left.mark(volume, vm);
				ctx.step(1, "done");
				// finished: nothing of it is left over, whatever happens to the process now
				left.clear(volume);
				return { name, sizeBytes: got.bytes, sha256: got.sha256 };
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
}

export const isoDownloadJob = createIsoDownloadJob();
