import { z } from "zod";
import { BoxId } from "./ids.js";
import { JobId } from "./jobs.js";
import { StackName } from "./stack-names.js";
import { EpochMs } from "./terminal.js";

const Count = z.number().int().nonnegative();
const Bytes = z.number().int().nonnegative();

/**
 * Where an entry of a list is. All three are absent when this server has no other box, or the other boxes were not asked for.
 */
const boxFields = {
	box: BoxId.optional(),
	/** The box is away: this is what it said last, at `seenAt`. Nothing offline counts as running. */
	offline: z.boolean().optional(),
	seenAt: EpochMs.nullable().optional(),
};

/** A container id as `docker ps` prints it (12 to 64 hex digits). Never a name: names may start with a dash. */
export const ContainerId = z.string().regex(/^[a-f0-9]{12,64}$/);
export type ContainerId = z.infer<typeof ContainerId>;

export const ContainerState = z.enum([
	"created",
	"running",
	"paused",
	"restarting",
	"exited",
	"dead",
	"removing",
]);
export type ContainerState = z.infer<typeof ContainerState>;

export const Container = z.object({
	id: z.string(),
	name: z.string(),
	/** A compose project name, which need not be one a stack of this panel could have. */
	stack: z.string().nullable(),
	project: z.string().nullable(),
	service: z.string().nullable(),
	image: z.string(),
	state: ContainerState,
	health: z.enum(["healthy", "unhealthy", "starting"]).nullable(),
	exitCode: z.number().int().nullable(),
	startedAt: EpochMs.nullable(),
	restartCount: Count,
	ports: z.array(z.string()),
	networks: z.array(z.object({ name: z.string(), ip: z.string().nullable() })),
	cpuPercent: z.number().nullable(),
	memoryBytes: Bytes.nullable(),
	...boxFields,
});
export type Container = z.infer<typeof Container>;

// ---- image references (the Docker reference grammar) ----

const PATH_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const REGISTRY_HOST =
	/^(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])(?:\.(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]))*(?::[0-9]{1,5})?$/;
const TAG = /^[\w][\w.-]{0,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/** Whether `ref` is `[registry[:port]/]path[/path][:tag][@sha256:<64 hex>]`; never starts with a dash. */
export function isDockerImageRef(ref: string): boolean {
	if (ref.length === 0 || ref.length > 255 || ref.startsWith("-")) return false;
	let name = ref;
	const at = name.indexOf("@");
	if (at !== -1) {
		if (!DIGEST.test(name.slice(at + 1))) return false;
		name = name.slice(0, at);
	}
	const lastSlash = name.lastIndexOf("/");
	const colon = name.lastIndexOf(":");
	if (colon > lastSlash) {
		if (!TAG.test(name.slice(colon + 1))) return false;
		name = name.slice(0, colon);
	}
	const parts = name.split("/");
	if (parts.length > 1) {
		const first = parts[0] as string;
		if (first.includes(".") || first.includes(":") || first === "localhost") {
			if (!REGISTRY_HOST.test(first)) return false;
			parts.shift();
		}
	}
	return parts.length > 0 && parts.every((part) => PATH_COMPONENT.test(part));
}

/**
 * A Docker image reference. Not named `ImageRef`: that name is the ISO image reference of the machines.
 */
export const DockerImageRef = z
	.string()
	.max(255)
	.refine(isDockerImageRef, { message: "not a valid image reference" });
export type DockerImageRef = z.infer<typeof DockerImageRef>;

export const ImageInfo = z.object({
	id: z.string(),
	repo: z.string().nullable(),
	tag: z.string().nullable(),
	digest: z.string().nullable(),
	sizeBytes: Bytes,
	createdAt: EpochMs.nullable(),
	usedBy: z.array(z.string()),
	containers: Count,
	update: z
		.object({
			checkedAt: EpochMs,
			available: z.boolean(),
			remoteDigest: z.string().nullable(),
			error: z.string().nullable(),
		})
		.nullable(),
	...boxFields,
});
export type ImageInfo = z.infer<typeof ImageInfo>;

export const VolumeName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
export type VolumeName = z.infer<typeof VolumeName>;

export const DockerVolume = z.object({
	name: z.string(),
	driver: z.string(),
	nfs: z.object({ mount: z.string(), subdir: z.string() }).nullable(),
	stack: z.string().nullable(),
	mountpoint: z.string(),
	sizeBytes: Bytes.nullable(),
	createdAt: EpochMs.nullable(),
	inUse: z.boolean(),
	backup: z
		.object({
			enabled: z.boolean(),
			lastAt: EpochMs.nullable(),
			lastResult: z.enum(["succeeded", "failed"]).nullable(),
		})
		.nullable(),
	/**
	 * neod put an app's data here: `used` by the app, `moved` (an old copy, the app uses a newer one), `kept` (the
	 * app was deleted) or what a move left (`StackDataOld.why`).
	 * `copy`: its id on the list of old copies. Not there for any other volume.
	 */
	data: z
		.object({
			state: z.enum(["used", "moved", "kept", "unused", "tried", "unfinished"]),
			stack: z.string(),
			name: z.string(),
			placeName: z.string(),
			copy: z.string().optional(),
		})
		.optional(),
	...boxFields,
});
export type DockerVolume = z.infer<typeof DockerVolume>;

export const DockerNetwork = z.object({
	id: z.string(),
	name: z.string(),
	driver: z.string(),
	subnet: z.string().nullable(),
	gateway: z.string().nullable(),
	internal: z.boolean(),
	stack: z.string().nullable(),
	containers: Count,
	system: z.boolean(),
	neoManaged: z.boolean(),
	...boxFields,
});
export type DockerNetwork = z.infer<typeof DockerNetwork>;

export const Registry = z.object({
	id: z.string(),
	host: z.string(),
	username: z.string(),
	note: z.string(),
	allowLan: z.boolean().optional(),
	lastCheck: z
		.object({ at: EpochMs, ok: z.boolean(), error: z.string().nullable() })
		.nullable(),
});
export type Registry = z.infer<typeof Registry>;

export const DockerInfoView = z.object({
	available: z.boolean(),
	version: z.string().nullable(),
	composeVersion: z.string().nullable(),
	firewallBackend: z.string().nullable(),
	proxySubnet: z.string(),
	diskUsage: z
		.object({
			imagesBytes: Bytes,
			containersBytes: Bytes,
			volumesBytes: Bytes,
			buildCacheBytes: Bytes,
		})
		.nullable(),
});
export type DockerInfoView = z.infer<typeof DockerInfoView>;

// ---- address plan (D6) and the subnet rule of owner-made networks ----

/** The ranges neo hands out itself (D6): an owner-made network may not overlap any of them. */
export const DOCKER_RESERVED_SUBNETS = [
	"172.17.0.0/16",
	"172.20.0.0/14",
	"172.29.0.0/16",
	"172.30.0.0/16",
] as const;
export const DOCKER_PROXY_NETWORK = "neo-proxy";

function ipv4ToInt(ip: string): number | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
		const n = Number(part);
		if (n > 255) return null;
		value = value * 256 + n;
	}
	return value;
}

/** `10.1.2.0/24` as [first, last] address numbers; null unless the address is the network address of the prefix. */
export function cidrRange(cidr: string): [number, number] | null {
	const match = /^([0-9.]+)\/([0-9]{1,2})$/.exec(cidr);
	if (!match) return null;
	const ip = ipv4ToInt(match[1] as string);
	const bits = Number(match[2]);
	if (ip === null || bits > 32) return null;
	const size = 2 ** (32 - bits);
	if (ip % size !== 0) return null;
	return [ip, ip + size - 1];
}

export function cidrOverlaps(a: string, b: string): boolean {
	const x = cidrRange(a);
	const y = cidrRange(b);
	return x !== null && y !== null && x[0] <= y[1] && y[0] <= x[1];
}

const PRIVATE_V4 = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];

const NetworkSubnet = z.string().superRefine((value, ctx) => {
	const range = cidrRange(value);
	const bits = Number(value.split("/")[1]);
	if (range === null || bits < 16 || bits > 29) {
		ctx.addIssue({
			code: "custom",
			message: "must be an IPv4 network from /16 to /29, e.g. 192.168.50.0/24",
		});
		return;
	}
	if (!PRIVATE_V4.some((net) => inside(value, net))) {
		ctx.addIssue({ code: "custom", message: "must be a private IPv4 range" });
		return;
	}
	if (DOCKER_RESERVED_SUBNETS.some((net) => cidrOverlaps(value, net))) {
		ctx.addIssue({
			code: "custom",
			message:
				"overlaps a range neod uses for Docker (172.17/16, 172.20/14, 172.29/16, 172.30/16)",
		});
	}
});

/** Whether `inner` lies completely inside `outer`. */
function inside(inner: string, outer: string): boolean {
	const a = cidrRange(inner);
	const b = cidrRange(outer);
	return a !== null && b !== null && a[0] >= b[0] && a[1] <= b[1];
}

// ---- inputs ----

export const ContainerActionInput = z.object({
	id: ContainerId,
	action: z.enum(["start", "stop", "restart", "kill", "remove"]),
	/** The box the container is on (absent: this server). */
	box: BoxId.optional(),
});
export type ContainerActionInput = z.infer<typeof ContainerActionInput>;

export const ContainerListInput = z.object({
	all: z.boolean(),
	/** Also the containers of the other boxes, each with its box. */
	boxes: z.boolean().optional(),
});
export type ContainerListInput = z.infer<typeof ContainerListInput>;

/** The lists of images, volumes and networks: with `boxes`, those of the other boxes too. */
/** Rows of one list of one other box that are not shown. */
export const DockerLeftOut = z.strictObject({
	box: BoxId,
	name: z.string(),
	list: z.enum(["containers", "images", "volumes", "networks"]),
	count: z.number().int().positive(),
});
export type DockerLeftOut = z.infer<typeof DockerLeftOut>;

export const DockerListInput = z
	.object({ boxes: z.boolean().optional() })
	.optional();
export type DockerListInput = z.infer<typeof DockerListInput>;

export const ImagePullInput = z.object({
	ref: DockerImageRef,
	opId: z.uuid(),
	box: BoxId.optional(),
});
export type ImagePullInput = z.infer<typeof ImagePullInput>;

/** An image id as `docker images` prints it, with or without the `sha256:` prefix. */
export const ImageId = z.string().regex(/^(sha256:)?[a-f0-9]{12,64}$/);
export const ImageRemoveInput = z.object({
	id: ImageId,
	box: BoxId.optional(),
});
export type ImageRemoveInput = z.infer<typeof ImageRemoveInput>;

export const ImagePruneInput = z.object({
	all: z.boolean(),
	/** The images a dialog showed: nothing outside the list is removed. */
	only: z.array(ImageId).max(2000).optional(),
	box: BoxId.optional(),
});
export type ImagePruneInput = z.infer<typeof ImagePruneInput>;

export const ImagePruneResult = z.object({
	reclaimedBytes: Bytes,
	removed: z.array(z.string()),
});
export type ImagePruneResult = z.infer<typeof ImagePruneResult>;

export const ImageUpdateInput = z.object({
	ref: DockerImageRef,
	redeploy: z.boolean(),
	opId: z.uuid(),
});
export type ImageUpdateInput = z.infer<typeof ImageUpdateInput>;

/** A relative directory below an NAS share: segments of `[A-Za-z0-9._-]`, no `.` or `..`. */
export const RelativeDir = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
	.refine((value) => value.split("/").every((s) => s !== "." && s !== ".."), {
		message: "must not contain '.' or '..' segments",
	});

export const VolumeCreateInput = z
	.object({
		name: VolumeName,
		driver: z.enum(["local", "nfs"]),
		nfs: z
			.object({
				mount: z.string().regex(/^[a-z][a-z0-9]{0,30}$/),
				subdir: RelativeDir,
			})
			.optional(),
	})
	.refine((value) => (value.driver === "nfs") === (value.nfs !== undefined), {
		message: "nfs settings belong to the nfs driver, and only to it",
	});
export type VolumeCreateInput = z.infer<typeof VolumeCreateInput>;

export const VolumeRemoveInput = z.object({
	name: VolumeName,
	confirm: z.string().max(100),
	box: BoxId.optional(),
});
export type VolumeRemoveInput = z.infer<typeof VolumeRemoveInput>;

export const NetworkCreateInput = z.object({
	name: VolumeName,
	subnet: NetworkSubnet.optional(),
	internal: z.boolean(),
});
export type NetworkCreateInput = z.infer<typeof NetworkCreateInput>;

export const NetworkRemoveInput = z.object({ name: VolumeName });
export type NetworkRemoveInput = z.infer<typeof NetworkRemoveInput>;

const RegistryHost = z
	.string()
	.max(255)
	.regex(
		/^(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])(?:\.(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]))*(?::[0-9]{1,5})?$/,
	);
export const RegistryInput = z.object({
	host: RegistryHost,
	username: z.string().min(1).max(200),
	password: z.string().min(1).max(4096),
	note: z.string().max(200),
	/** The registry is on the private network (a home registry); default no (3.9 as built). */
	allowLan: z.boolean().optional(),
});
export type RegistryInput = z.infer<typeof RegistryInput>;

export const RegistryIdInput = z.object({ id: z.string().min(1).max(100) });
export type RegistryIdInput = z.infer<typeof RegistryIdInput>;

export const LogStreamInput = z.object({
	stack: StackName.optional(),
	containers: z.array(ContainerId).max(100).optional(),
	tail: z.number().int().min(1).max(5000),
	since: EpochMs.optional(),
});
export type LogStreamInput = z.infer<typeof LogStreamInput>;

export const LogLine = z.object({
	at: EpochMs,
	seq: Count,
	/** The container id the line came from. */
	container: z.string(),
	/** The container name (`webapp-web-1`): what the log view shows, and what tells replicas of one service apart. */
	name: z.string(),
	service: z.string().nullable(),
	stream: z.enum(["stdout", "stderr"]),
	text: z.string(),
	level: z.enum(["debug", "info", "warn", "error"]).nullable(),
});
export type LogLine = z.infer<typeof LogLine>;

export const LogEvent = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("snapshot"),
		lines: z.array(LogLine),
		/** Why the log of a container is missing here (a box that did not answer): no lines does not mean an empty log then. */
		problems: z.array(z.string()).optional(),
	}),
	z.object({ kind: z.literal("lines"), lines: z.array(LogLine) }),
	z.object({ kind: z.literal("skipped"), count: Count }),
	z.object({ kind: z.literal("ended"), container: z.string() }),
]);
export type LogEvent = z.infer<typeof LogEvent>;

export const LOG_LIMITS = {
	MAX_LINE_CHARS: 8192,
	MAX_LINES_PER_SEC: 2000,
	BATCH_MS: 100,
} as const;

/** `{ jobId }`, the answer of every docker procedure that starts a job. */
export const DockerJobResult = z.object({ jobId: JobId });
export type DockerJobResult = z.infer<typeof DockerJobResult>;
