import { hostname } from "node:os";
import {
	BackupTarget,
	NasEntry,
	NasMount,
	NeoError,
	StorageAddInput,
	StorageBrowseInput,
	StorageLayout,
	StorageNameInput,
	StorageTestInput,
	StorageTestResult,
	StorageUnmountInput,
	StorageUpdateInput,
	UsedFolder,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { defaultBackupTarget } from "../storage/defaults.js";
import { readLayout, saveLayout } from "../storage/layout.js";
import { usedFolders } from "../storage/where.js";
import { authedProcedure, criticalProcedure, router } from "../trpc.js";
import { auditMachine, featureOn } from "./machines.js";
import { Ok } from "./stub.js";

function storageOf(ctx: Context) {
	featureOn(ctx, "settings.storage");
	const storage = ctx.services.storage;
	if (!storage) throw new NeoError("UNAVAILABLE", "Storage is not enabled");
	return storage;
}

export const storageRouter = router({
	/** The storage rule's roles and names (docs/storage-order.md): neod's share, the Home share, display names, the folder of each box. */
	layout: router({
		get: authedProcedure.output(StorageLayout).query(({ ctx }) => {
			storageOf(ctx);
			return readLayout(ctx.deps.db, hostname);
		}),

		/** The share and folder a new VM backup and a new Docker backup start with (null: no layout, the legacy folders stay). */
		defaults: authedProcedure
			.output(
				z.object({
					vms: BackupTarget.nullable(),
					docker: BackupTarget.nullable(),
				}),
			)
			.query(({ ctx }) => {
				storageOf(ctx);
				const layout = readLayout(ctx.deps.db, hostname);
				return {
					vms: defaultBackupTarget(layout, "vms"),
					docker: defaultBackupTarget(layout, "docker"),
				};
			}),

		/** Critical: it decides where new folders of neod go, and what the Files sidebar calls "neod's share" and "Home". */
		set: criticalProcedure
			.input(StorageLayout)
			.output(StorageLayout)
			.mutation(async ({ ctx, input }) => {
				const shares = (await storageOf(ctx).list())
					.filter((m) => m.foreign !== true)
					.map((m) => m.spec.name);
				const saved = saveLayout(
					ctx.deps.db,
					hostname,
					input,
					shares,
					ctx.deps.clock(),
				);
				auditMachine(ctx, "storage.layout.set", "layout");
				return saved;
			}),
	}),

	/** Which folders neod uses, who uses each and where a path is written. */
	where: router({
		list: authedProcedure.output(z.array(UsedFolder)).query(async ({ ctx }) => {
			storageOf(ctx);
			const where = ctx.services.storageWhere;
			if (!where)
				throw new NeoError("UNAVAILABLE", "Folders are not listed here");
			return usedFolders(await where());
		}),
	}),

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
