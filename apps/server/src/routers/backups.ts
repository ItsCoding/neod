import {
	BackupDefaults,
	BackupDefaultsSetInput,
	BackupIdInput,
	BackupListInput,
	BackupMachineInput,
	BackupRunInput,
	BackupScheduleSetInput,
	BoxId,
	FirmwareChoiceInput,
	HeaderBackups,
	JobId,
	MachineBackupSettings,
	NeoError,
	PoolName,
	RestoreInput,
	UnencryptedCopy,
	UnencryptedDeleteInput,
	VmBackup,
	VmDestinationView,
} from "@neo/shared";
import { z } from "zod";
import { startRestore } from "../backups/restore.js";
import {
	deleteUnencrypted,
	listUnencrypted,
	type UnencryptedDeps,
} from "../backups/unencrypted.js";
import type { Context } from "../context.js";
import { readDesktopPrefs } from "../desktop/prefs.js";
import { listHeaderBackups } from "../statelock/header-list.js";
import { authedProcedure, router } from "../trpc.js";
import { backupItemsRouter } from "./backup-items.js";
import { backupServersRouter } from "./backup-servers.js";
import { dockerBackupsRouter } from "./docker-backups.js";
import { icloudRouter } from "./icloud.js";
import { auditMachine, featureOn } from "./machines.js";
import { Ok } from "./stub.js";
import { takeoutRouter } from "./takeout.js";

function backupsOf(ctx: Context) {
	featureOn(ctx, "machines.backups");
	const backups = ctx.services.backups;
	if (!backups) throw new NeoError("UNAVAILABLE", "Backups are not enabled");
	return backups;
}

function unencryptedOf(ctx: Context): UnencryptedDeps {
	const nas = ctx.services.nas;
	return {
		backups: ctx.services.backups,
		nasFolder: async () => (nas ? await nas.folder() : null),
		nasLabel: (dir) => dir.replace(/^\/mnt\/neo\//, ""),
		jobs: ctx.services.jobs,
		regional: () => readDesktopPrefs(ctx.deps.db).regional,
	};
}

export const backupsRouter = router({
	icloud: icloudRouter,
	// The Google Photos import: a Takeout read into a copy of neo's own.
	takeout: takeoutRouter,
	// Docker volume and stack-folder backups (4.4) live under the same prefix as the VM backups.
	docker: dockerBackupsRouter,

	// Every backed-up thing in one list (B1): state, runs, restore points and one restore entry for every kind.
	items: backupItemsRouter,

	// Other servers over SSH (B6): neo's key, the test, the folders and projects to back up.
	servers: backupServersRouter,

	// The encrypted copies of the LUKS header on the backup share (read-only; `sudo neo-unlock passwd` makes them).
	headerBackups: authedProcedure
		.output(HeaderBackups)
		.query(async ({ ctx }) => {
			const settings = await ctx.services.dockerBackups?.settings();
			return listHeaderBackups(settings?.target?.mount ?? null);
		}),

	// Plaintext copies on the NAS that are older than the encrypted repository (old VM backup folders, export images).
	unencrypted: router({
		list: authedProcedure
			.output(z.array(UnencryptedCopy))
			.query(({ ctx }) => listUnencrypted(unencryptedOf(ctx))),

		delete: authedProcedure
			.input(UnencryptedDeleteInput)
			.output(z.object({ jobId: JobId.nullable() }))
			.mutation(async ({ ctx, input }) => {
				const done = await deleteUnencrypted(unencryptedOf(ctx), input);
				auditMachine(ctx, `backup.unencrypted.delete ${input.kind}`, input.id);
				return done;
			}),
	}),

	list: authedProcedure
		.input(BackupListInput)
		.output(z.array(VmBackup))
		.query(({ ctx, input }) => backupsOf(ctx).list(input.machine, input.limit)),

	// Where a new VM backup or export goes: the encrypted repository, the plain folder, or nowhere (with the reason).
	destination: authedProcedure
		.output(VmDestinationView)
		.query(({ ctx }) => backupsOf(ctx).destinationView()),

	// The owner has read the one-time notice that VM backups moved to the repository.
	destinationSeen: authedProcedure.output(Ok).mutation(({ ctx }) => {
		backupsOf(ctx).destinationSeen();
		return { ok: true as const };
	}),

	get: authedProcedure
		.input(BackupIdInput)
		.output(VmBackup)
		.query(({ ctx, input }) => backupsOf(ctx).get(input.id)),

	machine: router({
		/** Starts a backup of one machine now. */
		run: authedProcedure
			.input(BackupRunInput)
			.output(z.object({ backupId: z.string(), jobId: JobId }))
			.mutation(async ({ ctx, input }) => {
				const started = await backupsOf(ctx).run(input, "manual");
				auditMachine(ctx, "backup.run", input.name);
				return started;
			}),
	}),

	schedule: router({
		get: authedProcedure
			.input(BackupMachineInput)
			.output(MachineBackupSettings)
			.query(({ ctx, input }) => backupsOf(ctx).settingsOf(input.name)),

		set: authedProcedure
			.input(BackupScheduleSetInput)
			.output(MachineBackupSettings)
			.mutation(async ({ ctx, input }) => {
				const settings = await backupsOf(ctx).setSchedule(
					input.name,
					input.schedule,
					input.retention,
				);
				auditMachine(
					ctx,
					input.schedule.enabled ? "backup.schedule.on" : "backup.schedule.off",
					input.name,
				);
				return settings;
			}),
	}),

	defaults: router({
		get: authedProcedure
			.output(BackupDefaults)
			.query(({ ctx }) => backupsOf(ctx).defaults()),

		set: authedProcedure
			.input(BackupDefaultsSetInput)
			.output(BackupDefaults)
			.mutation(({ ctx, input }) => {
				const next = backupsOf(ctx).setDefaults(input);
				auditMachine(ctx, "backup.defaults.set", "defaults");
				return next;
			}),
	}),

	/** Restores a backup as a new machine or over the machine it came from (confirmed by typing its name). */
	restore: authedProcedure
		.input(RestoreInput)
		.output(
			z.object({
				jobId: JobId,
				name: z.string(),
				box: BoxId,
				firmware: z.enum(["restore", "fresh"]),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const started = await startRestore(backupsOf(ctx), input);
			// Which machine and whether the UEFI and TPM state came back or is fresh; never file contents.
			auditMachine(
				ctx,
				`backup.restore ${input.mode} firmware=${started.firmware}`,
				started.name,
			);
			return started;
		}),

	/** The files machines left in a pool, with why: after a restore (something still uses them) or after a move of the disk. */
	oldDisks: authedProcedure
		.input(z.object({ machineUuid: z.string().max(64).optional() }))
		.output(
			z.array(
				z.object({
					box: z.string(),
					pool: z.string(),
					volume: z.string(),
					machine: z.string(),
					machineUuid: z.string(),
					why: z.string(),
					since: z.number(),
					/** The size a machine sees; the file takes no more than about that. */
					capacityBytes: z.number().nullable(),
					/** Only the owner removes it; without this it goes when nothing uses it any more. */
					manual: z.boolean().optional(),
				}),
			),
		)
		.query(({ ctx, input }) =>
			backupsOf(ctx)
				.oldDisks()
				.filter(
					(d) => !input.machineUuid || d.machineUuid === input.machineUuid,
				),
		),

	/** Removes an old disk a restore left behind; refused while a machine still holds it. */
	removeOldDisk: authedProcedure
		.input(
			z.object({
				box: BoxId,
				pool: PoolName,
				volume: z.string().min(1).max(200),
			}),
		)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await backupsOf(ctx).removeOldDisk(input.box, input.pool, input.volume);
			auditMachine(ctx, "backup.old-disk.remove", input.volume);
			return { ok: true as const };
		}),

	/**
	 * The owner's choice on the Home item of a restore whose UEFI and TPM state neo left as it was: leave it as it is, or put the kept
	 * earlier state back (confirmed by typing the machine's name). Audited first, like the Home item's reboot, and again when it fails.
	 */
	firmwareChoice: authedProcedure
		.input(FirmwareChoiceInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const backups = backupsOf(ctx);
			const action = `backup.restore.firmware ${input.choice} job=${input.jobId}`;
			auditMachine(ctx, action, input.confirmName);
			try {
				await backups.chooseFirmware(input);
			} catch (error) {
				auditMachine(ctx, `${action} failed`, input.confirmName);
				throw error;
			}
			return { ok: true as const };
		}),

	verify: authedProcedure
		.input(BackupIdInput)
		.output(z.object({ jobId: JobId }))
		.mutation(async ({ ctx, input }) => backupsOf(ctx).verify(input.id)),

	delete: authedProcedure
		.input(BackupIdInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const backups = backupsOf(ctx);
			const name = backups.get(input.id).machineName;
			await backups.delete(input.id);
			auditMachine(ctx, "backup.delete", name);
			return { ok: true as const };
		}),
});
