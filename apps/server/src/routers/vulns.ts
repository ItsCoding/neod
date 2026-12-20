import {
	NeoError,
	VulnDetailInput,
	VulnDetailView,
	VulnIgnoreInput,
	VulnImageCheckInput,
	VulnJobStart,
	VulnListInput,
	VulnListView,
	VulnScanRunInput,
	VulnScanStatus,
	VulnUnignoreInput,
} from "@neo/shared";
import { z } from "zod";
import { authedProcedure, router } from "../trpc.js";
import { NOT_INSTALLED } from "../vulns/trivy.js";
import { audit, maintenanceOf } from "./maintenance-shared.js";

// The vulnerability part of the Maintenance router (mounted there as `vulns`, `scan` and `image`). Reading is for any signed-in
// session; starting a scan or a registry check needs a signed-in session (a scan loads the machine and "Check new image" reaches
// out to a registry).

const Ok = z.object({ ok: z.literal(true) });
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export const vulnsRouter = router({
	/** The findings grouped by exposure tier, with what the last day's scans stopped reporting. */
	list: authedProcedure
		.input(VulnListInput)
		.output(VulnListView)
		.query(({ ctx, input }) => maintenanceOf(ctx).vulnViews.list(input)),

	/** One finding on one target: what is known about the id, where the fix is, and where else it is. */
	detail: authedProcedure
		.input(VulnDetailInput)
		.output(VulnDetailView)
		.query(({ ctx, input }) => maintenanceOf(ctx).vulnViews.detail(input)),

	ignore: authedProcedure
		.input(VulnIgnoreInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			const m = maintenanceOf(ctx);
			const target = { kind: input.kind, ref: input.ref };
			const exists = m.vulns.store.list({
				targetKind: input.kind,
				targetRef: input.ref,
				cve: input.cve,
				showIgnored: true,
			});
			if (exists.length === 0)
				throw new NeoError("NOT_FOUND", "No such finding");
			m.vulns.store.ignore(
				target,
				input.cve,
				input.note?.trim() || null,
				ctx.deps.clock(),
			);
			audit(ctx, "maintenance.vuln.ignore", `${input.kind}:${input.ref}`, {
				cve: input.cve,
				action: "ignore",
			});
			return { ok: true as const };
		}),

	unignore: authedProcedure
		.input(VulnUnignoreInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			const m = maintenanceOf(ctx);
			if (
				!m.vulns.store.unignore({ kind: input.kind, ref: input.ref }, input.cve)
			)
				throw new NeoError("NOT_FOUND", "That finding is not ignored");
			audit(ctx, "maintenance.vuln.ignore", `${input.kind}:${input.ref}`, {
				cve: input.cve,
				action: "unignore",
			});
			return { ok: true as const };
		}),
});

export const scanRouter = router({
	/** The scan line: database, last run and the targets it could not scan, what runs now. */
	status: authedProcedure
		.output(VulnScanStatus)
		.query(({ ctx }) => maintenanceOf(ctx).vulnViews.scanStatus()),

	/**
	 * "Scan now": every target, or the named ones. A database that is missing or older than 7 days is updated first (in the same
	 * queue). Another scanner job running makes this one wait.
	 */
	run: authedProcedure
		.input(VulnScanRunInput)
		.output(VulnJobStart)
		.mutation(async ({ ctx, input }) => {
			const m = maintenanceOf(ctx);
			const db = await m.vulns.dbStatus();
			if (db.state === "not-installed")
				throw new NeoError("UNAVAILABLE", NOT_INSTALLED);
			if (input.targets) {
				const known = await m.vulns.targets();
				for (const t of input.targets)
					if (!known.some((k) => k.kind === t.kind && k.ref === t.ref))
						throw new NeoError("NOT_FOUND", "No such scan target");
			}
			const withDbUpdate = db.state === "missing" || db.state === "too-old";
			audit(ctx, "maintenance.scan", "vulnerabilities", {
				targets: input.targets ? input.targets.length : "all",
				withDbUpdate,
			});
			const update = withDbUpdate
				? await m.vulns.queue.submit({
						kind: "vuln.db.update",
						params: {},
						key: "db-update",
					})
				: null;
			const scan = await m.vulns.scan(input.targets ?? "all");
			const jobId = update?.jobId ?? scan.jobId;
			return { jobId, queued: jobId === null, withDbUpdate };
		}),
});

export const imageCheckRouter = router({
	/**
	 * "Check new image": scans the image the registry has now (the digest neo itself found for the reference, never one the
	 * caller names) and compares it with the local image's findings. Public registries only.
	 */
	check: authedProcedure
		.input(VulnImageCheckInput)
		.output(VulnJobStart)
		.mutation(async ({ ctx, input }) => {
			const m = maintenanceOf(ctx);
			const known = await m.vulns.targets();
			if (!known.some((t) => t.kind === "image" && t.ref === input.ref))
				throw new NeoError("NOT_FOUND", "No such image");
			const update = m.imageUpdate(input.ref);
			if (
				!update?.available ||
				!update.remoteDigest ||
				!DIGEST.test(update.remoteDigest)
			)
				throw new NeoError(
					"CONFLICT",
					"There is no newer version of this image waiting",
				);
			if (m.imageNeedsLogin(input.ref))
				throw new NeoError(
					"CONFLICT",
					"This image needs a registry login; it cannot be checked before it is pulled",
				);
			audit(ctx, "maintenance.image.check", input.ref, {
				digest: update.remoteDigest,
			});
			const started = await m.vulns.checkImage(input.ref, update.remoteDigest);
			return {
				jobId: started.jobId,
				queued: started.queued,
				withDbUpdate: false,
			};
		}),
});
