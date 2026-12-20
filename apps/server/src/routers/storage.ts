import {
	NasEntry,
	NasMount,
	NeoError,
	StorageAddInput,
	StorageBrowseInput,
	StorageNameInput,
	StorageTestInput,
	StorageTestResult,
	StorageUnmountInput,
	StorageUpdateInput,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import { auditMachine, featureOn } from "./machines.js";
import { Ok } from "./stub.js";

function storageOf(ctx: Context) {
	featureOn(ctx, "settings.storage");
	const storage = ctx.services.storage;
	if (!storage) throw new NeoError("UNAVAILABLE", "Storage is not enabled");
	return storage;
}

export const storageRouter = router({
	mounts: router({
		list: authedProcedure
			.output(z.array(NasMount))
			.query(({ ctx }) => storageOf(ctx).list()),

		add: authedProcedure
			.input(StorageAddInput)
			.output(NasMount)
			.mutation(async ({ ctx, input }) => {
				const mount = await storageOf(ctx).add(input.spec, input.purposes);
				auditMachine(ctx, "storage.mount.add", input.spec.name);
				return mount;
			}),

		update: authedProcedure
			.input(StorageUpdateInput)
			.output(NasMount)
			.mutation(async ({ ctx, input }) => {
				const mount = await storageOf(ctx).update(input.name, input.patch, {
					force: input.force,
				});
				auditMachine(
					ctx,
					input.force ? "storage.mount.update (force)" : "storage.mount.update",
					input.name,
				);
				return mount;
			}),

		remove: authedProcedure
			.input(StorageNameInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await storageOf(ctx).remove(input.name);
				auditMachine(ctx, "storage.mount.remove", input.name);
				return { ok: true as const };
			}),

		mount: authedProcedure
			.input(StorageNameInput)
			.output(NasMount)
			.mutation(async ({ ctx, input }) => {
				const mount = await storageOf(ctx).mount(input.name);
				auditMachine(ctx, "storage.mount.mount", input.name);
				return mount;
			}),

		unmount: authedProcedure
			.input(StorageUnmountInput)
			.output(NasMount)
			.mutation(async ({ ctx, input }) => {
				const mount = await storageOf(ctx).unmount(input.name, {
					force: input.force,
				});
				// The audit has no detail field: a forced unmount gets its own action text.
				auditMachine(
					ctx,
					input.force
						? "storage.mount.unmount (force)"
						: "storage.mount.unmount",
					input.name,
				);
				return mount;
			}),

		/** Mounts the export under a temporary unit and reports; the unit is gone afterwards. A mutation: it changes the host for a moment. */
		test: authedProcedure
			.input(StorageTestInput)
			.output(StorageTestResult)
			.mutation(async ({ ctx, input }) => {
				const result = await storageOf(ctx).test(input);
				auditMachine(
					ctx,
					"storage.mount.test",
					`${input.server}:${input.export}`,
				);
				return result;
			}),

		browse: authedProcedure
			.input(StorageBrowseInput)
			.output(z.array(NasEntry))
			.query(({ ctx, input }) => storageOf(ctx).browse(input.name, input.rel)),
	}),
});
