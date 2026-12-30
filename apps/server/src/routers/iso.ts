import { randomUUID } from "node:crypto";
import { vmOn } from "@neo/host";
import {
	type BoxId,
	ImageFromDiskInput,
	ImageFromDiskPlan,
	ImageFromDiskPlanInput,
	ImageFromDiskStarted,
	ISO_UPLOAD,
	IsoDownloadInput,
	IsoImage,
	IsoListInput,
	IsoName,
	IsoNameInput,
	IsoUploadBeginInput,
	IsoUploadBeginResult,
	IsoUploadFinishInput,
	IsoUploadFinishResult,
	IsoUploadIdInput,
	IsoUploadStatus,
	imageNameTaken,
	NasEntry,
	NasMount,
	NasSetting,
	NeoError,
	READY_SYSTEMS,
	ReadyArch,
	ReadyGetInput,
	ReadyListInput,
	type ReadySystemId,
	ReadySystemView,
	readyCheckText,
	readyImageName,
	StorageBrowseInput,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { readDesktopPrefs } from "../desktop/prefs.js";
import { imageFromDiskPlan } from "../images/identity.js";
import { readySystem } from "../images/ready.js";
import {
	describeImage,
	forgetImageRecord,
	imageRecord,
	machinesFromImages,
	newestList,
} from "../images/records.js";
import { assertNoSeed } from "../images/seed-volumes.js";
import { startImageFromDisk } from "../images/start-from-disk.js";
import { vetDownloadUrl } from "../iso/download.js";
import { listIsos } from "../iso/library.js";
import { newJobId } from "../jobs/service.js";
import { holdUntilEnded, reportWritten } from "../machines/create-claims.js";
import {
	boxNameOf,
	dropImageCopies,
	forgetImage,
	imageRefusal,
	imageUse,
	noteImageAdd,
} from "../machines/image-copies.js";
import { authedProcedure, router } from "../trpc.js";
import { auditMachine, featureOn, machinesOf } from "./machines.js";
import { Ok } from "./stub.js";

/** The upload store, or UNAVAILABLE when machines are not enabled. */
function uploadsOf(ctx: Context) {
	machinesOf(ctx);
	const uploads = ctx.services.uploads;
	if (!uploads) throw new NeoError("UNAVAILABLE", "Machines are not enabled");
	return uploads;
}

/**
 * Starts an upload or a download. One to this server is written down first: should it break off and leave its file, that file
 * is known not to be whole.
 */
async function startAdd(
	ctx: Context,
	kind: "iso.upload" | "iso.download" | "image.from-disk",
	params: Record<string, unknown>,
	place: { box: BoxId; name: string },
) {
	const id = newJobId();
	if (place.box === "local")
		noteImageAdd(ctx.deps.db, id, place, ctx.deps.clock());
	try {
		return await ctx.services.jobs.start(kind, params, id);
	} catch (error) {
		dropImageCopies(ctx.deps.db, id, ctx.deps.clock());
		throw error;
	}
}

/** A name that a job is writing into that box's library is not free for another file. */
function assertNameFree(ctx: Context, box: BoxId, name: string): void {
	const use = imageUse(ctx.deps.db, ctx.services.jobs, { box, name });
	if (use === "copying" || use === "adding")
		throw imageRefusal(use, name, boxNameOf(ctx.services.boxes, box));
}

/** Refuses a name that the library has, or that a job is writing; what was said about an earlier file of that name is over then. */
async function claimName(
	ctx: Context,
	{ box, name }: { box: BoxId; name: string },
): Promise<void> {
	assertNoSeed(name);
	const taken =
		(await vmOn(machinesOf(ctx).driver, box).volumes("neo-iso")).some(
			(v) => v.name === name,
		) ||
		(["iso.download", "image.from-disk"] as const).some((kind) =>
			ctx.services.jobs
				.list({ active: true, kind })
				.some((j) => j.target === name),
		);
	if (taken) throw new NeoError("CONFLICT", imageNameTaken(name));
	assertNameFree(ctx, box, name);
	forgetImage(ctx.deps.db, ctx.services.jobs, { box, name }, ctx.deps.clock());
}

/** Starts the job that fetches a file into the library as `name`; `what` says which file, and is the job's. */
async function startDownload(
	ctx: Context,
	{ name, box = "local" }: { name: string; box?: BoxId | undefined },
	what: Record<string, unknown>,
) {
	const machines = machinesOf(ctx);
	const uploads = uploadsOf(ctx);
	await claimName(ctx, { box, name });
	// The file may not be larger than the library allows or than the disk has room for (staging plus the copy).
	const room = (await machines.guard.headroom?.(box)) ?? ISO_UPLOAD.MAX_BYTES;
	const maxBytes = Math.min(ISO_UPLOAD.MAX_BYTES, room);
	if (maxBytes < 1)
		throw new NeoError("CONFLICT", "Not enough free disk space for a download");
	return startAdd(
		ctx,
		"iso.download",
		{ ...what, dir: uploads.stagingDir, maxBytes },
		{ box, name },
	);
}

/** The processor of a box, as the ready systems know it. */
async function readyArchOf(
	ctx: Context,
	box: BoxId,
): Promise<ReadyArch | null> {
	const { arch } = await vmOn(machinesOf(ctx).driver, box).capabilities();
	const parsed = ReadyArch.safeParse(arch);
	return parsed.success ? parsed.data : null;
}

function nasOf(ctx: Context) {
	featureOn(ctx, "machines.iso-nas");
	machinesOf(ctx);
	const nas = ctx.services.nas;
	if (!nas) throw new NeoError("UNAVAILABLE", "Machines are not enabled");
	return nas;
}

// The 2a.7 contract: the bodies are filled by 2a.10, 2a.22 and 2b.2. The chunks themselves travel on
// `PUT /upload/iso/<uploadId>` (see ISO_UPLOAD), not through tRPC.
export const isoRouter = router({
	list: authedProcedure
		.input(IsoListInput)
		.output(z.array(IsoImage))
		.query(async ({ ctx, input }) => {
			const machines = machinesOf(ctx);
			const madeFrom = machinesFromImages(ctx.deps.db, machines.list());
			const libraryOf = async (box: BoxId): Promise<IsoImage[]> => {
				const images =
					// The library of a second box has no NAS images (the NAS stays on box 1 for now).
					box !== "local"
						? await listIsos(
								vmOn(machines.driver, box),
								machines.list().filter((m) => m.box === box),
							)
						: // A share that does not answer marks its images and is not asked; listing never re-reads a share.
							await listIsos(
								machines.driver,
								machines.list().filter((m) => m.box === "local"),
								await ctx.services.nas?.listOptions(),
							);
				// what neod found in it, which machines came from it, and whether it is whole
				return images.map((found) => {
					const image = {
						...describeImage(
							found,
							found.pool === "neo-iso"
								? imageRecord(ctx.deps.db, box, {
										name: found.name,
										capacityBytes: found.sizeBytes,
										mtime: found.addedAt,
									})
								: null,
						),
						usedBy: [...found.usedBy, ...madeFrom(box, found)],
					};
					if (image.pool !== "neo-iso") return image;
					const use = imageUse(ctx.deps.db, ctx.services.jobs, {
						box,
						name: image.name,
					});
					if (use === "copying" || use === "adding")
						return { ...image, copying: true };
					if (use === "incomplete") return { ...image, incomplete: true };
					return image;
				});
			};
			if (!input?.boxes) return libraryOf(input?.box ?? "local");
			const boxes: BoxId[] = [
				...new Set<BoxId>([
					"local",
					...(ctx.services.boxes?.list().map((b) => b.id) ?? []),
				]),
			];
			const libraries = await Promise.all(
				boxes.map(async (box) => {
					if (box === "local") return libraryOf(box);
					// Another box never takes the list of this one away. Asked for by itself (`box`) it says what is wrong,
					// which is how the panel and the Assistant name a box whose library could not be read.
					try {
						return (await libraryOf(box)).map((image) => ({ ...image, box }));
					} catch (error) {
						ctx.services.warn?.(
							`the library of box ${box} could not be read (${error instanceof NeoError ? error.code : error instanceof Error ? error.name : "unknown"})`,
						);
						return [];
					}
				}),
			);
			return libraries
				.flat()
				.sort(
					(a, b) =>
						a.name.localeCompare(b.name) ||
						(a.box ?? "").localeCompare(b.box ?? ""),
				);
		}),

	upload: router({
		begin: authedProcedure
			.input(IsoUploadBeginInput)
			.output(IsoUploadBeginResult)
			.mutation(async ({ ctx, input }) => {
				const box = input.box ?? "local";
				assertNoSeed(input.name);
				assertNameFree(ctx, box, input.name);
				const result = await uploadsOf(ctx).begin(input);
				// the name was free: what was said about an earlier copy of that name is over
				forgetImage(
					ctx.deps.db,
					ctx.services.jobs,
					{ box, name: input.name },
					ctx.deps.clock(),
				);
				auditMachine(ctx, "iso.upload.begin", input.name);
				return result;
			}),
		status: authedProcedure
			.input(IsoUploadIdInput)
			.output(IsoUploadStatus)
			.query(({ ctx, input }) => uploadsOf(ctx).status(input.uploadId)),
		finish: authedProcedure
			.input(IsoUploadFinishInput)
			.output(IsoUploadFinishResult)
			.mutation(async ({ ctx, input }) => {
				const uploads = uploadsOf(ctx);
				const staged = await uploads.finish(input.uploadId, input.sha256);
				try {
					const job = await startAdd(
						ctx,
						"iso.upload",
						{
							uploadId: input.uploadId,
							name: staged.name,
							file: staged.file,
							sha256: input.sha256,
							...(staged.box ? { box: staged.box } : {}),
						},
						{ box: staged.box ?? "local", name: staged.name },
					);
					// The library copy needs room until the job has ended, less what it has copied by now.
					const room = uploads.room(input.uploadId);
					if (room)
						reportWritten(
							ctx.services.jobs,
							job.id,
							room,
							(percent) =>
								staged.sizeBytes + (staged.sizeBytes * percent) / 100,
						);
					holdUntilEnded(ctx.services.jobs, job.id, () =>
						uploads.releaseSpace(input.uploadId),
					);
					auditMachine(ctx, "iso.upload.finish", staged.name);
					return { jobId: job.id };
				} catch (error) {
					await uploads.reopen(input.uploadId);
					throw error;
				}
			}),
		abort: authedProcedure
			.input(IsoUploadIdInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await uploadsOf(ctx).abort(input.uploadId);
				auditMachine(ctx, "iso.upload.abort", input.uploadId);
				return { ok: true as const };
			}),
	}),

	delete: authedProcedure
		.input(IsoNameInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const machines = machinesOf(ctx);
			if (input.pool !== "neo-iso")
				throw new NeoError(
					"INVALID",
					"Images on the NAS are removed on the NAS",
				);
			assertNoSeed(input.name);
			const box = input.box ?? "local";
			const library = vmOn(machines.driver, box);
			const use = imageUse(ctx.deps.db, ctx.services.jobs, {
				box,
				name: input.name,
			});
			if (use === "adding")
				throw imageRefusal(use, input.name, boxNameOf(ctx.services.boxes, box));
			if (use === "copying" || use === "reading")
				throw new NeoError(
					"CONFLICT",
					`${input.name} is being ${use === "copying" ? "copied" : "read"} for a new machine. Wait until that job has finished`,
				);
			const image = (
				await listIsos(
					library,
					machines.list().filter((m) => m.box === box),
					box === "local" ? await ctx.services.nas?.listOptions() : undefined,
				)
			).find((i) => i.name === input.name && i.pool === input.pool);
			if (!image)
				throw new NeoError("NOT_FOUND", `No image named ${input.name}`);
			const state = (name: string) =>
				machines.list().find((m) => m.name === name)?.state;
			const running = image.usedBy.filter(
				(u) => state(u.machine) !== "stopped",
			);
			if (running.length > 0)
				throw new NeoError(
					"CONFLICT",
					`Eject it from ${running.map((u) => u.machine).join(", ")} first`,
				);
			// Stopped machines that still list the image lose it from their CD drive.
			for (const user of image.usedBy) {
				await machines.run(user.machine, "cdrom", randomUUID(), async () => {
					const detail = await machines.driver.get(user.machine);
					for (const cd of detail?.cdroms ?? [])
						if (cd.image?.pool === "neo-iso" && cd.image.volume === input.name)
							await machines.driver.setCdrom(user.machine, cd.target, null);
				});
			}
			await library.deleteVolume("neo-iso", input.name);
			forgetImage(
				ctx.deps.db,
				ctx.services.jobs,
				{ box, name: input.name },
				ctx.deps.clock(),
			);
			forgetImageRecord(ctx.deps.db, { box, name: input.name });
			auditMachine(ctx, "iso.delete", input.name);
			return { ok: true as const };
		}),

	download: authedProcedure
		.input(IsoDownloadInput)
		.output(IsoUploadFinishResult)
		.mutation(async ({ ctx, input }) => {
			featureOn(ctx, "machines.iso-url");
			machinesOf(ctx);
			// An address the filter would refuse is refused now, with the reason; the job judges it again when it connects.
			await vetDownloadUrl(input.url, input.allowLan);
			const job = await startDownload(ctx, input, { ...input });
			// The address can carry a token: only the image name goes into the audit trail.
			auditMachine(ctx, "iso.download", input.name);
			return { jobId: job.id };
		}),

	/** An image from a disk of a machine that is off. The disk itself stays as it is. */
	/** What an image of this machine's disk holds, and what to run before it is made. */
	fromDiskPlan: authedProcedure
		.input(ImageFromDiskPlanInput)
		.output(ImageFromDiskPlan)
		.query(async ({ ctx, input }) => {
			const { name, os } = await machinesOf(ctx).get(input.machine);
			return imageFromDiskPlan(name, os.family);
		}),
	fromDisk: authedProcedure
		.input(ImageFromDiskInput)
		.output(ImageFromDiskStarted)
		.mutation(async ({ ctx, input }) => {
			const result = await startImageFromDisk(
				ctx,
				machinesOf(ctx),
				input,
				async (params, place) => {
					await claimName(ctx, place);
					return startAdd(ctx, "image.from-disk", params, place);
				},
			);
			auditMachine(
				ctx,
				"iso.from-disk",
				`${input.name} from ${input.machine} ${input.target}`,
			);
			return result;
		}),

	/** Ready systems: cloud images from their makers' servers. */
	ready: router({
		/** What the box can run; nothing is asked of a maker's server. */
		list: authedProcedure
			.input(ReadyListInput)
			.output(z.array(ReadySystemView))
			.query(async ({ ctx, input }) => {
				featureOn(ctx, "machines.iso-url");
				const box = input?.box ?? "local";
				const arch = await readyArchOf(ctx, box);
				if (!arch) return [];
				const listDate = (system: ReadySystemId) => {
					const at = newestList(ctx.deps.db, { system, arch });
					return at === undefined
						? null
						: new Date(at).toISOString().slice(0, 10);
				};
				const volumes = await vmOn(machinesOf(ctx).driver, box).volumes(
					"neo-iso",
				);
				const fetched = volumes
					.flatMap((volume) => {
						const record = imageRecord(ctx.deps.db, box, volume);
						return record?.origin === "ready" ? [record] : [];
					})
					.sort((a, b) => b.checkedAt - a.checkedAt);
				return READY_SYSTEMS.map((system) => ({
					id: system.id,
					label: system.label,
					host: new URL(system.folder).hostname,
					signed: system.signature !== null,
					check: readyCheckText(system),
					listDate: listDate(system.id),
					have: fetched
						.filter((record) => record.originRef === system.id)
						.map(({ name, makerDate }) => ({ name, makerDate })),
				}));
			}),
		/** Fetches the newest build into the library, under a name with today's day. */
		get: authedProcedure
			.input(ReadyGetInput)
			.output(IsoUploadFinishResult.extend({ name: IsoName }))
			.mutation(async ({ ctx, input }) => {
				featureOn(ctx, "machines.iso-url");
				const box = input.box ?? "local";
				const arch = await readyArchOf(ctx, box);
				if (!arch)
					throw new NeoError(
						"INVALID",
						"There are no ready systems for the processor of this computer",
					);
				const day = new Date(ctx.deps.clock())
					.toISOString()
					.slice(0, 10)
					.replaceAll("-", "");
				const name = readyImageName(readySystem(input.id), arch, day);
				const job = await startDownload(
					ctx,
					{ name, box },
					{
						ready: input.id,
						arch,
						name,
						newest: newestList(ctx.deps.db, { system: input.id, arch }),
						regional: readDesktopPrefs(ctx.deps.db).regional,
						...(box === "local" ? {} : { box }),
						origin: { kind: "ready", ref: input.id },
					},
				);
				auditMachine(ctx, "iso.ready.get", name);
				return { jobId: job.id, name };
			}),
	}),

	nas: router({
		get: authedProcedure
			.output(NasSetting)
			.query(({ ctx }) => nasOf(ctx).get()),
		set: authedProcedure
			.input(NasSetting)
			.output(NasSetting)
			.mutation(async ({ ctx, input }) => {
				const result = await nasOf(ctx).set(input);
				auditMachine(
					ctx,
					"iso.nas.set",
					result.mount === null
						? "none"
						: `${result.mount}:/${result.folder}${result.includeSubfolders ? " +subfolders" : ""}`,
				);
				return result;
			}),
		shares: authedProcedure
			.output(z.array(NasMount))
			.query(({ ctx }) => nasOf(ctx).shares()),
		browse: authedProcedure
			.input(StorageBrowseInput)
			.output(z.array(NasEntry))
			.query(({ ctx, input }) => nasOf(ctx).browse(input.name, input.rel)),
		/** The explicit library refresh: re-lists the subfolders and re-reads the NAS pools. */
		refresh: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
			await nasOf(ctx).refresh();
			return { ok: true as const };
		}),
	}),
});
