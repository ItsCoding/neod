import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	defaultDesktopPrefs,
	ImageOrigin,
	ISO_UPLOAD,
	IsoDownloadInput,
	IsoName,
	imageNameTaken,
	NeoError,
	NormalisedAbsolutePath,
	ReadyArch,
	ReadySystemId,
	Regional,
} from "@neo/shared";
import { z } from "zod";
import { fetchReady, listAge } from "../../images/ready.js";
import { checkStagedImage, seenImage } from "../../images/staged.js";
import { fetchToFile } from "../../iso/download.js";
import { defineJob } from "../service.js";
import {
	boxesOf,
	JobBox,
	leftoverNotes,
	undoNeeds,
	vmOfJob,
	whileAway,
} from "./on-box.js";

const Staged = {
	/** The staging directory (`NEO_UPLOADS_DIR`); the file is `dl-<jobId>.part` in it. */
	dir: NormalisedAbsolutePath,
	/** The most bytes the download may bring: the library limit and the room the disk guard saw when it was started. */
	maxBytes: z.number().int().min(1).max(ISO_UPLOAD.MAX_BYTES),
};
const Params = z.union([
	/** A ready system of the list in the code: it has no address here, the job makes it. */
	z.object({
		...Staged,
		ready: ReadySystemId,
		arch: ReadyArch,
		name: IsoName,
		box: JobBox,
		origin: ImageOrigin,
		/** The time of the newest list of it that neod has used: an older one is refused. */
		newest: z.number().int().optional(),
		/** The owner's form of a date, for the log and the reason. */
		regional: Regional.default(() => defaultDesktopPrefs().regional),
	}),
	IsoDownloadInput.extend(Staged),
]);
type Params = z.infer<typeof Params>;

const MIB = 2 ** 20;
const size = (bytes: number): string =>
	bytes >= 1024 * MIB
		? `${(bytes / 1024 / MIB).toFixed(1)} GB`
		: `${Math.round(bytes / MIB)} MB`;

/**
 * Downloads an image from a URL, or a ready system from its maker (`images/ready.ts`), into the `neo-iso` pool as a raw volume (2b.2). The fetch (SSRF rules, redirects,
 * limits, checksum) is `fetchToFile`; this job stages the file, looks at a disk image (`images/heads.ts`: one that names other files never
 * gets into the library), makes the volume and uploads it. A failure deletes the
 * volume made here and the staging file. Unlike the jobs that read images of unknown origin it is NOT `offline`: it
 * exists to use the network (M-14).
 */
export function createIsoDownloadJob(
	deps: { fetch?: typeof fetchToFile; now?: () => number } = {},
) {
	const fetch = deps.fetch ?? fetchToFile;
	const now = deps.now ?? Date.now;
	return defineJob<Params>({
		kind: "iso.download",
		params: Params,
		steps: (p) => [
			...("ready" in p ? ["Check the maker's list"] : []),
			"Download the file",
			"Add it to the library",
		],
		target: (p) => p.name,
		boxes: (p) => boxesOf(p),
		// a stopped download deletes the half-made volume through libvirt
		stopAfter: (p) => undoNeeds(p),
		async run(ctx) {
			const p = ctx.params;
			const { name, dir, maxBytes } = p;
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
				const onProgress = (sent: number, total: number | null) =>
					ctx.progress(
						total ? Math.floor((sent / total) * 100) : null,
						total
							? `${size(sent)} of ${size(total)}`
							: `${size(sent)} downloaded`,
					);
				const common = { maxBytes, signal: ctx.signal, onProgress };
				const adding = "ready" in p ? 2 : 1;
				const got: Awaited<ReturnType<typeof fetchToFile>> & {
					listAt?: number | null;
				} =
					"ready" in p
						? await fetchReady(p.ready, p.arch, file, {
								...common,
								fetch,
								dir,
								id: ctx.id,
								now,
								newest: p.newest,
								regional: p.regional,
								onList: () => {
									ctx.step(0, "done");
									ctx.step(1, "running");
								},
							})
						: await fetch(new URL(p.url), file, {
								...common,
								allowLan: p.allowLan,
								...(p.sha256
									? { expected: { algo: "sha256", hex: p.sha256 } }
									: {}),
							});
				const listAt = got.listAt ?? null;
				if (listAt !== null && "ready" in p)
					ctx.log(listAge(listAt, now(), p.regional));
				ctx.step(adding - 1, "done");
				ctx.step(adding, "running");
				ctx.progress(null, "Checking the image");
				const checked = await checkStagedImage(file, name);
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
				ctx.step(adding, "done");
				// finished: nothing of it is left over, whatever happens to the process now
				left.clear(volume);
				const image = await seenImage(vm, name, checked);
				return {
					name,
					sizeBytes: got.bytes,
					sha256: got.sha256,
					...(image ? { image } : {}),
					...(listAt !== null ? { listAt } : {}),
					...("ready" in p && got.lastModified
						? {
								makerDate: new Date(got.lastModified)
									.toISOString()
									.slice(0, 10),
							}
						: {}),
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
}

export const isoDownloadJob = createIsoDownloadJob();
