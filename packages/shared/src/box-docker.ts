import { z } from "zod";
import type { AgentOpTable } from "./boxes.js";
import {
	ContainerState,
	DockerImageRef,
	ImageId,
	LOG_LIMITS,
} from "./docker.js";

// The Docker operations of the agent on a second box (second-box phase 3). A fixed list and nothing else: no operation runs a spec,
// builds an image, or creates a volume or a network. Box 1's `RemoteDocker` (packages/host) calls them and the agent answers them
// with the box's own Docker (apps/server/src/agent/docker-ops.ts).
//
// Both sides check: the agent checks every argument again by itself, and box 1 checks every answer against the schemas here, which
// bound each list, each text and each record. Which box a thing is on, and which app it belongs to, is never taken from the box.
// The rows of a list are checked one by one, by box 1 (`fitRow`): the operation's own result schema only bounds how many there
// are, so that one odd name or number of one container does not take the whole list with it.

export const BOX_DOCKER_LIMITS = {
	/** Entries of a list. */
	LIST: 2000,
	STATS_IDS: 500,
	EXEC_ARGS: 64,
	/** Bytes (UTF-8) of one argument of a command. */
	EXEC_ARG_BYTES: 4096,
	EXEC_TIMEOUT_MS: 120_000,
	/** Bytes of each output stream of a command. */
	EXEC_BYTES: 1024 * 1024,
	LOG_IDS: 50,
	LOG_TAIL: 10_000,
	/** Log streams and shells open on one box at once: each is a process of the agent there. */
	STREAMS: 8,
	/** Lines a second one log stream carries; the rest is counted and left out. */
	LOG_LINES_PER_SEC: 2000,
	/** Characters of one log line (the driver's cut plus its marker). */
	LOG_LINE_CHARS: LOG_LIMITS.MAX_LINE_CHARS + 64,
	SHELL_SIZE: 1000,
	/** Labels of one container, image, volume or network, and the characters of one value. */
	LABELS: 100,
	LABEL_VALUE: 1000,
} as const;

const L = BOX_DOCKER_LIMITS;

export const DOCKER_EVENT_TOPIC = "docker.event";

/** The whole id of a container: box 1 resolves names and short ids before it asks. */
export const FullContainerId = z.string().regex(/^[a-f0-9]{64}$/);
export type FullContainerId = z.infer<typeof FullContainerId>;

/** A volume or network name as Docker takes it (compose puts the project in front). Never starts with a dash, never a path. */
const DockerName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const ProjectName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);

const Text = (max: number) => z.string().max(max);
/**
 * A name or a label of the box, as it is shown: a line break could fake a row of a list and a direction mark turn text around,
 * so control and format characters become the replacement character.
 */
export const Shown = (max: number) =>
	Text(max).transform((value) =>
		value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "\uFFFD"),
	);
/** An id as Docker writes one (`sha256:...`, hex): printable, without spaces, so it cannot fake a row either. */
const PlainId = Text(80).regex(/^[\x21-\x7e]*$/);
/** Milliseconds a `Date` can hold. */
export const BOX_MAX_TIME = 8.64e15;
const Time = z.number().int().min(0).max(BOX_MAX_TIME);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Nothing = z.null();
const NoArgs = z.strictObject({});

const Labels = z
	.record(Shown(256), Shown(L.LABEL_VALUE))
	.refine((labels) => Object.keys(labels).length <= L.LABELS);

const Mount = z.strictObject({
	type: z.enum(["bind", "volume"]),
	source: Text(1024),
	target: Text(1024),
	rw: z.boolean(),
	volume: Text(255).nullable(),
});

const Words = z.array(Text(255)).max(100);

export const ContainerWire = z.strictObject({
	id: FullContainerId,
	name: Shown(255),
	project: Shown(128).nullable(),
	service: Shown(255).nullable(),
	image: Shown(512),
	imageId: PlainId,
	state: ContainerState,
	health: z.enum(["healthy", "unhealthy", "starting"]).nullable(),
	exitCode: z.number().int().nullable(),
	startedAt: Time.nullable(),
	restartCount: count,
	ports: z.array(Shown(100)).max(100),
	networks: z
		.array(z.strictObject({ name: Shown(128), ip: Shown(64).nullable() }))
		.max(50),
	labels: Labels,
	mounts: z.array(Mount).max(100).optional(),
	unresolvedMounts: Words.optional(),
	security: z
		.strictObject({
			privileged: z.boolean(),
			capAdd: Words,
			networkMode: Text(255),
			pidMode: Text(255),
			ipcMode: Text(255),
			utsMode: Text(255),
			usernsMode: Text(255),
			devices: Words,
			securityOpt: Words,
			user: Text(255),
		})
		.optional(),
});
export type ContainerWire = z.infer<typeof ContainerWire>;

export const ImageWire = z.strictObject({
	id: PlainId,
	repoTags: z.array(Shown(512)).max(50),
	repoDigests: z.array(Shown(600)).max(50),
	sizeBytes: count,
	createdAt: Time.nullable(),
	labels: Labels.optional(),
});
export type ImageWire = z.infer<typeof ImageWire>;

export const VolumeWire = z.strictObject({
	name: Shown(255),
	driver: Shown(64),
	labels: Labels,
	mountpoint: Shown(1024),
	options: z
		.record(Text(256), Text(1024))
		.refine((options) => Object.keys(options).length <= 50),
	createdAt: Time.nullable(),
});
export type VolumeWire = z.infer<typeof VolumeWire>;

export const NetworkWire = z.strictObject({
	id: PlainId,
	name: Shown(255),
	driver: Shown(64),
	internal: z.boolean(),
	subnets: z
		.array(z.strictObject({ subnet: Shown(64), gateway: Shown(64).nullable() }))
		.max(10),
	labels: Labels,
	containers: z
		.array(z.strictObject({ id: PlainId, ipv4: Shown(64).nullable() }))
		.max(L.LIST),
});
export type NetworkWire = z.infer<typeof NetworkWire>;

const Bytes = z.number().min(0).finite();

export const ContainerStatsWire = z.strictObject({
	id: FullContainerId,
	cpuPercent: z.number().min(0).finite(),
	memoryBytes: count,
	memoryLimitBytes: count,
	netRxBytes: count.optional(),
	netTxBytes: count.optional(),
	blockReadBytes: count.optional(),
	blockWriteBytes: count.optional(),
	at: Time,
});

export const DockerInfoWire = z.strictObject({
	serverVersion: Text(64),
	composeVersion: Text(64),
	firewallBackend: Text(64).nullable(),
	rootDir: Text(1024),
	storageDriver: Text(64),
	available: z.boolean(),
});

export const DockerDiskWire = z.strictObject({
	imagesBytes: Bytes,
	containersBytes: Bytes,
	volumesBytes: Bytes,
	buildCacheBytes: Bytes,
});

export const DockerEventWire = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.enum(["container", "network", "volume", "image"]),
		action: Shown(64),
		id: Text(255),
		name: Shown(255).nullable(),
		project: Shown(128).nullable(),
		at: Time,
	}),
	z.strictObject({ type: z.literal("resync") }),
]);
export type DockerEventWire = z.infer<typeof DockerEventWire>;

/** One line after the answer of `docker.logs`; `end` says the logs were all sent (without it the connection broke). */
export const DockerLogWire = z.union([
	z.strictObject({
		id: FullContainerId,
		stream: z.enum(["stdout", "stderr"]),
		at: z.number().int(),
		text: Text(L.LOG_LINE_CHARS),
	}),
	z.strictObject({ end: z.literal(true) }),
]);
export type DockerLogWire = z.infer<typeof DockerLogWire>;

const encoder = new TextEncoder();
const Argument = z
	.string()
	.max(L.EXEC_ARG_BYTES)
	.refine(
		(arg) =>
			!arg.includes("\0") && encoder.encode(arg).length <= L.EXEC_ARG_BYTES,
		"an argument is at most 4 KiB and holds no NUL",
	);

export const DockerExecArgs = z.strictObject({
	id: FullContainerId,
	argv: z.array(Argument).min(1).max(L.EXEC_ARGS),
	workdir: z
		.string()
		.max(4096)
		.regex(/^\/[^\0\r\n]*$/)
		.optional(),
	timeoutMs: z.number().int().min(1).max(L.EXEC_TIMEOUT_MS),
	maxBytes: z.number().int().min(1).max(L.EXEC_BYTES),
});

export const DockerExecWire = z.strictObject({
	code: z.number().int().nullable(),
	stdout: Text(L.EXEC_BYTES),
	stderr: Text(L.EXEC_BYTES),
	truncated: z.strictObject({ stdout: z.boolean(), stderr: z.boolean() }),
	timedOut: z.boolean(),
});

const NoBreaks = (max: number) =>
	z
		.string()
		.max(max)
		.regex(/^[^\0\r\n]*$/);

/** A registry login for one pull. It crosses only inside this call, never on a command line, and is not stored on the box. */
export const DockerAuthWire = z.strictObject({
	host: z
		.string()
		.max(255)
		.regex(
			/^(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])(?:\.(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]))*(?::[0-9]{1,5})?$/,
		),
	username: NoBreaks(200),
	password: NoBreaks(4096),
});

/**
 * The last row of a list the agent had to cut (too many entries, or too long for one line): how many it left out. Box 1 counts
 * them with the rows it cannot read itself, and says so where the list is shown.
 */
export const LeftOutRow = z.strictObject({
	leftOut: z.number().int().min(1).max(1_000_000_000),
});

const Id = z.strictObject({ id: FullContainerId });
/** A list of rows; each row is checked by itself where it arrives. */
const Rows = z.array(z.unknown()).max(L.LIST);

const ACTION_MS = 125_000;
const SLOW_LIST_MS = 30_000;
const SIZE_MS = 125_000;

export const DOCKER_OPS = {
	"docker.info": { args: NoArgs, result: DockerInfoWire },
	"docker.containers": {
		args: z.strictObject({
			project: ProjectName.optional(),
			all: z.boolean().optional(),
		}),
		result: Rows,
		timeoutMs: SLOW_LIST_MS,
	},
	"docker.container": { args: Id, result: z.unknown() },
	"docker.stats": {
		args: z.strictObject({
			ids: z.array(FullContainerId).max(L.STATS_IDS).optional(),
		}),
		result: Rows,
		timeoutMs: SLOW_LIST_MS,
	},
	"docker.images": {
		args: NoArgs,
		result: Rows,
		timeoutMs: SLOW_LIST_MS,
	},
	"docker.volumes": {
		args: NoArgs,
		result: Rows,
		timeoutMs: SLOW_LIST_MS,
	},
	"docker.volume.sizes": {
		args: NoArgs,
		result: z
			.record(z.string(), z.unknown())
			.refine((sizes) => Object.keys(sizes).length <= L.LIST),
		timeoutMs: SIZE_MS,
	},
	"docker.networks": {
		args: NoArgs,
		result: Rows,
		timeoutMs: SLOW_LIST_MS,
	},
	"docker.disk": { args: NoArgs, result: DockerDiskWire, timeoutMs: SIZE_MS },
	"docker.container.action": {
		args: z.strictObject({
			id: FullContainerId,
			action: z.enum(["start", "stop", "restart", "kill", "remove"]),
		}),
		result: Nothing,
		timeoutMs: ACTION_MS,
	},
	"docker.image.remove": {
		args: z.strictObject({ id: ImageId }),
		result: Nothing,
		timeoutMs: ACTION_MS,
	},
	/** Never removes an image a container uses; `all` takes unused tagged images too. */
	"docker.image.prune": {
		args: z.strictObject({
			all: z.boolean().optional(),
			// the images the panel showed: nothing outside the list goes
			only: z.array(ImageId).max(L.LIST).optional(),
		}),
		result: z.strictObject({
			reclaimedBytes: Bytes,
			removed: z.array(Text(80)).max(L.LIST),
		}),
		timeoutMs: 305_000,
	},
	"docker.volume.remove": {
		args: z.strictObject({ name: DockerName }),
		result: Nothing,
		timeoutMs: ACTION_MS,
	},
	"docker.exec": {
		args: DockerExecArgs,
		result: DockerExecWire,
		timeoutMs: L.EXEC_TIMEOUT_MS + 15_000,
	},
	"docker.image.pull": {
		args: z.strictObject({
			ref: DockerImageRef,
			auth: DockerAuthWire.optional(),
		}),
		result: z.strictObject({ digest: Text(100).nullable() }),
		progress: z.strictObject({ line: Text(1000) }),
		mode: "call",
		timeoutMs: 6 * 3_600_000,
		// the folder with the login is removed by the pull's own cleanup: the session waits for it
		settle: true,
	},
	"docker.logs": {
		args: z.strictObject({
			ids: z.array(FullContainerId).min(1).max(L.LOG_IDS),
			tail: z.number().int().min(0).max(L.LOG_TAIL),
			since: count.max(8_640_000_000_000_000).optional(),
			follow: z.boolean(),
		}),
		result: Nothing,
		mode: "stream",
	},
	"docker.shell": {
		args: z.strictObject({
			id: FullContainerId,
			cols: z.number().int().min(1).max(L.SHELL_SIZE),
			rows: z.number().int().min(1).max(L.SHELL_SIZE),
		}),
		result: Nothing,
		mode: "stream",
	},
} as const satisfies AgentOpTable;
