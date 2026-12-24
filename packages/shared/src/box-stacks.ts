import { z } from "zod";
import { AgentError, type AgentOpTable } from "./agent-wire.js";
import { DockerAuthWire, Shown } from "./box-docker.js";
import { BoxId } from "./ids.js";
import { JobId } from "./jobs.js";
import { ServiceName, StackId, StackName } from "./stack-names.js";
import { STACK_FILES, StackFilesChange, StackFilesChanged } from "./stacks.js";

// The operations of stacks on a second box (second-box phase 3). The box runs an apply as a `neo-job-<id>` unit that outlives the
// connection; box 1 follows it by id. The `job.*` operations are core: a unit that runs while box 1 is updated must still be
// followed and cancelled, so their wire format never changes without a new protocol number.
//
// Both sides check. The box checks the whole input again (`StackApplyWire`); box 1 checks every answer against the schemas here.

export const BOX_STACK_LIMITS = {
	/** The bytes of an apply's input. */
	INPUT_BYTES: 8 * 1024 * 1024,
	/** The bytes of the compose file. */
	FILES_BYTES: 1024 * 1024,
	ENV_KEYS: 512,
	ENV_VALUE: 64 * 1024,
	/** Bytes of one piece of a job's log. */
	LOG_BYTES: 256 * 1024,
	JOBS: 200,
} as const;

const L = BOX_STACK_LIMITS;

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const CommitId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const Env = z
	.record(z.string().max(256), z.string().max(L.ENV_VALUE))
	.refine((all) => Object.keys(all).length <= L.ENV_KEYS, "too many variables");

/**
 * Everything an apply on a box needs, secrets included: it crosses only as the body of `stack.apply.start`, is written 0600
 * there, and the unit reads and deletes it before its first log line. What only this server's own stacks have (hooks, a git
 * commit, addresses on neo-proxy, a removal) must be empty: the box takes inline stacks only.
 */
export const StackApplyWire = z.strictObject({
	v: z.literal(1),
	jobId: JobId,
	stackId: StackId,
	name: StackName,
	action: z.literal("deploy"),
	revision: z.number().int().positive(),
	sourceKind: z.literal("inline"),
	commit: z.null(),
	/** For the owner file of the stack's folders: this box's id on box 1, and a hash of box 1's machine id. */
	box: BoxId,
	createdBy: z.string().max(128),
	/** Phase 5 adds more paths. */
	files: z
		.array(
			z.strictObject({
				path: z.literal("compose.yaml"),
				text: z.string().max(L.FILES_BYTES),
			}),
		)
		.length(1),
	env: z.strictObject({ plain: Env, secret: Env }),
	/** The model box 1 checked: what runs, with the override. */
	frozen: z.looseObject({
		services: z.record(z.string().max(255), z.unknown()),
	}),
	frozenEnv: z.string().max(L.FILES_BYTES),
	override: z.string().max(4 * L.FILES_BYTES),
	/** sha256 of the model, the override and the `.env` above, as box 1 made them. */
	modelHash: Sha256,
	/** The port the stack opens on the box's LAN address; the box looks that nothing else listens on it. */
	directPort: z.number().int().min(1024).max(65535).nullable(),
	hooks: z.strictObject({ pre: z.literal(""), post: z.literal("") }),
	recreateNetworks: z.boolean(),
	registryAuth: z.array(DockerAuthWire).max(50),
	snapshot: z
		.strictObject({
			keepRevs: z.array(z.number().int().min(0)).max(1000),
			previousCommit: CommitId.nullable(),
			exclude: z.array(z.string().max(4096)).max(1000),
		})
		.nullable(),
	proxyIps: z
		.record(z.string(), z.string())
		.refine((all) => Object.keys(all).length === 0),
	remove: z.null(),
	service: z.null(),
	/**
	 * A rollback: the files of the folder go back to the copy the box took at that revision, before the compose file is
	 * written. A box that has no such copy says so in its note and deploys the rest.
	 */
	restore: z
		.strictObject({
			rev: z.number().int().min(0),
			/** Null: that revision has no copy of the files. */
			commit: CommitId.nullable(),
			/** What the owner calls the box, for the note. */
			on: z.string().max(100),
			/** Paths that are live data and left alone: what the compose files since that revision bind. */
			keep: z.array(z.string().max(4096)).max(5000),
			/** The copies since that revision: what each held back as live data is left alone too. */
			protect: z.array(CommitId).max(1000),
		})
		.nullable()
		.optional(),
});
export type StackApplyWire = z.infer<typeof StackApplyWire>;

const UnitId = {
	v: z.literal(1),
	jobId: JobId,
	stackId: StackId,
	name: StackName,
};

/** Start, stop, restart, down and up: the box has the files of the last deploy and needs no more than which app. */
export const StackActionWire = z.strictObject({
	...UnitId,
	action: z.enum(["up", "down", "restart", "stop", "start"]),
	service: ServiceName.nullable(),
});
export type StackActionWire = z.infer<typeof StackActionWire>;

/** The delete of an app. The box removes only what its owner file says is this app's. */
export const StackRemoveWire = z.strictObject({
	...UnitId,
	action: z.literal("remove"),
	removeVolumes: z.boolean(),
	removeProjectDir: z.boolean(),
});
export type StackRemoveWire = z.infer<typeof StackRemoveWire>;

export const StackUnitWire = z.discriminatedUnion("action", [
	StackApplyWire,
	StackActionWire,
	StackRemoveWire,
]);
export type StackUnitWire = z.infer<typeof StackUnitWire>;

/** What a unit of a box does for an app. */
export const StackUnitAction = z.enum([
	"deploy",
	"up",
	"down",
	"restart",
	"stop",
	"start",
	"remove",
]);
export type StackUnitAction = z.infer<typeof StackUnitAction>;

/** What the box's unit says it did. Nothing in it decides anything about what was checked: that is box 1's own record. */
export const StackApplyResultWire = z.strictObject({
	images: z
		.array(
			z.strictObject({
				service: Shown(255),
				image: Shown(600),
				digest: Shown(100).nullable(),
			}),
		)
		.max(200),
	filesCommit: CommitId.nullable(),
	// file names are the box's words too, and no longer than a path can be
	filesChanged: StackFilesChanged.extend({
		entries: z
			.array(StackFilesChange.extend({ path: Shown(4096) }))
			.max(STACK_FILES.CHANGED_MAX),
	}).nullable(),
	filesNote: Shown(500).nullable(),
	note: Shown(500).nullable(),
	durationMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
	step: Shown(100),
});

export const BoxJobState = z.enum([
	"running",
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
	"unknown",
]);
export type BoxJobState = z.infer<typeof BoxJobState>;

export const BoxJobStatus = z.strictObject({
	state: BoxJobState,
	/** The index of the step the job is in, or was in when it ended. */
	step: z.number().int().min(0).max(30).nullable(),
	percent: z.number().min(0).max(100).nullable(),
	message: Shown(500),
	result: StackApplyResultWire.optional(),
});
export type BoxJobStatus = z.infer<typeof BoxJobStatus>;

export const StackCheck = z.strictObject({
	/** Docker answers on the box. */
	docker: z.boolean(),
	/** `process.arch` of the box. */
	arch: z.string().max(32),
	/** `/srv/stacks/<name>` is there. */
	folder: z.boolean(),
	/** A compose project of that name has containers there. */
	project: z.boolean(),
	/** The stack that owns the files of that name on the box, or null. */
	owner: StackId.nullable(),
});
export type StackCheck = z.infer<typeof StackCheck>;

export const StackApplyStartArgs = z.strictObject({
	jobId: JobId,
	stackId: StackId,
	name: StackName,
	action: StackUnitAction,
	bytes: z.number().int().min(2).max(L.INPUT_BYTES),
	sha256: Sha256,
});
export type StackApplyStartArgs = z.infer<typeof StackApplyStartArgs>;

/** The line after the input: started now, started before, or why it was not. */
export const StackApplyStarted = z.union([
	z.strictObject({ started: z.boolean() }),
	z.strictObject({ failed: AgentError }),
]);
export type StackApplyStarted = z.infer<typeof StackApplyStarted>;

const Id = z.strictObject({ id: JobId });

export const STACK_OPS = {
	"stack.check": {
		args: z.strictObject({ name: StackName }),
		result: StackCheck,
	},
	"stack.apply.start": {
		args: StackApplyStartArgs,
		result: z.strictObject({ ready: z.literal(true) }),
		mode: "stream",
	},
	"job.status": { args: Id, result: BoxJobStatus, core: true },
	"job.log": {
		args: z.strictObject({
			id: JobId,
			from: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
			max: z.number().int().min(1).max(L.LOG_BYTES),
		}),
		result: z.strictObject({
			text: z.string().max(L.LOG_BYTES),
			/** The byte to ask from next. */
			next: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
			more: z.boolean(),
		}),
		core: true,
	},
	// a stop waits until the unit has stopped
	"job.cancel": {
		args: Id,
		result: z.null(),
		core: true,
		timeoutMs: 120_000,
	},
	"job.list": {
		args: z.strictObject({}),
		result: z
			.array(
				z.strictObject({
					id: JobId,
					kind: z.string().max(64),
					state: BoxJobState,
				}),
			)
			.max(L.JOBS),
		core: true,
	},
	"job.forget": { args: Id, result: z.null(), core: true },
} as const satisfies AgentOpTable;

/** What neod says about an app on another box, the same on the server and in the app. */
export const BOX_TEXT = {
	later: (what: string, box: string) =>
		`${what} an app on ${box} comes in a later version of neod.`,
	web: (box: string, address: string, port: number | null) =>
		`Web addresses for apps on ${box} come in a later version.${
			port === null ? "" : ` Reach it on its direct port: ${address}:${port}.`
		}`,
	hooks: (thisName: string) => `Hooks run on ${thisName} only for now.`,
	auto: (box: string) =>
		`Automatic updates need a backup. Apps on ${box} are backed up from a later version; update it with Update.`,
	files: (box: string) => `Files of apps on ${box} come in a later version.`,
	restorePlan: (box: string) =>
		`Which files change is not shown for apps on ${box} yet. A rollback puts back the files of that revision if ${box} still has its copy.`,
	backups: (box: string) => `Apps on ${box} are not backed up yet.`,
	source: (thisName: string, box: string) =>
		`Stacks from git or a folder run on ${thisName} for now. On ${box}, write the compose file here.`,
	lan: (box: string) =>
		`LAN access for apps on ${box} comes in a later version.`,
	notBackedUp: (box: string, thisName: string) =>
		`Apps on ${box} are not backed up yet. Their settings are kept on ${thisName}; the data in their volumes is not. Keep a copy of anything important.`,
};
