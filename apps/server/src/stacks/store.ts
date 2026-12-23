import { randomBytes } from "node:crypto";
import {
	AutoDeploy,
	type DeployResult,
	type DeployTrigger,
	type DockerRetentionSettings,
	hideRiskKey,
	RestartPolicy,
	type RiskCode,
	ServiceName,
	type StackFilesChanged,
	StackSource,
} from "@neo/shared";
import { and, desc, eq, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import {
	job,
	stack,
	stackEnv,
	stackExposure,
	stackIp,
	stackRevision,
	stackSubnet,
} from "../db/schema.js";
import { labelHolders } from "../gateway/routes.js";
import { withoutSecrets } from "../jobs/store.js";
import { readDockerRetention } from "../settings/docker-retention.js";
import { codesOf } from "./risk.js";

const Limits = z.record(
	z.string(),
	z.object({
		cpus: z.number().nullable(),
		memoryMiB: z.number().int().nullable(),
	}),
);
const Hooks = z.object({ pre: z.string(), post: z.string() });
const Approval = z.object({
	commit: z.string().nullable(),
	risks: z.array(z.string()),
	/** `code|service|detail` of what is new; the owner approves exactly this. */
	details: z.array(z.string()).default([]),
	/** The settings of that revision the owner allowed before: shown, not ticked. */
	allowed: z.array(z.string()).default([]),
	/** Hash of commit, compose text and details: what the owner looked at. */
	token: z.string().default(""),
	/** The waiting deploy is of an earlier revision (a rollback, an image update), not of the stack's files as they are. */
	again: z.object({ fromRev: z.number(), rollback: z.boolean() }).optional(),
	/** What went wrong while it was set aside: the folder that could not be put back. */
	note: z.string().optional(),
	at: z.number(),
});
const Direct = z.object({
	service: ServiceName,
	containerPort: z.number().int(),
	hostPort: z.number().int(),
});

export interface StackRow {
	id: string;
	name: string;
	/** The box the stack is on; absent: this server. */
	box?: string;
	source: StackSource;
	tags: string[];
	description: string;
	autoDeploy: AutoDeploy;
	restartPolicy: RestartPolicy;
	hooks: { pre: string; post: string };
	limits: z.infer<typeof Limits>;
	lanAccess: boolean;
	composeDraft: string | null;
	draftSha256: string | null;
	deployedRev: number | null;
	approval: {
		commit: string | null;
		risks: RiskCode[];
		details: string[];
		allowed?: string[];
		token: string;
		at: number;
		again?: { fromRev: number; rollback: boolean } | undefined;
		note?: string | undefined;
	} | null;
	direct: z.infer<typeof Direct> | null;
	createdAt: number;
	updatedAt: number;
}

export interface RevisionRow {
	stackId: string;
	rev: number;
	at: number;
	trigger: DeployTrigger;
	message: string;
	commit: string | null;
	composeText: string;
	composeSha256: string;
	envPlain: Record<string, string>;
	secretKeys: string[];
	overrideText: string | null;
	images: { service: string; image: string; digest: string | null }[];
	/** The codes of the flags (derived from `riskKeys`). */
	risks: RiskCode[];
	/** `code|service|detail` of every flag the deploy was judged by; the column `risks` holds these. */
	riskKeys: string[];
	lanAccess: boolean;
	result: DeployResult;
	durationMs: number | null;
	note: string | null;
	jobId: string | null;
	/** The commit of the stack's files in its internal repository (null: the files were not versioned). */
	filesCommit: string | null;
	/** The files this revision changed against the one before it. */
	filesChanged: StackFilesChanged | null;
	/** Why the files were not versioned. */
	filesNote: string | null;
}

/** A revision patch as table columns: `riskKeys` is the column `risks`. */
function columns(
	patch: RevisionPatch,
): Partial<typeof stackRevision.$inferInsert> {
	const { riskKeys, risks, ...rest } = patch;
	const column = riskKeys ?? risks;
	return column ? { ...rest, risks: column } : rest;
}

type StackRecord = typeof stack.$inferSelect;
type RevisionRecord = typeof stackRevision.$inferSelect;

type Waiting = NonNullable<StackRow["approval"]>;

/**
 * The token of an approval whose keys are not those that were stored: no deploy's token is this, so approving it gets
 * the revision looked at again.
 */
const STALE_TOKEN = "review-again";

/**
 * An older neod spelled passwords out in the keys of what waits. They are hidden here, before anything reads them; the
 * stored token, a hash over the spelled keys, goes with them.
 */
function hiddenApproval(approval: Waiting): Waiting {
	const details = approval.details.map(hideRiskKey);
	const allowed = approval.allowed?.map(hideRiskKey);
	const changed =
		details.some((key, i) => key !== approval.details[i]) ||
		(allowed?.some((key, i) => key !== approval.allowed?.[i]) ?? false);
	return {
		...approval,
		details,
		...(allowed ? { allowed } : {}),
		token: changed ? STALE_TOKEN : approval.token,
	};
}

const toStack = (r: StackRecord): StackRow => ({
	id: r.id,
	name: r.name,
	...(r.box === "local" ? {} : { box: r.box }),
	source: StackSource.parse(r.source),
	tags: r.tags,
	description: r.description,
	autoDeploy: AutoDeploy.parse(r.autoDeploy),
	restartPolicy: RestartPolicy.parse(r.restartPolicy),
	hooks: Hooks.parse(r.hooks),
	limits: Limits.parse(r.limits),
	lanAccess: r.lanAccess,
	composeDraft: r.composeDraft,
	draftSha256: r.draftSha256,
	deployedRev: r.deployedRev,
	approval: r.approval
		? hiddenApproval(Approval.parse(r.approval) as Waiting)
		: null,
	direct: r.direct ? Direct.parse(r.direct) : null,
	createdAt: r.createdAt,
	updatedAt: r.updatedAt,
});

const toRevision = (r: RevisionRecord): RevisionRow => ({
	stackId: r.stackId,
	rev: r.rev,
	at: r.at,
	trigger: r.trigger as DeployTrigger,
	message: r.message,
	commit: r.commit,
	composeText: r.composeText,
	composeSha256: r.composeSha256,
	envPlain: r.envPlain,
	secretKeys: r.secretKeys,
	overrideText: r.overrideText,
	images: r.images,
	risks: codesOf(r.risks),
	riskKeys: r.risks.map(hideRiskKey),
	lanAccess: r.lanAccess,
	result: r.result as DeployResult,
	durationMs: r.durationMs,
	note: r.note,
	jobId: r.jobId,
	filesCommit: r.filesCommit,
	filesChanged: r.filesChanged,
	filesNote: r.filesNote,
});

export type StackPatch = Partial<Omit<StackRow, "id" | "createdAt">>;
export type RevisionPatch = Partial<
	Omit<
		RevisionRow,
		"stackId" | "rev" | "composeText" | "composeSha256" | "trigger" | "at"
	>
> & { composeText?: string; composeSha256?: string };

/** Rows of the stack tables. No business rules here: those are in `StackService` and the deploy engine. */
export class StackStore {
	constructor(private readonly db: Db) {}

	/**
	 * The rows an older neod wrote spell passwords out in their keys (approvals that wait, revisions, deploy results).
	 * Every read hides them; this takes them out of the database too. Running it again changes nothing.
	 */
	scrubStoredKeys(): void {
		for (const r of this.db.select().from(stack).all()) {
			if (!r.approval) continue;
			const approval = hiddenApproval(Approval.parse(r.approval) as Waiting);
			if (approval.token !== STALE_TOKEN) continue;
			if (JSON.stringify(approval) === JSON.stringify(r.approval)) continue;
			this.db.update(stack).set({ approval }).where(eq(stack.id, r.id)).run();
		}
		for (const r of this.db.select().from(stackRevision).all()) {
			const risks = r.risks.map(hideRiskKey);
			if (risks.every((key, i) => key === r.risks[i])) continue;
			this.db
				.update(stackRevision)
				.set({ risks })
				.where(
					and(
						eq(stackRevision.stackId, r.stackId),
						eq(stackRevision.rev, r.rev),
					),
				)
				.run();
		}
		for (const r of this.db
			.select()
			.from(job)
			.where(eq(job.kind, "stack.deploy"))
			.all()) {
			if (!r.result) continue;
			const result = withoutSecrets(r.result);
			if (JSON.stringify(result) === JSON.stringify(r.result)) continue;
			this.db.update(job).set({ result }).where(eq(job.id, r.id)).run();
		}
	}

	/** Settings > Docker: the deployment history and revisions kept (the defaults until one is saved). */
	retention(): DockerRetentionSettings {
		return readDockerRetention(this.db);
	}

	list(): StackRow[] {
		return this.db.select().from(stack).all().map(toStack);
	}

	byName(name: string): StackRow | null {
		const r = this.db.select().from(stack).where(eq(stack.name, name)).get();
		return r ? toStack(r) : null;
	}

	byId(id: string): StackRow | null {
		const r = this.db.select().from(stack).where(eq(stack.id, id)).get();
		return r ? toStack(r) : null;
	}

	insert(row: StackRow): void {
		this.db
			.insert(stack)
			.values({
				id: row.id,
				name: row.name,
				...(row.box ? { box: row.box } : {}),
				sourceKind: row.source.kind,
				source: row.source,
				tags: row.tags,
				description: row.description,
				autoDeploy: row.autoDeploy,
				restartPolicy: row.restartPolicy,
				hooks: row.hooks,
				limits: row.limits,
				lanAccess: row.lanAccess,
				composeDraft: row.composeDraft,
				draftSha256: row.draftSha256,
				deployedRev: row.deployedRev,
				approval: row.approval,
				direct: row.direct,
				createdAt: row.createdAt,
				updatedAt: row.updatedAt,
			})
			.run();
	}

	update(id: string, patch: StackPatch, now: number): void {
		const set: Partial<typeof stack.$inferInsert> = { updatedAt: now };
		if (patch.name !== undefined) set.name = patch.name;
		if (patch.source !== undefined) {
			set.source = patch.source;
			set.sourceKind = patch.source.kind;
		}
		if (patch.tags !== undefined) set.tags = patch.tags;
		if (patch.description !== undefined) set.description = patch.description;
		if (patch.autoDeploy !== undefined) set.autoDeploy = patch.autoDeploy;
		if (patch.restartPolicy !== undefined)
			set.restartPolicy = patch.restartPolicy;
		if (patch.hooks !== undefined) set.hooks = patch.hooks;
		if (patch.limits !== undefined) set.limits = patch.limits;
		if (patch.lanAccess !== undefined) set.lanAccess = patch.lanAccess;
		if (patch.composeDraft !== undefined) set.composeDraft = patch.composeDraft;
		if (patch.draftSha256 !== undefined) set.draftSha256 = patch.draftSha256;
		if (patch.deployedRev !== undefined) set.deployedRev = patch.deployedRev;
		if (patch.approval !== undefined) set.approval = patch.approval;
		if (patch.direct !== undefined) set.direct = patch.direct;
		this.db.update(stack).set(set).where(eq(stack.id, id)).run();
	}

	/** Whether the label is held already: by an internal name (any stack, switched off or not) or by a gateway route. */
	labelTaken(label: string): boolean {
		return labelHolders(this.db, label).length > 0;
	}

	/** The first internal name of a stack made with the wizard: enabled, open to anyone who reaches it, `none` auth. */
	insertExposure(
		stackId: string,
		name: { label: string; service: string; port: number },
		now: number,
	): void {
		this.db
			.insert(stackExposure)
			.values({
				id: randomBytes(6).toString("hex"),
				stackId,
				label: name.label,
				service: name.service,
				port: name.port,
				enabled: true,
				access: { kind: "any" },
				auth: "none",
				updatedAt: now,
			})
			.run();
	}

	/** The stack and everything keyed by its id (not the sealed secrets: `SecretStore.deletePrefix`). */
	delete(id: string): void {
		this.db.transaction((tx) => {
			tx.delete(stackRevision).where(eq(stackRevision.stackId, id)).run();
			tx.delete(stackEnv).where(eq(stackEnv.stackId, id)).run();
			tx.delete(stackIp).where(eq(stackIp.stackId, id)).run();
			tx.delete(stackExposure).where(eq(stackExposure.stackId, id)).run();
			tx.delete(stackSubnet).where(eq(stackSubnet.stackId, id)).run();
			tx.delete(stack).where(eq(stack.id, id)).run();
		});
	}

	// ---- revisions ----

	insertRevision(row: RevisionRow): void {
		this.db
			.insert(stackRevision)
			.values({ ...row, risks: row.riskKeys })
			.run();
	}

	updateRevision(stackId: string, rev: number, patch: RevisionPatch): void {
		if (Object.keys(patch).length === 0) return;
		this.db
			.update(stackRevision)
			.set(columns(patch))
			.where(
				and(eq(stackRevision.stackId, stackId), eq(stackRevision.rev, rev)),
			)
			.run();
	}

	revision(stackId: string, rev: number): RevisionRow | null {
		const r = this.db
			.select()
			.from(stackRevision)
			.where(
				and(eq(stackRevision.stackId, stackId), eq(stackRevision.rev, rev)),
			)
			.get();
		return r ? toRevision(r) : null;
	}

	/** Newest first. */
	revisions(stackId: string, limit: number): RevisionRow[] {
		return this.db
			.select()
			.from(stackRevision)
			.where(eq(stackRevision.stackId, stackId))
			.orderBy(desc(stackRevision.rev))
			.limit(limit)
			.all()
			.map(toRevision);
	}

	latestRevision(stackId: string): RevisionRow | null {
		return this.revisions(stackId, 1)[0] ?? null;
	}

	maxRev(stackId: string): number {
		return (
			this.db
				.select({ max: sql<number | null>`max(${stackRevision.rev})` })
				.from(stackRevision)
				.where(eq(stackRevision.stackId, stackId))
				.get()?.max ?? 0
		);
	}

	/** Revisions that were `running` when their job ended or vanished. */
	running(): RevisionRow[] {
		return this.db
			.select()
			.from(stackRevision)
			.where(eq(stackRevision.result, "running"))
			.all()
			.map(toRevision);
	}

	/** Keeps the newest `keep` revisions and the deployed one. */
	pruneRevisions(
		stackId: string,
		deployedRev: number | null,
		keep = this.retention().revisionsKept,
	): void {
		const newest = this.revisions(stackId, keep);
		const oldest = newest.at(-1)?.rev;
		if (oldest === undefined || newest.length < keep) return;
		this.db
			.delete(stackRevision)
			.where(
				and(
					eq(stackRevision.stackId, stackId),
					lt(stackRevision.rev, oldest),
					deployedRev === null
						? sql`1 = 1`
						: ne(stackRevision.rev, deployedRev),
				),
			)
			.run();
	}
}
