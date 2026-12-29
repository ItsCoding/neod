import { z } from "zod";
import { DESKTOP_ICON } from "./desktop.js";
import { Container, DockerVolume } from "./docker.js";
import { NeoError } from "./errors.js";
import { FILES } from "./files.js";
import { BoxId } from "./ids.js";
import { JobId } from "./jobs.js";
import { HostnameSpec, Port, SetDirectInput } from "./publishing.js";
import { StackSleepBadge } from "./sleep.js";
import { StackDataPlace } from "./stack-data.js";
import { EnvVarInput } from "./stack-env.js";
import {
	NewStackName,
	ServiceName,
	ShownStackId,
	StackId,
	StackName,
} from "./stack-names.js";
import {
	AbsolutePath,
	EpochMs,
	NormalisedAbsolutePath,
	noControl,
} from "./terminal.js";

export * from "./stack-names.js";

const Count = z.number().int().nonnegative();

export const Tag = z
	.string()
	.regex(/^[a-z0-9][a-z0-9-]*$/)
	.min(1)
	.max(24);
export type Tag = z.infer<typeof Tag>;

/** The text of a compose file: at most 256 KiB, no NUL. */
export const ComposeText = z
	.string()
	.max(262144)
	.refine((value) => !value.includes("\0"), {
		message: "must not contain NUL",
	});
export type ComposeText = z.infer<typeof ComposeText>;

export const ComposeFileName = z.enum([
	"compose.yaml",
	"compose.yml",
	"docker-compose.yaml",
	"docker-compose.yml",
]);
export type ComposeFileName = z.infer<typeof ComposeFileName>;

/** A compose file inside a repository: relative, plain segments, ends in `.yml` or `.yaml`. */
export const ComposePath = z
	.string()
	.max(200)
	.regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
	.refine((value) => value.split("/").every((s) => s !== "." && s !== ".."), {
		message: "must not contain '.' or '..' segments",
	})
	.refine((value) => /\.ya?ml$/.test(value), {
		message: "must end in .yml or .yaml",
	});
export type ComposePath = z.infer<typeof ComposePath>;

// ---- git URLs (D15) ----

export interface ParsedGitUrl {
	kind: "https" | "ssh";
	host: string;
	port: number | null;
	path: string;
	normalised: string;
}

const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const GIT_PATH_RE = /^\/[A-Za-z0-9._~+-]+(?:\/[A-Za-z0-9._~+-]+)*$/;
const BAD_CHARS = /[\s\p{Cc}\p{Zl}\p{Zp}]/u;

/** Parses a git URL; null with the reason in `error` when D15 refuses it. */
export function tryParseGitUrl(
	raw: string,
): { ok: true; value: ParsedGitUrl } | { ok: false; error: string } {
	const fail = (error: string) => ({ ok: false as const, error });
	if (raw.length === 0 || raw.length > 500) return fail("not a valid git URL");
	if (raw.startsWith("-")) return fail("must not start with a dash");
	if (BAD_CHARS.test(raw))
		return fail("must not contain spaces or control characters");

	let kind: "https" | "ssh";
	let authority: string;
	let path: string;
	const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw);
	if (scheme && raw.startsWith(`${scheme[1]}://`)) {
		const name = (scheme[1] as string).toLowerCase();
		if (name !== "https" && name !== "ssh")
			return fail("only https:// and ssh:// (or git@host:path) are allowed");
		kind = name;
		const rest = raw.slice(name.length + 3);
		const slash = rest.indexOf("/");
		if (slash === -1) return fail("the URL has no repository path");
		authority = rest.slice(0, slash);
		path = rest.slice(slash);
		if (/[?#]/.test(path)) return fail("must not have a query or a fragment");
	} else {
		// scp-like: git@host:path (exactly the user `git`)
		const scp = /^git@([^:/@]+):(.+)$/.exec(raw);
		if (!scp)
			return fail("only https:// and ssh:// (or git@host:path) are allowed");
		if ((scp[2] as string).startsWith("/") || /[?#:]/.test(scp[2] as string))
			return fail("not a valid git URL");
		kind = "ssh";
		authority = `git@${scp[1]}`;
		path = `/${scp[2]}`;
	}

	let host = authority;
	let user: string | null = null;
	const at = authority.lastIndexOf("@");
	if (at !== -1) {
		user = authority.slice(0, at);
		host = authority.slice(at + 1);
	}
	if (kind === "https" && user !== null)
		return fail("must not contain a user name or password");
	if (kind === "ssh" && user !== "git") return fail("the ssh user must be git");
	let port: number | null = null;
	const colon = host.lastIndexOf(":");
	if (colon !== -1) {
		const text = host.slice(colon + 1);
		if (!/^[0-9]{1,5}$/.test(text)) return fail("not a valid port");
		port = Number(text);
		if (port < 1 || port > 65535) return fail("not a valid port");
		host = host.slice(0, colon);
	}
	if (!HOST_RE.test(host) || host.includes(".."))
		return fail("not a valid host name");
	if (
		!GIT_PATH_RE.test(path) ||
		path.split("/").some((s) => s === "." || s === "..")
	)
		return fail("not a valid repository path");

	const hostPort = port === null ? host : `${host}:${port}`;
	const normalised =
		kind === "https"
			? `https://${hostPort}${path}`
			: `ssh://git@${hostPort}${path}`;
	return { ok: true, value: { kind, host, port, path, normalised } };
}

/** Like `tryParseGitUrl`, but throws INVALID. */
export function parseGitUrl(raw: string): ParsedGitUrl {
	const result = tryParseGitUrl(raw);
	if (!result.ok) throw new NeoError("INVALID", result.error);
	return result.value;
}

/** A git URL as the owner typed it; the parsed value is the normalised form (scp-like becomes `ssh://`). */
export const GitUrl = z
	.string()
	.max(500)
	.transform((value, ctx) => {
		const result = tryParseGitUrl(value);
		if (!result.ok) {
			ctx.addIssue({ code: "custom", message: result.error });
			return z.NEVER;
		}
		return result.value.normalised;
	});
export type GitUrl = z.infer<typeof GitUrl>;

export const GitRef = z
	.string()
	.min(1)
	.max(100)
	.regex(/^[A-Za-z0-9._/-]+$/)
	.refine(
		(value) =>
			!value.includes("..") &&
			!value.includes("//") &&
			!value.startsWith("-") &&
			!value.startsWith("/") &&
			!value.endsWith("/") &&
			!value.endsWith(".lock") &&
			!value.endsWith("."),
		{ message: "not a valid branch or tag name" },
	);
export type GitRef = z.infer<typeof GitRef>;

// ---- sources and settings ----

export const StackSource = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("inline") }),
	z.object({
		kind: z.literal("directory"),
		path: NormalisedAbsolutePath,
		composeFile: ComposeFileName,
	}),
	z.object({
		kind: z.literal("git"),
		url: GitUrl,
		branch: GitRef,
		composePath: ComposePath,
		auth: z.enum(["none", "deployKey", "token"]),
		allowLan: z.boolean(),
	}),
]);
export type StackSource = z.infer<typeof StackSource>;

export const AutoDeploy = z.object({
	mode: z.enum(["manual", "poll", "webhook"]),
	pollMinutes: z.union([
		z.literal(1),
		z.literal(5),
		z.literal(15),
		z.literal(60),
	]),
});
export type AutoDeploy = z.infer<typeof AutoDeploy>;

export const RestartPolicy = z.enum([
	"compose",
	"unless-stopped",
	"always",
	"on-failure",
]);
export type RestartPolicy = z.infer<typeof RestartPolicy>;

export const StackState = z.enum([
	"running",
	"partial",
	"stopped",
	"crashloop",
	"starting",
	"stopping",
	"updating",
	"waiting-nas",
	"waiting-disk",
]);
export type StackState = z.infer<typeof StackState>;

export const StackOp = z.enum([
	"deploy",
	"up",
	"down",
	"restart",
	"stop",
	"start",
	"rollback",
	"delete",
	"pull",
	"backup",
	"restore",
	"pause",
	"unpause",
	"data-move",
]);
export type StackOp = z.infer<typeof StackOp>;

export const DeployTrigger = z.enum([
	"create",
	"manual",
	"webhook",
	"poll",
	"rollback",
	"env",
	"image-update",
	"approval",
]);
export type DeployTrigger = z.infer<typeof DeployTrigger>;

export const DeployResult = z.enum([
	"running",
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
	"needs-approval",
]);
export type DeployResult = z.infer<typeof DeployResult>;

// ---- compose analysis ----

/** D8: deployable after an explicit acknowledgement; they block auto-deploy when the set grows. */
export const RiskCode = z.enum([
	"privileged",
	"cap_add",
	"devices",
	"network_mode_host",
	"pid_host",
	"ipc_host",
	"userns_host",
	"security_opt_unconfined",
	"docker_socket",
	"bind_outside_roots",
	"sysctls",
	"cgroup_parent",
	"published_ports",
	// Added after the first review of M1 to M4: what a compose file can still reach that the codes above do not name.
	"shares_namespace",
	"volume_mount",
	"network_driver",
	"unreviewed_option",
]);
export type RiskCode = z.infer<typeof RiskCode>;

export const IssueCode = z.enum([
	...RiskCode.options,
	"syntax",
	"refused-path",
	"env-file",
	"network-mode",
	"variable",
	"nas-down",
	"nas-path",
	"port-conflict",
	"network-policy",
]);
export type IssueCode = z.infer<typeof IssueCode>;

export const ComposeIssue = z.object({
	severity: z.enum(["error", "warning"]),
	code: IssueCode,
	service: z.string().nullable(),
	message: z.string(),
	line: z.number().int().nullable(),
});
export type ComposeIssue = z.infer<typeof ComposeIssue>;

export const MountView = z.object({
	kind: z.enum(["volume", "bind", "nas", "nfs-volume", "tmpfs"]),
	source: z.string().nullable(),
	target: z.string(),
	readOnly: z.boolean(),
	origin: z.enum(["compose", "neo"]),
	exists: z.boolean().nullable(),
	nas: z.object({ mount: z.string(), mounted: z.boolean() }).nullable(),
	/** The compose service the mount belongs to. */
	service: ServiceName,
});
export type MountView = z.infer<typeof MountView>;

export const ComposeService = z.object({
	name: ServiceName,
	image: z.string().nullable(),
	build: z.boolean(),
	ports: z.array(
		z.object({ container: Count, protocol: z.enum(["tcp", "udp"]) }),
	),
	exposes: z.array(Count),
	networkMode: z.string().nullable(),
	mounts: z.array(MountView),
});
export type ComposeService = z.infer<typeof ComposeService>;

export const ComposeCheck = z.object({
	ok: z.boolean(),
	issues: z.array(ComposeIssue),
	services: z.array(ComposeService),
	variables: z.array(
		z.object({
			name: z.string(),
			hasDefault: z.boolean(),
			required: z.boolean(),
			usedBy: z.array(ServiceName),
		}),
	),
	risks: z.array(RiskCode),
	/** Every flag the deploy will ask for as `code|service|detail` (the codes alone hide which path or stack it is about). */
	riskKeys: z.array(z.string()).optional(),
	/** Those of `riskKeys` the deployed revision of this stack was allowed already: they need no tick. */
	allowed: z.array(z.string()).optional(),
});
export type ComposeCheck = z.infer<typeof ComposeCheck>;

// ---- stacks ----

export const STACK_ICON = {
	PATH: "/api/docker/stack-icon",
	/** The longest side the browser scales an uploaded picture to. */
	SIDE: 256,
} as const;

/** The one icon the server picked for a stack: the owner's, the App Store's or the web page's. */
export const StackIconRef = z.object({
	url: z.string(),
	kind: z.enum(["own", "store", "web"]),
});
export type StackIconRef = z.infer<typeof StackIconRef>;

export const Stack = z.object({
	id: StackId,
	name: StackName,
	source: z.enum(["inline", "directory", "git"]),
	gitBranch: z.string().nullable(),
	gitCommit: z.string().nullable(),
	tags: z.array(Tag),
	description: z.string(),
	state: StackState,
	/** Sleep when idle, for a stack that has it on. */
	sleep: StackSleepBadge.optional(),
	busy: z
		.object({ op: StackOp, jobId: JobId.nullable(), since: EpochMs })
		.nullable(),
	containers: z.object({ up: Count, total: Count }),
	restarts10m: Count,
	cpuPercent: z.number().nullable(),
	memoryBytes: Count.nullable(),
	lastDeploy: z
		.object({
			rev: Count,
			at: EpochMs,
			trigger: DeployTrigger,
			result: DeployResult,
		})
		.nullable(),
	internalUrl: z.string().nullable(),
	publicHostnames: z.array(z.string()),
	directPort: z.string().nullable(),
	/** A stack on another box whose direct port is not open yet: it opens with the next deploy. */
	directPending: z.boolean().optional(),
	images: z.array(z.string()),
	hasNas: z.boolean(),
	pendingApproval: z.boolean(),
	/**
	 * The project folder is neo's own (`/srv/stacks/<name>`: an inline or git stack, or a git stack that was detached), so
	 * deleting the stack may remove it on request. A directory stack over the owner's own folder is false. Absent in older answers.
	 */
	ownFolder: z.boolean().optional(),
	/** The box the stack is on. Absent: this server. */
	box: BoxId.optional(),
	/** A stack on another box: no backup holds the data in its volumes. */
	notBackedUp: z.boolean().optional(),
	/** A stack on a box that is away: since when. Nothing of it counts as running. */
	offlineSince: EpochMs.optional(),
	/** The picture the server picked; the browser loads no other. Absent in older answers. */
	icon: StackIconRef.nullable().optional(),
	createdAt: EpochMs,
});
export type Stack = z.infer<typeof Stack>;

export const StackDetail = Stack.extend({
	/** Hook texts and what the approval names are shown only with full access on this network: a hook that is set reads `WITHHELD`, an approval has no details and no token. */
	withheld: z.literal(true).optional(),
	sourceSpec: StackSource,
	autoDeploy: AutoDeploy,
	restartPolicy: RestartPolicy,
	hooks: z.object({ pre: z.string(), post: z.string() }),
	limits: z.record(
		z.string(),
		z.object({
			cpus: z.number().nullable(),
			memoryMiB: z.number().int().nullable(),
		}),
	),
	lanAccess: z.boolean(),
	projectDir: z.string(),
	composeFile: z.string(),
	neoDir: z.string(),
	commandLine: z.string(),
	/** A path the stack names that did not answer: its services (and what they mount) are then not known. */
	unanswered: z.string().optional(),
	/** The compose file was not analysed: that no services are listed says nothing about what the stack has. */
	servicesUnread: z.boolean().optional(),
	deployedRev: Count.nullable(),
	composeDirty: z.boolean(),
	envDirty: z.boolean(),
	approval: z
		.object({
			commit: z.string().nullable(),
			risks: z.array(RiskCode),
			/** `code|service|detail` of what is new. */
			details: z.array(z.string()),
			/** Those of the waiting revision that are allowed already: shown without a tick. */
			allowed: z.array(z.string()).optional(),
			/** Identifies the revision (commit, compose text, flags) that waits; `approve` must send it back. */
			token: z.string(),
			/** What the owner should know besides: the stack's folder could not be put back. */
			note: z.string().optional(),
			at: EpochMs,
		})
		.nullable(),
	services: z.array(ComposeService),
	containerList: z.array(Container),
	webhook: z
		.object({ url: z.string().nullable(), lastDelivery: EpochMs.nullable() })
		.nullable(),
	poll: z
		.object({ lastCheck: EpochMs.nullable(), error: z.string().nullable() })
		.nullable(),
	deployKey: z
		.object({ publicKey: z.string(), fingerprint: z.string() })
		.nullable(),
});
export type StackDetail = z.infer<typeof StackDetail>;

/** The detail of the stack after `stacks.git.detach`, and what the cleanup could not remove (empty when all of it went). */
export const DetachGitResult = StackDetail.extend({
	warnings: z.array(z.string()),
});
export type DetachGitResult = z.infer<typeof DetachGitResult>;

/** Limits of the file snapshots a deploy takes (docs/stack-files.md). */
export const STACK_FILES = {
	/** The files of one snapshot add up to at most this many bytes. */
	SNAPSHOT_MAX_BYTES: 50 * 1024 * 1024,
	/** A change list names at most this many files; the rest is counted. */
	CHANGED_MAX: 500,
	/** A text diff is sent for files up to this size. */
	DIFF_MAX_BYTES: FILES.MAX_EDIT_BYTES,
	/** The snapshot taken before a rollback is kept this long. */
	PRE_ROLLBACK_KEEP_MS: 7 * 24 * 3600 * 1000,
	/** The snapshot repository is compacted at most this often. */
	GC_EVERY_MS: 24 * 3600 * 1000,
} as const;

/** A path inside a stack's folder: relative, normalised, no `.` or `..` segment, no control characters. */
export const StackFilePath = z
	.string()
	.min(1)
	.max(4096)
	.refine((value) => !value.startsWith("/"), { message: "must be relative" })
	.refine(noControl, { message: "must not contain control characters" })
	.refine(
		(value) =>
			value
				.split("/")
				.every((part) => part !== "" && part !== "." && part !== ".."),
		{ message: "must be normalised, without '.', '..' or '//'" },
	);
export type StackFilePath = z.infer<typeof StackFilePath>;

export const StackFilesChange = z.object({
	path: z.string(),
	change: z.enum(["A", "M", "D"]),
	bytes: Count,
});
export type StackFilesChange = z.infer<typeof StackFilesChange>;

/** The files a revision changed against the one before it (at most `STACK_FILES.CHANGED_MAX` are named). */
export const StackFilesChanged = z.object({
	entries: z.array(StackFilesChange).max(STACK_FILES.CHANGED_MAX),
	total: Count,
});
export type StackFilesChanged = z.infer<typeof StackFilesChanged>;

export const Revision = z.object({
	rev: Count,
	at: EpochMs,
	trigger: DeployTrigger,
	message: z.string(),
	commit: z.string().nullable(),
	composeSha256: z.string(),
	result: DeployResult,
	durationMs: Count.nullable(),
	note: z.string().nullable(),
	jobId: JobId.nullable(),
	images: z.array(
		z.object({
			service: z.string(),
			image: z.string(),
			digest: z.string().nullable(),
		}),
	),
	/** The deploy committed a snapshot of the stack's files. */
	filesVersioned: z.boolean(),
	filesChanged: StackFilesChanged.nullable(),
	/** Why the files were not versioned (too large, unreadable), when they were not. */
	filesNote: z.string().nullable(),
});
export type Revision = z.infer<typeof Revision>;

export const StacksEvent = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("snapshot"), stacks: z.array(Stack) }),
	z.object({ kind: z.literal("upsert"), stack: Stack }),
	z.object({ kind: z.literal("remove"), name: StackName }),
]);
export type StacksEvent = z.infer<typeof StacksEvent>;

// ---- inputs ----

const OpId = z.uuid();

/** The id of a deploy key the wizard made before its stack exists (3.4). */
export const GitDraftId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export type GitDraftId = z.infer<typeof GitDraftId>;

export const StackRefInput = z.object({ name: StackName });
export type StackRefInput = z.infer<typeof StackRefInput>;

/** Turns a git stack into a directory stack that keeps the files it checked out (`stacks.git.detach`). */
export const DetachGitInput = z.object({ name: StackName, opId: OpId });
export type DetachGitInput = z.infer<typeof DetachGitInput>;

export const CreateStackInput = z
	.object({
		opId: OpId,
		name: NewStackName,
		source: StackSource,
		compose: ComposeText.optional(),
		tags: z.array(Tag).max(8),
		description: z.string().max(500),
		env: z.array(EnvVarInput).max(500),
		internal: z.object({ service: ServiceName, port: Port }).nullable(),
		publicHostname: HostnameSpec.nullable(),
		deploy: z.boolean(),
		/**
		 * A git stack with a deploy key: the key the wizard made. Given, exactly that draft is used (gone: create is
		 * refused). Without it (an older client, the Assistant) a new key is made for the stack.
		 */
		gitDraftId: GitDraftId.optional(),
		/** The computer the stack runs on (absent: this server). Fixed once the stack is made. */
		box: BoxId.optional(),
		/** Where the app's data goes: the system disk (absent) or a data disk of this server. */
		dataPlace: StackDataPlace.optional(),
		/**
		 * A stack on another box: the one port opened on that box's LAN address with its first deploy (it is how the app is
		 * reached there). Refused for a stack of this server, which has its Publishing tab and internal name.
		 */
		direct: z
			.object({
				service: ServiceName,
				containerPort: Port,
				hostPort: SetDirectInput.shape.hostPort,
			})
			.nullable()
			.optional(),
		/**
		 * The wizard's Review step, for the first deploy of a pasted compose file (other sources ignore it): what the owner
		 * ticked, and the flags (`code|service|detail`, the compose check's `riskKeys`) that were shown with the ticks. A tick
		 * counts for those flags only; a file that asks for more waits for the owner. Only the panel sends it.
		 */
		review: z
			.object({
				acknowledge: z.array(RiskCode).max(20),
				riskKeys: z.array(z.string().max(262_144)).max(500),
			})
			.optional(),
	})
	.refine(
		(value) =>
			(value.source.kind === "inline") === (value.compose !== undefined),
		{
			message:
				"an inline stack needs its compose text, and only an inline stack has one",
			path: ["compose"],
		},
	);
export type CreateStackInput = z.infer<typeof CreateStackInput>;

export const CreateStackResult = z.object({
	name: StackName,
	jobId: JobId.nullable(),
});
export type CreateStackResult = z.infer<typeof CreateStackResult>;

export const ComposeGetResult = z.object({
	text: z.string(),
	sha256: z.string(),
	/**
	 * Names this text without saying anything of it: a keyed hash, for a reader that is not shown every value (a plain
	 * one would let a password in the text be guessed). Null without the server's key.
	 */
	readKey: z.string().nullable().optional(),
	deployedSha256: z.string().nullable(),
	deployedText: z.string().nullable(),
	/** directory and git stacks are edited in their folder or repository */
	readOnly: z.boolean(),
});
export type ComposeGetResult = z.infer<typeof ComposeGetResult>;

/** "What gets deployed": the last successful deploy's override and merged compose text. Neither holds a filled-in value. */
export const DeployedView = z.object({
	override: z.string().nullable(),
	merged: z.string().nullable(),
	/** The last successful deploy could not make `merged` (Compose older than 2.35, or a failed call). */
	mergeFailed: z.boolean(),
});
export type DeployedView = z.infer<typeof DeployedView>;

export const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

export const ComposeSaveInput = z.object({
	name: StackName,
	id: ShownStackId,
	text: ComposeText,
	baseSha256: Sha256Hex,
});
export type ComposeSaveInput = z.infer<typeof ComposeSaveInput>;

export const ComposeValidateInput = z.object({
	name: StackName.optional(),
	text: ComposeText,
	source: StackSource.optional(),
	/** For a new stack: the box it is meant for (absent: this server). A stack that exists is checked for its own box. */
	box: BoxId.optional(),
});
export type ComposeValidateInput = z.infer<typeof ComposeValidateInput>;

export const DeployInput = z.object({
	name: StackName,
	id: ShownStackId,
	opId: OpId,
	acknowledge: z.array(RiskCode).max(20),
	/**
	 * The keys (`ComposeCheck.riskKeys`) the dialog showed as new, with the ticks. A tick counts for those alone:
	 * whatever else is new waits for the owner.
	 */
	shown: z.array(z.string().max(262_144)).max(500).optional(),
	message: z.string().max(200).optional(),
});
export type DeployInput = z.infer<typeof DeployInput>;

export const DeployResultView = z.object({ jobId: JobId, rev: Count });
export type DeployResultView = z.infer<typeof DeployResultView>;

export const RollbackInput = z.object({
	name: StackName,
	id: ShownStackId,
	rev: z.number().int().nonnegative(),
	opId: OpId,
});
export type RollbackInput = z.infer<typeof RollbackInput>;

export const StackActionInput = z.object({
	name: StackName,
	id: ShownStackId,
	action: z.enum(["up", "down", "restart", "stop", "start"]),
	service: ServiceName.optional(),
	opId: OpId,
});
export type StackActionInput = z.infer<typeof StackActionInput>;

export const DeleteStackInput = z.object({
	name: StackName,
	id: ShownStackId,
	confirm: z.string().max(100),
	removeVolumes: z.boolean(),
	removeProjectDir: z.boolean(),
	opId: OpId,
});
export type DeleteStackInput = z.infer<typeof DeleteStackInput>;

export const StackSettingsPatch = z
	.object({
		tags: z.array(Tag).max(8).optional(),
		description: z.string().max(500).optional(),
		autoDeploy: AutoDeploy.optional(),
		restartPolicy: RestartPolicy.optional(),
		hooks: z
			.object({ pre: z.string().max(4000), post: z.string().max(4000) })
			.optional(),
		limits: z
			.record(
				ServiceName,
				z.object({
					cpus: z.number().positive().max(256).nullable(),
					memoryMiB: z.number().int().positive().max(4_194_304).nullable(),
				}),
			)
			.optional(),
		lanAccess: z.boolean().optional(),
		branch: GitRef.optional(),
		composePath: ComposePath.optional(),
	})
	.refine((value) => Object.values(value).some((v) => v !== undefined), {
		message: "at least one setting is needed",
	});
export type StackSettingsPatch = z.infer<typeof StackSettingsPatch>;

export const StackSettingsInput = z.object({
	name: StackName,
	id: ShownStackId,
	patch: StackSettingsPatch,
});
export type StackSettingsInput = z.infer<typeof StackSettingsInput>;

export const RevisionsInput = z.object({
	name: StackName,
	limit: z.number().int().min(1).max(100),
});
export type RevisionsInput = z.infer<typeof RevisionsInput>;

/**
 * One entry of a stack's deploy history (`stacks.deployments.list`): a `stack.deploy` job (with its revision) or a
 * `stack.action` job (start, stop, restart, take down), newest first. The log is `jobs.logTail` of `jobId`.
 */
export const Deployment = z.object({
	jobId: JobId,
	kind: z.enum(["deploy", "action"]),
	/** A deploy: the revision it made (may be pruned, the entry stays). An action: null. */
	rev: Count.nullable(),
	trigger: DeployTrigger.nullable(),
	/** A stack action: what it did (`up`, `down`, `restart`, `stop`, `start`; `pause` and `unpause` are sleep's). */
	action: z
		.enum(["up", "down", "restart", "stop", "start", "pause", "unpause"])
		.nullable(),
	/** The commit of a git stack's deploy, while its revision is kept. */
	commit: z.string().nullable(),
	state: DeployResult,
	startedAt: EpochMs,
	finishedAt: EpochMs.nullable(),
	durationMs: Count.nullable(),
	/** The failure or the note of the end, or the step the job is at. */
	message: z.string(),
});
export type Deployment = z.infer<typeof Deployment>;

export const DeploymentsInput = z.object({
	name: StackName,
	limit: z.number().int().min(1).max(1000).default(50),
});
export type DeploymentsInput = z.infer<typeof DeploymentsInput>;

export const RevisionComposeInput = z.object({
	name: StackName,
	rev: z.number().int().nonnegative(),
});
export type RevisionComposeInput = z.infer<typeof RevisionComposeInput>;

export const FilesStatusInput = StackRefInput;
export type FilesStatusInput = z.infer<typeof FilesStatusInput>;

/**
 * The folder against the deployed revision's snapshot. `none`: the stack has no snapshot (not an inline stack, or not
 * versioned). `unavailable`: the folder could not be compared (`note` says why).
 */
export const FilesStatus = z.object({
	state: z.enum(["none", "clean", "changed", "unavailable"]),
	deployedRev: Count.nullable(),
	changed: Count,
	/** The first changed paths (at most 50). */
	paths: z.array(z.string()).max(50),
	note: z.string().nullable(),
});
export type FilesStatus = z.infer<typeof FilesStatus>;

export const FilesDiffInput = z.object({
	name: StackName,
	rev: z.number().int().nonnegative(),
	path: StackFilePath,
});
export type FilesDiffInput = z.infer<typeof FilesDiffInput>;

const FilesDiffSide = z.object({
	bytes: Count,
	/** Only for a text file up to `STACK_FILES.DIFF_MAX_BYTES`. */
	text: z.string().nullable(),
});

export const FilesDiff = z.object({
	path: z.string(),
	change: z.enum(["A", "M", "D"]),
	binary: z.boolean(),
	before: FilesDiffSide.nullable(),
	after: FilesDiffSide.nullable(),
});
export type FilesDiff = z.infer<typeof FilesDiff>;

export const FilesRestorePlanInput = z.object({
	name: StackName,
	rev: z.number().int().nonnegative(),
});
export type FilesRestorePlanInput = z.infer<typeof FilesRestorePlanInput>;

/** What a rollback to a revision would do to the folder (the dry run the dialog lists). */
export const FilesRestorePlan = z.object({
	versioned: z.boolean(),
	note: z.string().nullable(),
	replace: z.array(z.string()).max(STACK_FILES.CHANGED_MAX),
	create: z.array(z.string()).max(STACK_FILES.CHANGED_MAX),
	delete: z.array(z.string()).max(STACK_FILES.CHANGED_MAX),
	total: Count,
});
export type FilesRestorePlan = z.infer<typeof FilesRestorePlan>;

export const ApprovalInput = z.object({
	name: StackName,
	opId: OpId,
	acknowledge: z.array(RiskCode).max(20),
	/** `StackDetail.approval.token`: the revision the owner looked at. */
	token: z.string().min(1).max(100),
});
export type ApprovalInput = z.infer<typeof ApprovalInput>;

export const PathBrowseInput = z.object({ dir: NormalisedAbsolutePath });
export type PathBrowseInput = z.infer<typeof PathBrowseInput>;

export const PathEntry = z.object({
	name: z.string(),
	dir: z.boolean(),
	sizeBytes: Count.nullable(),
	composeFile: ComposeFileName.nullable(),
});
export type PathEntry = z.infer<typeof PathEntry>;

// ---- storage, git (inputs of the stubs that later cards fill) ----

export const AddMountInput = z.object({
	name: StackName,
	service: ServiceName,
	kind: z.enum(["bind", "nas", "volume", "nfs-volume"]),
	source: z.string().min(1).max(4096),
	target: AbsolutePath,
	readOnly: z.boolean(),
});
export type AddMountInput = z.infer<typeof AddMountInput>;

export const RemoveMountInput = z.object({
	name: StackName,
	service: ServiceName,
	target: AbsolutePath,
});
export type RemoveMountInput = z.infer<typeof RemoveMountInput>;

/** A picture of the owner for a stack, as base64 of the PNG the browser made. */
export const StackIconUploadInput = z.object({
	name: StackName,
	png: z
		.string()
		.min(1)
		.max(Math.ceil(DESKTOP_ICON.MAX_BYTES / 3) * 4)
		.regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type StackIconUploadInput = z.infer<typeof StackIconUploadInput>;

export const StackIconAddressInput = z.object({
	name: StackName,
	url: z.string().min(1).max(2048),
});
export type StackIconAddressInput = z.infer<typeof StackIconAddressInput>;

/** A folder added in neo, edited: `service` and `target` name the row, the rest are its new values. */
export const UpdateMountInput = z.object({
	name: StackName,
	service: ServiceName,
	target: AbsolutePath,
	source: z.string().min(1).max(4096),
	newTarget: AbsolutePath,
	readOnly: z.boolean(),
});
export type UpdateMountInput = z.infer<typeof UpdateMountInput>;

export const GitAccessInput = z.object({
	url: GitUrl,
	branch: GitRef,
	auth: z.enum(["none", "deployKey", "token"]),
	allowLan: z.boolean(),
	name: StackName.optional(),
	/** The wizard's key before the stack exists (3.4 as built). */
	draftId: GitDraftId.optional(),
	/** Trust on first use: the owner saw the host key fingerprint of the last answer and accepts it (3.4). */
	trustHost: z.boolean().optional(),
	/**
	 * The fingerprints the owner saw (`hostKey.fingerprints` of the last answer). `trustHost` records a host key only
	 * when every key the server offers now is among them; without them it trusts nothing.
	 */
	trustFingerprints: z
		.array(z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/))
		.max(16)
		.optional(),
});
export type GitAccessInput = z.infer<typeof GitAccessInput>;

export const GitAccessResult = z.object({
	ok: z.boolean(),
	head: z.string().nullable(),
	error: z.string().nullable(),
	/**
	 * ssh only: the host key the server offered, and whether neo already trusted it. While `known` is false the owner
	 * may confirm it: `host` and every offered `fingerprints` entry (SHA256, `fingerprint` is the first) are what the
	 * panel shows, and a second call with `trustHost: true` records them.
	 */
	hostKey: z
		.object({
			fingerprint: z.string(),
			known: z.boolean(),
			host: z.string().optional(),
			fingerprints: z.array(z.string()).optional(),
			/** The confirmation was refused: the server offered another key than the one the owner saw. */
			changedSinceSeen: z.boolean().optional(),
			/** This call recorded the host key (trust on first use happened now, not earlier). */
			recorded: z.boolean().optional(),
		})
		.optional(),
});
export type GitAccessResult = z.infer<typeof GitAccessResult>;

export const GitDeployKeyInput = z.object({
	name: StackName.optional(),
	draftId: GitDraftId.optional(),
});
export type GitDeployKeyInput = z.infer<typeof GitDeployKeyInput>;

/** The setup a draft key was made for is over (the wizard was closed or left): the key and its private part go. */
export const GitDropDraftKeyInput = z.object({ draftId: GitDraftId });
export type GitDropDraftKeyInput = z.infer<typeof GitDropDraftKeyInput>;

export const GitDeployKeyResult = z.object({
	publicKey: z.string(),
	fingerprint: z.string(),
	draftId: z.string(),
});
export type GitDeployKeyResult = z.infer<typeof GitDeployKeyResult>;

export const WebhookSecretResult = z.object({
	url: z.string(),
	secret: z.string(),
});
export type WebhookSecretResult = z.infer<typeof WebhookSecretResult>;

export const PullNowResult = z.object({
	jobId: JobId.nullable(),
	head: z.string().nullable(),
});
export type PullNowResult = z.infer<typeof PullNowResult>;

export const StackStorage = z.object({
	volumes: z.array(DockerVolume),
	mounts: z.array(MountView),
});
export type StackStorage = z.infer<typeof StackStorage>;
