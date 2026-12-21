import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	ISO_UPLOAD,
	IsoDownloadInput,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import { fetchToFile } from "../../iso/download.js";
import { defineJob } from "../service.js";
import { boxesOf, vmOfJob } from "./on-box.js";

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
		async run(ctx) {
			const { name, url, dir, maxBytes, allowLan, sha256 } = ctx.params;
			const vm = vmOfJob(ctx.host, ctx.params.box);
			const file = join(dir, `dl-${ctx.id}.part`);
			if ((await vm.volumes("neo-iso")).some((v) => v.name === name))
				throw new Error(`An image named ${name} already exists`);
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
				await vm.createVolume("neo-iso", name, got.bytes, "raw");
				created = true;
				await vm.uploadVolume("neo-iso", name, file);
				ctx.step(1, "done");
				return { name, sizeBytes: got.bytes, sha256: got.sha256 };
			} catch (error) {
				if (created) await vm.deleteVolume("neo-iso", name).catch(() => {});
				throw error;
			} finally {
				await rm(file, { force: true });
			}
		},
	});
}

export const isoDownloadJob = createIsoDownloadJob();
