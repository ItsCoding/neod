import {
	DockerBackupNowInput,
	DockerBackupRun,
	DockerBackupRunsInput,
	DockerBackupSettings,
	DockerBackupSettingsPatch,
	DockerJobResult,
	DockerRestoreInput,
	DockerRestorePointsInput,
	NeoError,
	PasswordRevealInput,
	RestorePoint,
	StackBackupConfig,
	StackBackupInput,
	StackRefInput,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import { Ok } from "./stub.js";

// Docker volume and stack-folder backups (4.4), mounted by `routers/backups.ts` as `backups.docker`. The repository
// password is shown only right after the repository is made and then on request, and both need a login no older than
// five minutes (the same rule as the secrets of a stack).

function backupsOf(ctx: Context) {
	if (!ctx.deps.config.features.includes("docker.backups"))
		throw new NeoError("UNAVAILABLE", "Docker backups are not enabled");
	const backups = ctx.services.dockerBackups;
	if (!backups)
		throw new NeoError("UNAVAILABLE", "Docker backups are not enabled");
	return backups;
}

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

export const dockerBackupsRouter = router({
	get: authedProcedure
		.output(DockerBackupSettings)
		.query(({ ctx }) => backupsOf(ctx).settings()),

	update: authedProcedure
		.input(DockerBackupSettingsPatch)
		.output(DockerBackupSettings)
		.mutation(async ({ ctx, input }) => {
			const result = await backupsOf(ctx).update(input);
			audit(ctx, "backup.docker.settings", "docker");
			return result;
		}),

	// The password is made here and shown once; it is sealed in the vault and never logged.
	initRepository: authedProcedure
		.output(z.object({ password: z.string() }))
		.mutation(async ({ ctx }) => {
			const result = await backupsOf(ctx).initRepository();
			audit(ctx, "backup.docker.init", "docker");
			return result;
		}),

	revealPassword: authedProcedure
		.input(PasswordRevealInput)
		.output(z.object({ password: z.string() }))
		.mutation(({ ctx }) => {
			const result = backupsOf(ctx).revealPassword();
			audit(ctx, "backup.docker.reveal", "docker");
			return result;
		}),

	stack: router({
		get: authedProcedure
			.input(StackRefInput)
			.output(StackBackupConfig)
			.query(({ ctx, input }) => backupsOf(ctx).stackConfig(input.name)),
		set: authedProcedure
			.input(StackBackupInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await backupsOf(ctx).setStackConfig(input.config);
				audit(ctx, "backup.docker.stack", input.config.stack);
				return { ok: true as const };
			}),
	}),

	runNow: authedProcedure
		.input(DockerBackupNowInput)
		.output(DockerJobResult)
		.mutation(async ({ ctx, input }) => {
			const started = await backupsOf(ctx).runNow(input.stack);
			audit(ctx, "backup.docker.run", input.stack);
			return started;
		}),

	runs: authedProcedure
		.input(DockerBackupRunsInput)
		.output(z.array(DockerBackupRun))
		.query(({ ctx, input }) => backupsOf(ctx).runs(input)),

	restorePoints: authedProcedure
		.input(DockerRestorePointsInput)
		.output(z.array(RestorePoint))
		.query(({ ctx, input }) => backupsOf(ctx).restorePoints(input.stack)),

	restore: authedProcedure
		.input(DockerRestoreInput)
		.output(DockerJobResult)
		.mutation(async ({ ctx, input }) => {
			const started = await backupsOf(ctx).restore(input);
			audit(ctx, `backup.docker.restore.${input.target}`, input.stack);
			return started;
		}),

	verify: authedProcedure.output(DockerJobResult).mutation(async ({ ctx }) => {
		const started = await backupsOf(ctx).verify();
		audit(ctx, "backup.docker.verify", "docker");
		return started;
	}),
});
