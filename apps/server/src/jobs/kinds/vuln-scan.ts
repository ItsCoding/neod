import {
	NeoError,
	VULN_DB_TOO_OLD_DAYS,
	type VulnScanTarget,
	VulnTargetKind,
	VulnTargetRef,
} from "@neo/shared";
import { z } from "zod";
import {
	NotCoveredError,
	type RootfsInput,
	withRootfs,
} from "../../vulns/rootfs.js";
import type { VulnStore } from "../../vulns/store.js";
import type { ScanTarget } from "../../vulns/targets.js";
import type { Trivy } from "../../vulns/trivy.js";
import { osRecognised } from "../../vulns/trivy-json.js";
import { defineJob, type JobContext } from "../service.js";

export const VulnScanParams = z.strictObject({
	targets: z.union([
		z.literal("all"),
		z
			.array(z.strictObject({ kind: VulnTargetKind, ref: VulnTargetRef }))
			.min(1)
			.max(100),
	]),
});
export type VulnScanParams = z.infer<typeof VulnScanParams>;

/** The database is refused for a scan after this many days; the tab turns amber after 3 (`vulns/service.ts`). */
export const DB_MAX_AGE_MS = VULN_DB_TOO_OLD_DAYS * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FIXED_KEPT = 200;

export interface VulnScanDeps {
	trivy: Pick<Trivy, "version" | "scanImage" | "scanRootfs">;
	store: VulnStore;
	clock: () => number;
	/** What a full scan covers, and what can be named in a scan of a few. */
	targets: () => Promise<ScanTarget[]>;
	/** The host's or a VM's input of the rootfs folder; throws NotCoveredError when there is none. */
	rootfsInput: (target: ScanTarget) => Promise<RootfsInput>;
	/** Where the rootfs folders are made (`/var/lib/neo/tmp`). */
	tmpDir: string;
	maxDbAgeMs?: number;
}

const STEPS = ["Check the database", "Scan", "Store the results"];

function describe(
	t: z.infer<typeof VulnScanTarget>,
	name: string,
	findings: number,
): string {
	if (t.notCovered !== undefined)
		return `${name}: Not covered: ${t.notCovered}`;
	if (!t.ok) return `${name}: failed: ${t.error ?? "unknown error"}`;
	const fixed = t.fixed.length;
	return `${name}: ${findings} finding${findings === 1 ? "" : "s"}, ${t.added} new, ${fixed} gone since the last scan`;
}

/**
 * Scans the host, the Debian VMs and the images with Trivy, one target after the other, and stores what it finds. A target
 * that fails keeps its earlier findings and makes the run `partial`; a run that fails everywhere is `failed`. It never reads as
 * clean when the scanner could not look (spec section 10). Runs inside the server: the scanner, the stored VM package lists
 * and the stores are its dependencies.
 */
export function createVulnScanJob(getDeps: () => VulnScanDeps) {
	return defineJob({
		kind: "vuln.scan",
		params: VulnScanParams,
		inProcess: true,
		steps: () => STEPS,
		target: (p) =>
			p.targets === "all"
				? "all targets"
				: p.targets
						.map((t) => (t.kind === "host" ? "host" : t.ref))
						.join(", ")
						.slice(0, 200),
		run: (ctx) => run(ctx, getDeps()),
	});
}

async function run(
	ctx: JobContext<VulnScanParams>,
	deps: VulnScanDeps,
): Promise<Record<string, unknown>> {
	const { store, clock } = deps;
	const startedAt = clock();
	const all = ctx.params.targets === "all";
	store.startRun({
		id: ctx.id,
		startedAt,
		jobId: ctx.id,
		scope: all ? "all" : "targets",
	});
	const entries: VulnScanTarget[] = [];
	let dbDate: number | null = null;
	let finished = false;
	const finish = (result: "ok" | "partial" | "failed") => {
		finished = true;
		store.finishRun(ctx.id, {
			endedAt: clock(),
			dbDate,
			targets: entries,
			result,
		});
	};
	try {
		// ---- the database ----
		ctx.step(0, "running");
		ctx.progress(null, "Checking the vulnerability database");
		let version: Awaited<ReturnType<VulnScanDeps["trivy"]["version"]>>;
		try {
			version = await deps.trivy.version();
		} catch (error) {
			ctx.step(0, "failed");
			throw error;
		}
		dbDate = version.dbDate;
		const maxAge = deps.maxDbAgeMs ?? DB_MAX_AGE_MS;
		if (dbDate === null) {
			ctx.step(0, "failed");
			throw new NeoError(
				"UNAVAILABLE",
				"The vulnerability database is missing; update it first",
			);
		}
		const ageMs = clock() - dbDate;
		if (ageMs > maxAge) {
			ctx.step(0, "failed");
			throw new NeoError(
				"UNAVAILABLE",
				`The vulnerability database is too old (${Math.floor(ageMs / DAY_MS)} days, the limit is ${Math.floor(maxAge / DAY_MS)}); update it first`,
			);
		}
		ctx.log(
			`Trivy ${version.version}, database from ${new Date(dbDate).toISOString().slice(0, 10)}`,
		);
		ctx.step(0, "done");

		// ---- the targets ----
		const known = await deps.targets();
		let todo: ScanTarget[];
		if (ctx.params.targets === "all") todo = known;
		else {
			todo = [];
			for (const wanted of ctx.params.targets) {
				const found = known.find(
					(t) => t.kind === wanted.kind && t.ref === wanted.ref,
				);
				if (found) todo.push(found);
				else {
					// gone since it was asked for: what was found there is no longer true of anything
					store.deleteTarget({ kind: wanted.kind, ref: wanted.ref });
					ctx.log(
						`${wanted.ref}: no longer on this host, its findings are removed`,
					);
				}
			}
		}

		// ---- the scans ----
		ctx.step(1, "running");
		let done = 0;
		for (const target of todo) {
			if (ctx.signal.aborted)
				throw new NeoError("UNAVAILABLE", "The scan was cancelled");
			ctx.progress(
				Math.round((done / Math.max(todo.length, 1)) * 100),
				`Scanning ${target.name}`,
			);
			done += 1;
			try {
				const report = await scanOne(deps, target, ctx.signal);
				const now = clock();
				const diff = store.replaceFindings(
					{ kind: target.kind, ref: target.ref },
					report.findings,
					now,
				);
				for (const detail of report.details.values())
					store.upsertDetail({ ...detail, updatedAt: now });
				const entry: VulnScanTarget = {
					kind: target.kind,
					ref: target.ref,
					ok: true,
					error: null,
					packages: report.packages,
					// what "Check new image" needs to know about the findings it compares
					...(target.kind === "image"
						? { os: osRecognised(report) ? (report.os?.family ?? null) : null }
						: {}),
					added: diff.added.length,
					fixed: diff.fixed.slice(0, MAX_FIXED_KEPT),
				};
				entries.push(entry);
				ctx.log(describe(entry, target.name, report.findings.length));
			} catch (error) {
				if (ctx.signal.aborted) throw error;
				if (error instanceof NotCoveredError) {
					store.deleteTarget({ kind: target.kind, ref: target.ref });
					ctx.log(`${target.name}: Not covered: ${error.message}`);
					// kept in the run: the tab lists it, so "not scanned" is never mistaken for "clean"
					entries.push({
						kind: target.kind,
						ref: target.ref,
						ok: false,
						error: null,
						packages: null,
						notCovered: error.message.slice(0, 300),
						added: 0,
						fixed: [],
					});
					continue;
				}
				const reason = (error instanceof Error ? error.message : String(error))
					.replace(/\s+/g, " ")
					.slice(0, 300);
				const entry: VulnScanTarget = {
					kind: target.kind,
					ref: target.ref,
					ok: false,
					error: reason,
					packages: null,
					added: 0,
					fixed: [],
				};
				entries.push(entry);
				ctx.log(describe(entry, target.name, 0));
			}
		}
		ctx.step(1, "done");

		// ---- the store ----
		ctx.step(2, "running");
		if (all)
			// a VM that was deleted, an image nobody runs any more: their findings are of no use
			for (const gone of store.pruneTargets(
				["vm", "image"],
				known.map((t) => ({ kind: t.kind, ref: t.ref })),
			))
				ctx.log(
					`${gone.ref}: no longer on this host, its findings are removed`,
				);
		store.prune(clock());
		// a target that is not covered is neither scanned nor failed
		const looked = entries.filter((e) => e.notCovered === undefined);
		const failed = looked.filter((e) => !e.ok);
		const result =
			failed.length === 0
				? "ok"
				: failed.length === looked.length
					? "failed"
					: "partial";
		finish(result);
		ctx.step(2, "done");
		ctx.log(
			`${looked.length - failed.length} of ${looked.length} target${looked.length === 1 ? "" : "s"} scanned${failed.length > 0 ? `, ${failed.length} failed` : ""}${entries.length > looked.length ? `, ${entries.length - looked.length} not covered` : ""}`,
		);
		if (result === "failed")
			throw new NeoError(
				"UNAVAILABLE",
				`The scan failed: ${failed[0]?.error ?? "no target could be scanned"}`,
			);
		return {
			runId: ctx.id,
			result,
			targets: looked.length,
			failed: failed.length,
			added: entries.reduce((n, e) => n + e.added, 0),
		};
	} catch (error) {
		// Anything that stopped the run before its end: the run says so, with what it had.
		if (!finished) finish("failed");
		throw error;
	}
}

async function scanOne(
	deps: VulnScanDeps,
	target: ScanTarget,
	signal: AbortSignal,
) {
	if (target.kind === "image") {
		if (!target.imageId)
			throw new NeoError("NOT_FOUND", "the image is not on this host");
		return deps.trivy.scanImage(target.imageId, signal);
	}
	const input = await deps.rootfsInput(target);
	return withRootfs(input, deps.tmpDir, (rootfs) =>
		deps.trivy.scanRootfs(rootfs.dir, signal),
	);
}

/** The kind as `JOB_KINDS` lists it: the server registers the same kind again with its dependencies (`vulns/service.ts`). */
export const vulnScanJob = createVulnScanJob(() => {
	throw new Error(
		"the vulnerability scan runs inside neo-server, with Maintenance wired in",
	);
});
