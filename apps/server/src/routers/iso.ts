import { randomUUID } from "node:crypto";
import { vmOn } from "@neo/host";
import {
	ISO_UPLOAD,
	IsoDownloadInput,
	IsoImage,
	IsoListInput,
	IsoNameInput,
	IsoUploadBeginInput,
	IsoUploadBeginResult,
	IsoUploadFinishInput,
	IsoUploadFinishResult,
	IsoUploadIdInput,
	IsoUploadStatus,
	NasEntry,
	NasMount,
	NasSetting,
	NeoError,
	StorageBrowseInput,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { vetDownloadUrl } from "../iso/download.js";
import { listIsos } from "../iso/library.js";
import { holdUntilEnded, reportWritten } from "../machines/create-claims.js";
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
			const box = input?.box ?? "local";
			// The library of a second box has no NAS images (the NAS stays on box 1 for now).
			if (box !== "local")
				return listIsos(
					vmOn(machines.driver, box),
					machines.list().filter((m) => m.box === box),
				);
			// A share that does not answer marks its images and is not asked; listing never re-reads a share.
			return listIsos(
				machines.driver,
				machines.list().filter((m) => m.box === "local"),
				await ctx.services.nas?.listOptions(),
			);
		}),

	upload: router({
		begin: authedProcedure
			.input(IsoUploadBeginInput)
			.output(IsoUploadBeginResult)
			.mutation(async ({ ctx, input }) => {
				const result = await uploadsOf(ctx).begin(input);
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
					const job = await ctx.services.jobs.start("iso.upload", {
						uploadId: input.uploadId,
						name: staged.name,
						file: staged.file,
						sha256: input.sha256,
						...(staged.box ? { box: staged.box } : {}),
					});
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
			const box = input.box ?? "local";
			const library = vmOn(machines.driver, box);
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
			auditMachine(ctx, "iso.delete", input.name);
			return { ok: true as const };
		}),

	download: authedProcedure
		.input(IsoDownloadInput)
		.output(IsoUploadFinishResult)
		.mutation(async ({ ctx, input }) => {
			featureOn(ctx, "machines.iso-url");
			const machines = machinesOf(ctx);
			const uploads = uploadsOf(ctx);
			// An address the filter would refuse is refused now, with the reason; the job judges it again when it connects.
			await vetDownloadUrl(input.url, input.allowLan);
			const box = input.box ?? "local";
			const taken =
				(await vmOn(machines.driver, box).volumes("neo-iso")).some(
					(v) => v.name === input.name,
				) ||
				ctx.services.jobs
					.list({ active: true, kind: "iso.download" })
					.some((j) => j.target === input.name);
			if (taken)
				throw new NeoError(
					"CONFLICT",
					`An image named ${input.name} already exists`,
				);
			// The file may not be larger than the library allows or than the disk has room for (staging plus the copy).
			const room =
				(await machines.guard.headroom?.(box)) ?? ISO_UPLOAD.MAX_BYTES;
			const maxBytes = Math.min(ISO_UPLOAD.MAX_BYTES, room);
			if (maxBytes < 1)
				throw new NeoError(
					"CONFLICT",
					"Not enough free disk space for a download",
				);
			const job = await ctx.services.jobs.start("iso.download", {
				...input,
				dir: uploads.stagingDir,
				maxBytes,
			});
			// The address can carry a token: only the image name goes into the audit trail.
			auditMachine(ctx, "iso.download", input.name);
			return { jobId: job.id };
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
