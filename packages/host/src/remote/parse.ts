import {
	ComposeProjectName,
	CoolifyInfo,
	MAX_SERVER_DISKS,
	RemoteContainerName,
	RemoteImage,
	RemotePath,
	RemoteVolumeName,
	ServerDisk,
	ServiceName,
} from "@neo/shared";
import type {
	RemoteContainer,
	RemoteDisk,
	RemoteFacts,
	RemoteListing,
	RemoteProject,
	RemoteStandalone,
	RemoteVolume,
	RemoteVolumeMount,
} from "./types.js";

// What the scripts of `templates.ts` print, read back. The text comes from a server that is trusted to be the owner's but is not
// trusted to be well formed: every value is checked and anything odd is dropped, never passed on.

const printable = (value: string, max: number): string =>
	value
		.replace(/\p{Cc}/gu, "")
		.trim()
		.slice(0, max);

export function parseTest(stdout: string): RemoteFacts {
	const values = new Map<string, string>();
	for (const line of stdout.split("\n")) {
		const at = line.indexOf("=");
		if (at > 0) values.set(line.slice(0, at), line.slice(at + 1));
	}
	const yes = (key: string) => values.get(key) === "1";
	const docker = yes("docker");
	const dockerSudo = !docker && yes("dockersudo");
	return {
		system: printable(values.get("system") ?? "", 100) || null,
		rights: {
			rsync: yes("rsync"),
			docker: docker || dockerSudo,
			dockerSudo,
			root: values.get("uid") === "0",
			sudo: yes("sudo"),
		},
	};
}

const MAX_FOLDERS = 2000;

/** The records of `BROWSE_SCRIPT` (NUL separated): `P path`, then `r|u name` pairs, `T` for more than the limit. */
export function parseBrowse(stdout: Buffer): RemoteListing {
	const parts = stdout.toString("utf8").split("\0");
	if (parts[0] !== "P" || parts[1] === undefined)
		throw new Error("the server did not answer with a folder");
	const path = RemotePath.safeParse(parts[1]);
	if (!path.success) throw new Error("the folder has a name neod cannot use");
	const base = path.data === "/" ? "" : path.data;
	const folders: RemoteListing["folders"] = [];
	let truncated = false;
	for (let i = 2; i + 1 < parts.length; i += 2) {
		const flag = parts[i];
		const name = parts[i + 1] ?? "";
		if (flag === "T") {
			truncated = true;
			break;
		}
		if ((flag !== "r" && flag !== "u") || name === "" || name.includes("/"))
			continue;
		const full = RemotePath.safeParse(`${base}/${name}`);
		// a name with control characters or a segment like `..` cannot be picked: it is not listed
		if (!full.success || name === "." || name === "..") continue;
		folders.push({ name, path: full.data, readable: flag === "r" });
		if (folders.length >= MAX_FOLDERS) {
			truncated = true;
			break;
		}
	}
	folders.sort((a, b) => a.name.localeCompare(b.name));
	const parent =
		path.data === "/"
			? null
			: path.data.slice(0, path.data.lastIndexOf("/")) || "/";
	return { path: path.data, parent, folders, truncated };
}

interface InspectLine {
	id?: unknown;
	name?: unknown;
	coolifyManaged?: unknown;
	coolifyProject?: unknown;
	coolifyResource?: unknown;
	coolifyEnvironment?: unknown;
	coolifyType?: unknown;
	image?: unknown;
	running?: unknown;
	project?: unknown;
	service?: unknown;
	workdir?: unknown;
	mounts?: unknown;
	ports?: unknown;
	envKeys?: unknown;
	/** True on the lines the scripts make from `docker ps` when an inspect failed. */
	partial?: unknown;
}

const asString = (v: unknown): string | null =>
	typeof v === "string" && v !== "" ? v : null;

/** What the panel shows of one project at most (`RemoteProjectView`): more entries are cut, they never fail the whole call. */
const MAX_PER_PROJECT = 200;
const validProject = (name: string): boolean =>
	ComposeProjectName.safeParse(name).success;
const validService = (name: string | null): name is string =>
	name !== null && ServiceName.safeParse(name).success;
const validVolume = (name: string): boolean =>
	RemoteVolumeName.safeParse(name).success;

/** An image reference as Docker writes it; anything else (control or bidi characters, spaces, too long) is no image. */
const imageOf = (value: unknown): string | null => {
	const image = RemoteImage.safeParse(value);
	return image.success ? image.data : null;
};

/** `docker inspect` prints a name with a leading slash. Anything Docker would not take as a name is no name. */
const containerName = (value: unknown): string | null => {
	if (typeof value !== "string") return null;
	const name = value.startsWith("/") ? value.slice(1) : value;
	return RemoteContainerName.safeParse(name).success ? name : null;
};

/**
 * What Coolify says about a container it deployed: its labels, all three valid (see `RemoteLabel`) and `coolify.managed` true.
 * A label that is not valid makes the whole set unusable: the container is then shown by its compose project, as any other.
 */
const coolifyOf = (raw: InspectLine): CoolifyInfo | null => {
	if (raw.coolifyManaged !== "true") return null;
	const parsed = CoolifyInfo.safeParse({
		resource: raw.coolifyResource,
		project: raw.coolifyProject,
		environment: raw.coolifyEnvironment,
	});
	return parsed.success ? parsed.data : null;
};

/**
 * The first line of `PROJECTS_SCRIPT` is `docker compose ls` as JSON, then one JSON line per compose container. Projects come from
 * the containers' labels; `compose ls` adds the ones whose containers are all gone (its config file gives the folder).
 */
export function parseProjects(stdout: string): RemoteProject[] {
	const projects = new Map<string, RemoteProject>();
	const ensure = (name: string): RemoteProject => {
		let p = projects.get(name);
		if (!p) {
			p = {
				project: name,
				workingDir: null,
				containers: [],
				volumes: [],
				bindMounts: [],
				coolify: null,
			};
			projects.set(name, p);
		}
		return p;
	};
	const withDir = (p: RemoteProject, dir: string | null) => {
		if (p.workingDir === null && dir && RemotePath.safeParse(dir).success)
			p.workingDir = dir;
	};
	for (const line of stdout.split("\n")) {
		const text = line.trim();
		if (text.startsWith("[")) {
			try {
				for (const entry of JSON.parse(text) as {
					Name?: unknown;
					ConfigFiles?: unknown;
				}[]) {
					const name = asString(entry.Name);
					if (!name || !validProject(name)) continue;
					const file = asString(entry.ConfigFiles)?.split(",")[0] ?? null;
					const dir = file?.includes("/")
						? file.slice(0, file.lastIndexOf("/")) || "/"
						: null;
					withDir(ensure(name), dir);
				}
			} catch {}
			continue;
		}
		if (!text.startsWith("{")) continue;
		let raw: InspectLine;
		try {
			raw = JSON.parse(text) as InspectLine;
		} catch {
			continue;
		}
		const name = asString(raw.project);
		const id = asString(raw.id);
		if (!name || !id || !validProject(name)) continue;
		const project = ensure(name);
		withDir(project, asString(raw.workdir));
		const labelled = asString(raw.service);
		// a service name the panel would refuse is left out of the entry (the container is still listed)
		const service = validService(labelled) ? labelled : null;
		project.coolify ??= coolifyOf(raw);
		const container: RemoteContainer = {
			id: id.slice(0, 64),
			name: containerName(raw.name),
			service,
			image: imageOf(raw.image),
			running: raw.running === true,
			ports:
				raw.ports && typeof raw.ports === "object"
					? Object.keys(raw.ports).slice(0, 50)
					: [],
			envKeys: Array.isArray(raw.envKeys)
				? raw.envKeys
						.filter((k): k is string => typeof k === "string")
						.slice(0, 500)
				: [],
			...(raw.partial === true ? { partial: true as const } : {}),
		};
		if (project.containers.length < MAX_PER_PROJECT)
			project.containers.push(container);
		for (const m of mountsOf(raw.mounts)) {
			if (m.kind === "volume") addVolume(project.volumes, m, service);
			else if (
				project.bindMounts.length < MAX_PER_PROJECT &&
				!project.bindMounts.some((b) => b.source === m.source)
			)
				project.bindMounts.push({ source: m.source, service });
		}
	}
	return [...projects.values()].sort((a, b) =>
		a.project.localeCompare(b.project),
	);
}

/** A volume mounted at most this often is told apart by no more places. */
const MAX_MOUNTS = 20;

/** Adds a mount to the volume of the list with that name, which is made when it is new (the list is cut at MAX_PER_PROJECT). */
function addVolume(
	volumes: RemoteVolume[],
	m: { name: string; mountpoint: string | null; path: string | null },
	service: string | null,
): void {
	let volume = volumes.find((v) => v.name === m.name);
	if (!volume) {
		if (volumes.length >= MAX_PER_PROJECT) return;
		volume = { name: m.name, mountpoint: m.mountpoint };
		volumes.push(volume);
	}
	if (m.path === null) return;
	const mount: RemoteVolumeMount = { service, path: m.path };
	const mounts = volume.mounts ?? [];
	if (
		mounts.length < MAX_MOUNTS &&
		!mounts.some((x) => x.service === service && x.path === mount.path)
	)
		volume.mounts = [...mounts, mount];
}

/** The named volumes and bind mounts among a container's mounts, each checked (a name or path the panel would refuse is left out). */
function mountsOf(mounts: unknown): (
	| {
			kind: "volume";
			name: string;
			mountpoint: string | null;
			/** The path inside the container. */
			path: string | null;
	  }
	| { kind: "bind"; source: string }
)[] {
	if (!Array.isArray(mounts)) return [];
	const out: ReturnType<typeof mountsOf> = [];
	for (const m of mounts as {
		Type?: unknown;
		Name?: unknown;
		Source?: unknown;
		Destination?: unknown;
	}[]) {
		if (m === null || typeof m !== "object") continue;
		const source = asString(m.Source);
		const valid = source && RemotePath.safeParse(source).success;
		if (m.Type === "volume") {
			const volume = asString(m.Name);
			if (volume && validVolume(volume))
				out.push({
					kind: "volume",
					name: volume,
					mountpoint: valid ? source : null,
					path: RemotePath.safeParse(m.Destination).data ?? null,
				});
		} else if (m.Type === "bind" && valid) out.push({ kind: "bind", source });
	}
	return out;
}

/**
 * What `STANDALONE_SCRIPT` prints: one JSON line per container Compose did not start. A line that names a compose project (the
 * script leaves those out; this checks it again), has no id or has a name Docker would not take is dropped: a container is reached
 * by its name, so one without a usable name is not offered.
 */
export function parseStandalone(stdout: string): RemoteStandalone[] {
	const out = new Map<string, RemoteStandalone>();
	for (const line of stdout.split("\n")) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		let raw: InspectLine;
		try {
			raw = JSON.parse(text) as InspectLine;
		} catch {
			continue;
		}
		const name = containerName(raw.name);
		const id = asString(raw.id);
		if (!name || !id || asString(raw.project) !== null || out.has(name))
			continue;
		const volumes: RemoteStandalone["volumes"] = [];
		const bindMounts: RemoteStandalone["bindMounts"] = [];
		for (const m of mountsOf(raw.mounts)) {
			if (m.kind === "volume") addVolume(volumes, m, null);
			else if (
				bindMounts.length < MAX_PER_PROJECT &&
				!bindMounts.some((b) => b.source === m.source)
			)
				bindMounts.push({ source: m.source });
		}
		out.set(name, {
			id: id.slice(0, 64),
			name,
			image: imageOf(raw.image),
			running: raw.running === true,
			ports:
				raw.ports && typeof raw.ports === "object"
					? Object.keys(raw.ports).slice(0, 50)
					: [],
			envKeys: Array.isArray(raw.envKeys)
				? raw.envKeys
						.filter((k): k is string => typeof k === "string")
						.slice(0, 500)
				: [],
			volumes,
			bindMounts,
			coolify: coolifyOf(raw),
			...(raw.partial === true ? { partial: true as const } : {}),
		});
	}
	return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `df -Pk` without its header: file system, 1K blocks, used, available, capacity, mount point (which may hold spaces). */
const DF_LINE = /^\S.*?\s+(\d+)\s+(\d+)\s+(\d+)\s+(?:\d+%|-)\s+(\/.*)$/;
const MAX_DF_LINE = 2000;

/**
 * The lines of `DF_SCRIPT`, read back: numbers (in bytes) and the mount point, nothing else (the file system's name is not kept).
 * A line that does not read, a number that is not a safe integer or a mount point that is not a plain path is dropped; each mount
 * point is listed once and at most `MAX_SERVER_DISKS` are kept.
 */
export function parseDisks(stdout: string): RemoteDisk[] {
	const out: RemoteDisk[] = [];
	const seen = new Set<string>();
	for (const line of stdout.split("\n")) {
		if (line.length > MAX_DF_LINE) continue;
		const m = DF_LINE.exec(line);
		if (!m) continue;
		const disk = ServerDisk.safeParse({
			mount: m[4],
			totalBytes: Number(m[1]) * 1024,
			usedBytes: Number(m[2]) * 1024,
			freeBytes: Number(m[3]) * 1024,
		});
		if (!disk.success || seen.has(disk.data.mount)) continue;
		seen.add(disk.data.mount);
		out.push(disk.data);
		if (out.length >= MAX_SERVER_DISKS) break;
	}
	return out;
}
