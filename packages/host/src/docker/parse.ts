import { ContainerState } from "@neo/shared/docker";
import type {
	ContainerMount,
	ContainerRecord,
	ContainerSecurity,
	ContainerStats,
	ImageRecord,
	NetworkRecord,
	VolumeRecord,
} from "../ports.js";

// Docker's JSON and text output to neo's records. Tolerant by design: unknown keys are ignored, missing keys take a
// default, so a Docker upgrade that adds or drops a field does not break a list.

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number =>
	typeof v === "number" && Number.isFinite(v) ? v : 0;
const obj = (v: unknown): Json => (isObject(v) ? v : {});
const strMap = (v: unknown): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const [k, val] of Object.entries(obj(v))) out[k] = str(val);
	return out;
};

/** Parses text that must be a JSON array (or a single object, as some commands print); [] for empty text. */
export function parseJsonList(text: string): Json[] {
	const trimmed = text.trim();
	if (trimmed === "") return [];
	const value: unknown = JSON.parse(trimmed);
	return (Array.isArray(value) ? value : [value]).filter(isObject);
}

/** One JSON object per line (`--format '{{json .}}'`); lines that are not JSON objects are skipped. */
export function parseJsonLines(text: string): Json[] {
	const out: Json[] = [];
	for (const line of text.split("\n")) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		try {
			const value: unknown = JSON.parse(t);
			if (isObject(value)) out.push(value);
		} catch {
			// not a record
		}
	}
	return out;
}

/** An RFC 3339 time (nanoseconds allowed) as UTC ms; null for the zero time and for text that is not a time. */
export function parseTime(value: unknown): number | null {
	if (typeof value !== "string" || value === "") return null;
	if (value.startsWith("0001-01-01")) return null;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? null : ms;
}

/** `1.5GiB`, `12.3MB`, `100kB`, `0B` (docker's human sizes) as bytes; 0 when it is not a size. */
export function parseSize(text: string): number {
	const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]*)\s*$/.exec(text);
	if (!m) return 0;
	const value = Number(m[1]);
	const unit = (m[2] ?? "").toLowerCase();
	const factors: Record<string, number> = {
		"": 1,
		b: 1,
		kb: 1000,
		mb: 1000 ** 2,
		gb: 1000 ** 3,
		tb: 1000 ** 4,
		kib: 1024,
		mib: 1024 ** 2,
		gib: 1024 ** 3,
		tib: 1024 ** 4,
	};
	return Math.round(value * (factors[unit] ?? 0));
}

// ---- containers ----

function portStrings(settings: Json, hostConfig: Json): string[] {
	const out: string[] = [];
	const live = obj(settings.Ports);
	const bindings =
		Object.keys(live).length > 0 ? live : obj(hostConfig.PortBindings);
	for (const [port, hosts] of Object.entries(bindings)) {
		if (!Array.isArray(hosts) || hosts.length === 0) {
			out.push(port);
			continue;
		}
		for (const h of hosts) {
			const host = obj(h);
			const ip = str(host.HostIp) || "0.0.0.0";
			out.push(`${ip}:${str(host.HostPort)}->${port}`);
		}
	}
	return out.sort();
}

/**
 * The binds and named volumes of a container, with the folder of the host each one is (`Source`: a named volume's is its
 * `_data` folder under the Docker root). A tmpfs is left out. A mount that cannot be read as a bind or a volume with a source and a
 * target (another type, no source) is not dropped silently: its type is listed as `unresolved`, so a judge of risk can fail closed.
 */
function mountsOf(value: unknown): {
	mounts: ContainerMount[];
	unresolved: string[];
} {
	const out: ContainerMount[] = [];
	const unresolved: string[] = [];
	if (value === null || value === undefined) return { mounts: out, unresolved };
	if (!Array.isArray(value)) return { mounts: out, unresolved: ["?"] };
	for (const raw of value) {
		const m = obj(raw);
		const type = str(m.Type);
		if (type === "tmpfs") continue;
		const source = str(m.Source);
		const target = str(m.Destination);
		if (
			(type !== "bind" && type !== "volume") ||
			source === "" ||
			target === ""
		) {
			unresolved.push(type || "?");
			continue;
		}
		out.push({
			type,
			source,
			target,
			rw: m.RW !== false,
			volume: type === "volume" ? str(m.Name) || null : null,
		});
	}
	return { mounts: out, unresolved };
}

const strList = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** The privileges of a container: `HostConfig` and `Config.User` of its inspect. A key Docker does not print is its default. */
function securityOf(c: Json): ContainerSecurity {
	const host = obj(c.HostConfig);
	return {
		privileged: host.Privileged === true,
		capAdd: strList(host.CapAdd),
		networkMode: str(host.NetworkMode),
		pidMode: str(host.PidMode),
		ipcMode: str(host.IpcMode),
		utsMode: str(host.UTSMode),
		usernsMode: str(host.UsernsMode),
		// devices, device cgroup rules (a root process with CAP_MKNOD can make any node a rule allows) and device requests
		devices: [
			...(Array.isArray(host.Devices)
				? host.Devices.map((d) => str(obj(d).PathOnHost) || "?")
				: []),
			...strList(host.DeviceCgroupRules).map((r) => `cgroup rule ${r}`),
			...(Array.isArray(host.DeviceRequests)
				? host.DeviceRequests.map(
						(r) => `request ${str(obj(r).Driver) || "device"}`,
					)
				: []),
		],
		securityOpt: strList(host.SecurityOpt),
		user: str(obj(c.Config).User),
	};
}

/** One element of `docker inspect` (a container) as a record. */
export function parseInspectContainer(value: unknown): ContainerRecord {
	const c = obj(value);
	const config = obj(c.Config);
	const state = obj(c.State);
	const settings = obj(c.NetworkSettings);
	const labels = strMap(config.Labels);
	const status = ContainerState.safeParse(str(state.Status));
	const health = str(obj(state.Health).Status);
	const networks = Object.entries(obj(settings.Networks)).map(([name, n]) => ({
		name,
		ip: str(obj(n).IPAddress) || null,
	}));
	const running = state.Running === true;
	const { mounts, unresolved } = mountsOf(c.Mounts);
	return {
		id: str(c.Id),
		name: str(c.Name).replace(/^\//, ""),
		stack: null,
		project: labels["com.docker.compose.project"] || null,
		service: labels["com.docker.compose.service"] || null,
		image: str(config.Image) || str(c.Image),
		state: status.success ? status.data : "dead",
		health:
			health === "healthy" || health === "unhealthy" || health === "starting"
				? health
				: null,
		exitCode: running ? null : num(state.ExitCode),
		startedAt: parseTime(state.StartedAt),
		restartCount: num(c.RestartCount),
		...(obj(c.HostConfig).AutoRemove === true ? { autoRemove: true } : {}),
		ports: portStrings(settings, obj(c.HostConfig)),
		networks: networks.sort((a, b) => a.name.localeCompare(b.name)),
		labels,
		imageId: str(c.Image),
		mounts,
		...(unresolved.length > 0 ? { unresolvedMounts: unresolved } : {}),
		security: securityOf(c),
	};
}

/** The array `docker inspect <ids>` prints. */
export function parseInspectContainers(text: string): ContainerRecord[] {
	return parseJsonList(text).map(parseInspectContainer);
}

// ---- images ----

/** One element of `docker image inspect`. */
export function parseInspectImage(value: unknown): ImageRecord {
	const i = obj(value);
	const strings = (v: unknown) =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
	return {
		id: str(i.Id),
		repoTags: strings(i.RepoTags).filter((t) => t !== "<none>:<none>"),
		repoDigests: strings(i.RepoDigests),
		sizeBytes: num(i.Size),
		createdAt: parseTime(i.Created),
		labels: strMap(obj(i.Config).Labels),
	};
}

export const parseImages = (text: string): ImageRecord[] =>
	parseJsonList(text).map(parseInspectImage);

// ---- volumes and networks ----

export function parseInspectVolume(value: unknown): VolumeRecord {
	const v = obj(value);
	return {
		name: str(v.Name),
		driver: str(v.Driver) || "local",
		labels: strMap(v.Labels),
		mountpoint: str(v.Mountpoint),
		options: strMap(v.Options),
		createdAt: parseTime(v.CreatedAt),
	};
}

export const parseVolumes = (text: string): VolumeRecord[] =>
	parseJsonList(text).map(parseInspectVolume);

export function parseInspectNetwork(value: unknown): NetworkRecord {
	const n = obj(value);
	const config = Array.isArray(obj(n.IPAM).Config)
		? (obj(n.IPAM).Config as unknown[])
		: [];
	return {
		id: str(n.Id),
		name: str(n.Name),
		driver: str(n.Driver),
		internal: n.Internal === true,
		subnets: config
			.map(obj)
			.filter((c) => str(c.Subnet) !== "")
			.map((c) => ({ subnet: str(c.Subnet), gateway: str(c.Gateway) || null })),
		labels: strMap(n.Labels),
		containers: Object.entries(obj(n.Containers)).map(([id, c]) => ({
			id,
			ipv4: str(obj(c).IPv4Address).split("/")[0] || null,
		})),
	};
}

export const parseNetworks = (text: string): NetworkRecord[] =>
	parseJsonList(text).map(parseInspectNetwork);

// ---- stats and disk usage ----

/** `docker stats --no-stream --format '{{json .}}'`: one object per running container. */
export function parseStats(text: string, at: number): ContainerStats[] {
	return parseJsonLines(text).map((s) => {
		const [used = "", limit = ""] = str(s.MemUsage).split("/");
		const [netRx = "", netTx = ""] = str(s.NetIO).split("/");
		const [blockRead = "", blockWrite = ""] = str(s.BlockIO).split("/");
		return {
			id: str(s.ID) || str(s.Container),
			cpuPercent: Number.parseFloat(str(s.CPUPerc).replace("%", "")) || 0,
			memoryBytes: parseSize(used),
			memoryLimitBytes: parseSize(limit),
			netRxBytes: parseSize(netRx),
			netTxBytes: parseSize(netTx),
			blockReadBytes: parseSize(blockRead),
			blockWriteBytes: parseSize(blockWrite),
			at,
		};
	});
}

/** `docker system df --format '{{json .}}'`: Images, Containers, Local Volumes, Build Cache. */
export function parseSystemDf(text: string): {
	imagesBytes: number;
	containersBytes: number;
	volumesBytes: number;
	buildCacheBytes: number;
} {
	const out = {
		imagesBytes: 0,
		containersBytes: 0,
		volumesBytes: 0,
		buildCacheBytes: 0,
	};
	for (const row of parseJsonLines(text)) {
		const size = parseSize(str(row.Size));
		const type = str(row.Type).toLowerCase();
		if (type.startsWith("image")) out.imagesBytes = size;
		else if (type.startsWith("container")) out.containersBytes = size;
		else if (type.includes("volume")) out.volumesBytes = size;
		else if (type.includes("build")) out.buildCacheBytes = size;
	}
	return out;
}

/** The size of each volume from `docker system df -v --format '{{json .}}'` (`-1` or `N/A` sizes are left out). */
export function parseVolumeSizes(text: string): Record<string, number> {
	const out: Record<string, number> = {};
	for (const doc of parseJsonLines(text)) {
		const volumes = Array.isArray(doc.Volumes) ? doc.Volumes : [];
		for (const v of volumes) {
			const row = obj(v);
			const name = str(row.Name);
			const size = str(row.Size);
			if (name && size && size !== "N/A") out[name] = parseSize(size);
		}
	}
	return out;
}

// ---- pull and prune output ----

/** `Digest: sha256:...` from the output of `docker pull`. */
export function parsePullDigest(text: string): string | null {
	const m = /Digest:\s*(sha256:[a-f0-9]{64})/.exec(text);
	return m?.[1] ?? null;
}

/** The ids and the reclaimed bytes from the output of `docker image prune`. */
export function parsePrune(text: string): {
	reclaimedBytes: number;
	removed: string[];
} {
	const removed: string[] = [];
	for (const line of text.split("\n")) {
		const m = /^deleted:\s*(sha256:[a-f0-9]{64})\s*$/.exec(line.trim());
		if (m?.[1]) removed.push(m[1]);
	}
	const size = /Total reclaimed space:\s*(.+)$/m.exec(text)?.[1] ?? "";
	return { reclaimedBytes: parseSize(size), removed };
}

// ---- logs ----

/**
 * A line of `docker logs --timestamps`: `2026-11-04T10:00:00.123456789Z text`.
 * `at` is UTC ms; `ns` is what the timestamp has below the millisecond (0 to 999999), so two lines of the same
 * millisecond keep their order; `text` is the rest of the line without the one separating space.
 */
export function parseLogLine(
	line: string,
): { at: number; ns: number; text: string } | null {
	const m =
		/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2}) ?(.*)$/s.exec(
			line,
		);
	if (!m) return null;
	const frac = (m[2] ?? "").padEnd(9, "0");
	const at = Date.parse(`${m[1]}.${frac.slice(0, 3)}${m[3]}`);
	if (Number.isNaN(at)) return null;
	return { at, ns: Number(frac.slice(3)), text: m[4] ?? "" };
}
