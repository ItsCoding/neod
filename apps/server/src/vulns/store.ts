import {
	VULN_SEVERITY_ORDER,
	type VulnDetail,
	type VulnFinding,
	type VulnFindingRow,
	type VulnImageCheck,
	type VulnScanResult,
	type VulnScanRun,
	VulnScanTarget,
	type VulnSeverity,
	type VulnTargetKind,
} from "@neo/shared";
import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	vulnDetail,
	vulnFinding,
	vulnIgnore,
	vulnImageCheck,
	vulnScanRun,
} from "../db/schema.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a scan run's outcome is kept. */
const RUN_KEEP_MS = 30 * DAY_MS;
const RUN_KEEP_MIN = 20;
/** How many of the newest runs are read to find what a target last did. */
const RUN_SCAN_LIMIT = 200;
/** An image check older than this is of no use (the registry has moved on). */
const IMAGE_CHECK_KEEP_MS = 60 * DAY_MS;

export interface VulnTarget {
	kind: VulnTargetKind;
	ref: string;
}

/** The part of a finding that names it in a diff. */
export interface FindingKey {
	pkg: string;
	cve: string;
	severity: VulnSeverity;
}

export interface ReplaceResult {
	/** Findings that were not there at the last scan. */
	added: FindingKey[];
	/** Findings the last scan had and this one no longer reports (fixed, or the package is gone). */
	fixed: FindingKey[];
}

export interface VulnListFilter {
	targetKind?: VulnTargetKind;
	targetRef?: string;
	cve?: string;
	severities?: readonly VulnSeverity[];
	/** Only findings that have a fixed version (not the same as an update waiting in the target). */
	hasFix?: boolean;
	/** Ignored findings are left out unless this is true. */
	showIgnored?: boolean;
}

export interface FixedSinceRow extends FindingKey {
	targetKind: VulnTargetKind;
	targetRef: string;
	/** The end of the scan that no longer reported it. */
	at: number;
}

export interface VulnStore {
	/**
	 * Makes the stored findings of one target the ones of this scan: rows the scan no longer reports are deleted, the rest are
	 * written, and `firstSeen` of a row that was already there is kept.
	 */
	replaceFindings(
		target: VulnTarget,
		findings: readonly VulnFinding[],
		at: number,
	): ReplaceResult;
	/** Deletes the findings (not the ignores) of one target. */
	deleteTarget(target: VulnTarget): number;
	/**
	 * Deletes the findings of every target of these kinds that is not in `keep`: a deleted VM, an image nobody uses any more.
	 * Returns the targets it removed.
	 */
	pruneTargets(
		kinds: readonly VulnTargetKind[],
		keep: readonly VulnTarget[],
	): VulnTarget[];
	/** The targets that have findings. */
	targets(): VulnTarget[];
	upsertDetail(detail: VulnDetail): void;
	detail(cve: string): VulnDetail | null;
	/** What the newest scan that covered the target and succeeded recorded for it, or null when no kept run has one. */
	lastOkEntry(target: VulnTarget): VulnScanTarget | null;
	/** Findings, most severe first (then by id, target and package). */
	list(filter?: VulnListFilter): VulnFindingRow[];
	ignore(
		target: VulnTarget,
		cve: string,
		note: string | null,
		at: number,
	): void;
	unignore(target: VulnTarget, cve: string): boolean;
	imageCheck: {
		get(remoteDigest: string): VulnImageCheck | null;
		put(check: VulnImageCheck): void;
	};
	startRun(run: {
		id: string;
		startedAt: number;
		jobId: string | null;
		scope?: VulnScanRun["scope"];
	}): void;
	/** When the newest run over all targets began (`scope` all), or null when there was none. */
	lastFullRunStartedAt(): number | null;
	finishRun(
		id: string,
		end: {
			endedAt: number;
			dbDate: number | null;
			targets: VulnScanTarget[];
			result: Exclude<VulnScanResult, "running">;
		},
	): void;
	/** Newest first. */
	runs(limit?: number): VulnScanRun[];
	/** The newest run that has ended, whatever its result; with `scope`, the newest of that scope. */
	lastEndedRun(scope?: VulnScanRun["scope"]): VulnScanRun | null;
	/**
	 * What each target's newest scan attempt recorded, over all ended runs (a full scan and a scan of one target alike): only a
	 * later attempt replaces an entry. Targets with no kept run are absent.
	 */
	latestAttempts(): Map<string, VulnScanTarget>;
	/** What the scans of the last `windowMs` stopped reporting. Only runs that ended; newest first. */
	fixedSince(now: number, windowMs?: number): FixedSinceRow[];
	/** How many findings and how many targets with findings there are (ignored ones included). */
	counts(): { findings: number; targets: number };
	/** Drops details no finding names, old runs and old image checks. */
	prune(now: number): void;
}

const SEVERITY_RANK = new Map(VULN_SEVERITY_ORDER.map((s, i) => [s, i]));

function severityRank(s: string): number {
	return SEVERITY_RANK.get(s as VulnSeverity) ?? VULN_SEVERITY_ORDER.length;
}

const keyOf = (pkg: string, cve: string) => `${pkg}\u0000${cve}`;

function toRun(row: typeof vulnScanRun.$inferSelect): VulnScanRun {
	const targets = VulnScanTarget.array().safeParse(row.targets);
	return {
		id: row.id,
		startedAt: row.startedAt,
		endedAt: row.endedAt,
		dbDate: row.dbDate,
		targets: targets.success ? targets.data : [],
		result: row.result as VulnScanResult,
		jobId: row.jobId,
		scope: row.scope === "targets" ? "targets" : "all",
	};
}

export function createVulnStore(db: Db): VulnStore {
	const store: VulnStore = {
		replaceFindings(target, findings, at) {
			return db.transaction((tx) => {
				const where = and(
					eq(vulnFinding.targetKind, target.kind),
					eq(vulnFinding.targetRef, target.ref),
				);
				const before = new Map(
					tx
						.select()
						.from(vulnFinding)
						.where(where)
						.all()
						.map((r) => [keyOf(r.pkg, r.cve), r] as const),
				);
				// the same (package, id) twice in one report: the last one wins, as the unique key says
				const incoming = new Map<string, VulnFinding>();
				for (const f of findings) incoming.set(keyOf(f.pkg, f.cve), f);

				const fixed: FindingKey[] = [];
				for (const [key, row] of before) {
					if (incoming.has(key)) continue;
					fixed.push({
						pkg: row.pkg,
						cve: row.cve,
						severity: row.severity as VulnSeverity,
					});
					tx.delete(vulnFinding)
						.where(
							and(
								where,
								eq(vulnFinding.pkg, row.pkg),
								eq(vulnFinding.cve, row.cve),
							),
						)
						.run();
				}
				const added: FindingKey[] = [];
				for (const [key, f] of incoming) {
					if (!before.has(key))
						added.push({ pkg: f.pkg, cve: f.cve, severity: f.severity });
					const values = {
						installed: f.installed,
						fixed: f.fixed,
						severity: f.severity,
						status: f.status,
						lastSeen: at,
					};
					tx.insert(vulnFinding)
						.values({
							targetKind: target.kind,
							targetRef: target.ref,
							pkg: f.pkg,
							cve: f.cve,
							firstSeen: at,
							...values,
						})
						.onConflictDoUpdate({
							target: [
								vulnFinding.targetKind,
								vulnFinding.targetRef,
								vulnFinding.pkg,
								vulnFinding.cve,
							],
							// firstSeen is not in `set`: the row keeps it
							set: values,
						})
						.run();
				}
				const bySeverity = (a: FindingKey, b: FindingKey) =>
					severityRank(a.severity) - severityRank(b.severity) ||
					a.cve.localeCompare(b.cve) ||
					a.pkg.localeCompare(b.pkg);
				return { added: added.sort(bySeverity), fixed: fixed.sort(bySeverity) };
			});
		},
		deleteTarget(target) {
			return db
				.delete(vulnFinding)
				.where(
					and(
						eq(vulnFinding.targetKind, target.kind),
						eq(vulnFinding.targetRef, target.ref),
					),
				)
				.run().changes;
		},
		targets() {
			return db
				.selectDistinct({
					kind: vulnFinding.targetKind,
					ref: vulnFinding.targetRef,
				})
				.from(vulnFinding)
				.all()
				.map((r) => ({ kind: r.kind as VulnTargetKind, ref: r.ref }));
		},
		pruneTargets(kinds, keep) {
			const wanted = new Set(keep.map((t) => `${t.kind}\u0000${t.ref}`));
			const removed: VulnTarget[] = [];
			for (const t of store.targets()) {
				if (!kinds.includes(t.kind)) continue;
				if (wanted.has(`${t.kind}\u0000${t.ref}`)) continue;
				store.deleteTarget(t);
				removed.push(t);
			}
			return removed;
		},
		upsertDetail(d) {
			const values = {
				title: d.title,
				description: d.description,
				cvssScore: d.cvssScore,
				cvssVector: d.cvssVector,
				publishedAt: d.publishedAt,
				primaryUrl: d.primaryUrl,
				refs: d.references,
				updatedAt: d.updatedAt,
			};
			db.insert(vulnDetail)
				.values({ cve: d.cve, ...values })
				.onConflictDoUpdate({ target: vulnDetail.cve, set: values })
				.run();
		},
		detail(cve) {
			const r = db
				.select()
				.from(vulnDetail)
				.where(eq(vulnDetail.cve, cve))
				.get();
			if (!r) return null;
			return {
				cve: r.cve,
				title: r.title,
				description: r.description,
				cvssScore: r.cvssScore,
				cvssVector: r.cvssVector,
				publishedAt: r.publishedAt,
				primaryUrl: r.primaryUrl,
				references: r.refs,
				updatedAt: r.updatedAt,
			};
		},
		list(filter = {}) {
			const conditions = [
				filter.targetKind
					? eq(vulnFinding.targetKind, filter.targetKind)
					: undefined,
				filter.targetRef
					? eq(vulnFinding.targetRef, filter.targetRef)
					: undefined,
				filter.cve ? eq(vulnFinding.cve, filter.cve) : undefined,
				filter.severities
					? inArray(vulnFinding.severity, [...filter.severities])
					: undefined,
				filter.hasFix ? isNotNull(vulnFinding.fixed) : undefined,
				filter.showIgnored ? undefined : sql`${vulnIgnore.cve} IS NULL`,
			].filter((c) => c !== undefined);
			const rows = db
				.select({
					f: vulnFinding,
					ignoreCve: vulnIgnore.cve,
					note: vulnIgnore.note,
				})
				.from(vulnFinding)
				.leftJoin(
					vulnIgnore,
					and(
						eq(vulnIgnore.targetKind, vulnFinding.targetKind),
						eq(vulnIgnore.targetRef, vulnFinding.targetRef),
						eq(vulnIgnore.cve, vulnFinding.cve),
					),
				)
				.where(and(...conditions))
				.all();
			return rows
				.map(
					({ f, ignoreCve, note }): VulnFindingRow => ({
						targetKind: f.targetKind as VulnTargetKind,
						targetRef: f.targetRef,
						pkg: f.pkg,
						installed: f.installed,
						fixed: f.fixed,
						cve: f.cve,
						severity: f.severity as VulnSeverity,
						status: f.status as VulnFindingRow["status"],
						firstSeen: f.firstSeen,
						lastSeen: f.lastSeen,
						ignored: ignoreCve !== null,
						ignoreNote: ignoreCve !== null ? note : null,
					}),
				)
				.sort(
					(a, b) =>
						severityRank(a.severity) - severityRank(b.severity) ||
						a.cve.localeCompare(b.cve) ||
						a.targetKind.localeCompare(b.targetKind) ||
						a.targetRef.localeCompare(b.targetRef) ||
						a.pkg.localeCompare(b.pkg),
				);
		},
		ignore(target, cve, note, at) {
			const values = { note, createdAt: at };
			db.insert(vulnIgnore)
				.values({
					targetKind: target.kind,
					targetRef: target.ref,
					cve,
					...values,
				})
				.onConflictDoUpdate({
					target: [vulnIgnore.targetKind, vulnIgnore.targetRef, vulnIgnore.cve],
					set: values,
				})
				.run();
		},
		unignore(target, cve) {
			return (
				db
					.delete(vulnIgnore)
					.where(
						and(
							eq(vulnIgnore.targetKind, target.kind),
							eq(vulnIgnore.targetRef, target.ref),
							eq(vulnIgnore.cve, cve),
						),
					)
					.run().changes > 0
			);
		},
		imageCheck: {
			get(remoteDigest) {
				const r = db
					.select()
					.from(vulnImageCheck)
					.where(eq(vulnImageCheck.remoteDigest, remoteDigest))
					.get();
				return r
					? {
							remoteDigest: r.remoteDigest,
							localDigest: r.localDigest,
							checkedAt: r.checkedAt,
							fixes: r.fixes,
							stillAffected: r.stillAffected,
						}
					: null;
			},
			put(check) {
				const values = {
					localDigest: check.localDigest,
					checkedAt: check.checkedAt,
					fixes: check.fixes,
					stillAffected: check.stillAffected,
				};
				db.insert(vulnImageCheck)
					.values({ remoteDigest: check.remoteDigest, ...values })
					.onConflictDoUpdate({
						target: vulnImageCheck.remoteDigest,
						set: values,
					})
					.run();
			},
		},
		startRun(run) {
			db.insert(vulnScanRun)
				.values({
					id: run.id,
					startedAt: run.startedAt,
					targets: [],
					result: "running",
					jobId: run.jobId,
					scope: run.scope ?? "all",
				})
				.run();
		},
		lastFullRunStartedAt() {
			const r = db
				.select({ at: sql<number | null>`max(${vulnScanRun.startedAt})` })
				.from(vulnScanRun)
				.where(eq(vulnScanRun.scope, "all"))
				.get();
			return r?.at ?? null;
		},
		finishRun(id, end) {
			db.update(vulnScanRun)
				.set({
					endedAt: end.endedAt,
					dbDate: end.dbDate,
					targets: end.targets,
					result: end.result,
				})
				.where(eq(vulnScanRun.id, id))
				.run();
		},
		runs(limit = 20) {
			return db
				.select()
				.from(vulnScanRun)
				.orderBy(sql`${vulnScanRun.startedAt} DESC`)
				.limit(limit)
				.all()
				.map(toRun);
		},
		lastEndedRun(scope) {
			const r = db
				.select()
				.from(vulnScanRun)
				.where(
					scope
						? and(isNotNull(vulnScanRun.endedAt), eq(vulnScanRun.scope, scope))
						: isNotNull(vulnScanRun.endedAt),
				)
				.orderBy(sql`${vulnScanRun.endedAt} DESC`)
				.limit(1)
				.get();
			return r ? toRun(r) : null;
		},
		latestAttempts() {
			const out = new Map<string, VulnScanTarget>();
			for (const run of store.runs(RUN_SCAN_LIMIT)) {
				if (run.endedAt === null) continue;
				for (const t of run.targets) {
					const k = `${t.kind}:${t.ref}`;
					if (!out.has(k)) out.set(k, t);
				}
			}
			return out;
		},
		lastOkEntry(target) {
			for (const run of store.runs(RUN_SCAN_LIMIT)) {
				if (run.endedAt === null) continue;
				const hit = run.targets.find(
					(t) => t.ok && t.kind === target.kind && t.ref === target.ref,
				);
				if (hit) return hit;
			}
			return null;
		},
		fixedSince(now, windowMs = DAY_MS) {
			const rows = db
				.select()
				.from(vulnScanRun)
				.where(
					and(
						isNotNull(vulnScanRun.endedAt),
						sql`${vulnScanRun.endedAt} >= ${now - windowMs}`,
					),
				)
				.orderBy(sql`${vulnScanRun.endedAt} DESC`)
				.all()
				.map(toRun);
			const out: FixedSinceRow[] = [];
			for (const run of rows) {
				for (const t of run.targets)
					for (const f of t.fixed)
						out.push({
							targetKind: t.kind,
							targetRef: t.ref,
							pkg: f.pkg,
							cve: f.cve,
							severity: f.severity,
							at: run.endedAt ?? run.startedAt,
						});
			}
			return out;
		},
		counts() {
			const f = db.select({ n: sql<number>`count(*)` }).from(vulnFinding).get();
			const t = db
				.select({
					n: sql<number>`count(distinct ${vulnFinding.targetKind} || ':' || ${vulnFinding.targetRef})`,
				})
				.from(vulnFinding)
				.get();
			return { findings: f?.n ?? 0, targets: t?.n ?? 0 };
		},
		prune(now) {
			db.delete(vulnDetail)
				.where(
					sql`${vulnDetail.cve} NOT IN (SELECT DISTINCT ${vulnFinding.cve} FROM ${vulnFinding})`,
				)
				.run();
			db.delete(vulnImageCheck)
				.where(lt(vulnImageCheck.checkedAt, now - IMAGE_CHECK_KEEP_MS))
				.run();
			// old runs go, but the newest few stay whatever their age (the scan line reads the last one)
			db.delete(vulnScanRun)
				.where(
					and(
						lt(vulnScanRun.startedAt, now - RUN_KEEP_MS),
						sql`${vulnScanRun.id} NOT IN (SELECT ${vulnScanRun.id} FROM ${vulnScanRun} ORDER BY ${vulnScanRun.startedAt} DESC LIMIT ${RUN_KEEP_MIN})`,
					),
				)
				.run();
		},
	};
	return store;
}
