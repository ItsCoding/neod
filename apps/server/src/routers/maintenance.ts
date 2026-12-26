import {
	JobView,
	MaintenanceRunsInput,
	NeoError,
	OverviewRow,
	VmCheckView,
	VmCollectInput,
	VmUpgradeInput,
} from "@neo/shared";
import { z } from "zod";
import { jobShown } from "../access/jobs.js";
import { actorName } from "../auth/audit.js";
import { authedProcedure, router } from "../trpc.js";
import { changelogsRouter } from "./changelogs.js";
import { audit, maintenanceOf } from "./maintenance-shared.js";
import { imageCheckRouter, scanRouter, vulnsRouter } from "./vulns.js";

const MaintenanceStatus = z.object({
	checking: z.boolean(),
	checkedAt: z.number().int().nonnegative().nullable(),
});

/**
 * The Maintenance app (docs/superpowers/specs/2026-11-22-maintenance-design.md): what is waiting on the host, in Debian VMs,
 * in images and in neo. Starting an upgrade in a VM needs a signed-in session; the sudo password it may carry is kept in the
 * server's memory for that one run (see maintenance/sudo.ts) and is never audited.
 */
export const maintenanceRouter = router({
	/** Changelog risk reports (M3). */
	changelogs: changelogsRouter,

	overview: authedProcedure
		.output(z.array(OverviewRow))
		.query(({ ctx }) => maintenanceOf(ctx).overview.rows()),

	/** Whether a Check all is going and when the data was last brought up to date. */
	status: authedProcedure
		.output(MaintenanceStatus)
		.query(({ ctx }) => maintenanceOf(ctx).status()),

	/** Host check, VM collection, image registry check. A second call within 30 s changes nothing. */
	checkAll: authedProcedure
		.output(z.object({ started: z.boolean() }))
		.mutation(async ({ ctx }) => {
			const m = maintenanceOf(ctx);
			if (!m.allow("check-all")) return { started: false };
			audit(ctx, "maintenance.check-all", "all");
			await m.checkAll(actorName(ctx));
			return { started: true };
		}),

	/** The Dock badge: targets with security updates waiting, and public findings that have a fix. */
	badge: authedProcedure
		.output(
			z.object({
				security: z.number().int().nonnegative(),
				vulns: z.number().int().nonnegative(),
			}),
		)
		.query(async ({ ctx }) => {
			const m = maintenanceOf(ctx);
			return {
				security: await m.securityTargets(),
				vulns: await m.vulnViews.publicFixable(),
			};
		}),

	// Trivy (M2): findings, scans, "Check new image"
	vulns: vulnsRouter,
	scan: scanRouter,
	image: imageCheckRouter,

	vm: router({
		/** Looks into one VM now. At most one real collection per VM in 30 s: a call in between answers with what is stored. */
		collect: authedProcedure
			.input(VmCollectInput)
			.output(VmCheckView)
			.mutation(async ({ ctx, input }) => {
				const m = maintenanceOf(ctx);
				const name = m.machineName(input.machineId);
				if (name === null) throw new NeoError("NOT_FOUND", "No such machine");
				if (!m.allow(`vm-collect:${input.machineId}`)) {
					const machine = ctx.services.machines
						?.list()
						.find((x) => x.id === input.machineId);
					if (machine) return m.vmCollector.view(machine);
				}
				return m.vmCollector.collect(input.machineId);
			}),

		/**
		 * Installs the waiting updates in a Debian VM, over ssh, as a unit in the VM. The password (when sudo asks for one) goes
		 * into the server's memory under the id of the job and nowhere else: not into the job's parameters, not into the audit.
		 */
		upgrade: authedProcedure
			.input(VmUpgradeInput)
			.output(JobView)
			.mutation(async ({ ctx, input }) => {
				const m = maintenanceOf(ctx);
				const machine = ctx.services.machines
					?.list()
					.find((x) => x.id === input.machineId);
				if (!machine) throw new NeoError("NOT_FOUND", "No such machine");
				const coverage = m.vmCollector.coverage(machine);
				if (!coverage.covered)
					throw new NeoError(
						"CONFLICT",
						`${machine.name} is not covered: ${coverage.reason ?? "unknown"}`,
					);
				const running = ctx.services.jobs
					.activeParams("maintenance.vm.upgrade")
					.some(
						(j) =>
							(j.params as { machineId?: string }).machineId === machine.id,
					);
				if (running)
					throw new NeoError(
						"CONFLICT",
						`an upgrade is already running in ${machine.name}`,
					);
				// The job's parameters hold the machine and nothing else.
				const job = await ctx.services.jobs.start("maintenance.vm.upgrade", {
					machineId: machine.id,
				});
				if (input.password !== undefined) m.sudo.put(job.id, input.password);
				// Whether sudo asked for the password is found out in the job, which adds its own row (`.sudo`).
				audit(ctx, "maintenance.vm.upgrade", machine.name, {
					sudo: "unknown",
					job: job.id,
				});
				return job;
			}),
	}),

	/** The newest runs started from here for a target (a VM's upgrades, an image's updates), newest first. */
	runs: authedProcedure
		.input(MaintenanceRunsInput)
		.output(z.array(JobView))
		.query(({ ctx, input }) => {
			const m = maintenanceOf(ctx);
			const shown = (jobs: JobView[]) => jobs.map((j) => jobShown(ctx, j));
			if (input.kind === "vm") return shown(m.vmUpgrades(input.ref));
			if (input.kind === "image")
				return shown(
					ctx.services.jobs
						.list()
						.filter(
							(j) =>
								(j.kind === "image.update" || j.kind === "image.pull") &&
								j.target === input.ref,
						)
						.slice(0, 10),
				);
			// The host's runs are the apt runs, neo's are its update runs: those have their own history.
			return [];
		}),
});
