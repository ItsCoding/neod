import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
} from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import type { ComposeModel, NetworkRecord, VolumeRecord } from "@neo/host";
import {
	type ComposeIssue,
	hideAddress,
	hideRiskValue,
	hideUserinfo,
	isNeoWorkerImageRef,
	isRiskMarker,
	NeoError,
	RISK_MORE,
	type RiskCode,
	type RiskLevel,
	type RiskMore,
	riskCovers,
	riskDetail,
	splitRiskKey,
} from "@neo/shared";
import { parse as parseYaml } from "yaml";
import { SECCOMP_FILE } from "./box-rules.js";
import { writeFileAtomic } from "./compose-file.js";
import { homeClass, plainPath } from "./home-path.js";
import { cidrOverlaps } from "./ipam.js";
import { isInside } from "./layout.js";
import { type Seal, unkeptSeal } from "./seal.js";
import {
	type StackDirs,
	StackFileRefused,
	stackFileProblem,
} from "./stack-file.js";

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown): string[] =>
	list(value).filter((v): v is string => typeof v === "string");

/**
 * D7: host paths no stack may reach, deployable never (not even acknowledged). A path is refused when it is one of
 * these or below one (`/etc/shadow` and `/etc/sudoers` also match their siblings such as `shadow-` and `sudoers.d`).
 * `/run` and `/var/run` are not listed: the Docker socket lives there and a mount of it is the acknowledgeable
 * `docker_socket` flag (D8), as is every other folder that holds it.
 */
export const REFUSED_HOST_PATHS: readonly string[] = [
	"/var/lib/neo",
	"/var/lib/neo-gateway",
	"/var/lib/neo-caddy",
	"/etc/neo",
	"/opt/neo",
	// the encrypted state volume (STATE_MOUNT_POINT): once the state lock is on, neo.db, secret.key, Docker's data and root's home
	// live below it
	"/srv/neo-state",
	"/run/neo",
	"/var/run/neo",
	"/var/lib/docker",
	"/var/lib/containerd",
	"/var/lib/libvirt",
	"/etc/shadow",
	"/etc/gshadow",
	"/etc/sudoers",
	"/etc/ssh",
	"/etc/wireguard",
	"/etc/NetworkManager/system-connections",
	"/etc/libvirt",
	"/etc/docker",
	"/etc/ssl/private",
	"/etc/wpa_supplicant",
	"/etc/netplan",
	"/etc/krb5.keytab",
	"/etc/ipsec.secrets",
	"/etc/security/opasswd",
	"/etc/cloudflared",
	"/etc",
	"/usr",
	"/lib",
	"/lib64",
	"/bin",
	"/sbin",
	"/dev",
	"/root",
	"/boot",
	"/proc",
	"/sys",
];

/**
 * Refused as exactly this path only, not its children: the folders that hold other stacks' folders and shares. `/` is
 * the one other D7 entry and is handled in `matchRefused` (it is refused as `/` itself, everything is below it).
 */
export const REFUSED_EXACT_PATHS: readonly string[] = [
	"/srv",
	"/srv/stacks",
	"/srv/neo-block",
	"/mnt",
	"/mnt/neo",
];

/** The one matcher over both lists (and `/`). Exported with the lists as parameters for the tests. */
export function matchRefused(
	path: string,
	lists: { prefix: readonly string[]; exact: readonly string[] } = {
		prefix: REFUSED_HOST_PATHS,
		exact: REFUSED_EXACT_PATHS,
	},
): boolean {
	const p = resolve("/", path);
	if (p === "/" || lists.exact.includes(p)) return true;
	return lists.prefix.some((entry) =>
		entry === "/etc/shadow" ||
		entry === "/etc/gshadow" ||
		entry === "/etc/sudoers"
			? p.startsWith(entry)
			: p === entry || p.startsWith(`${entry}/`),
	);
}

/**
 * G1-7 m-27: neo's own folders wherever neo.env puts them (the defaults are below `/var/lib/neo`, which D7 lists). A
 * writable bind of the stacks state folder hands out the frozen models and the checkouts' git folders, the others
 * neo's database, key, jobs and files.
 */
const NEO_FOLDER_KEYS = [
	"NEO_STACKS_STATE",
	"NEO_JOBS_DIR",
	"NEO_UPLOADS_DIR",
	"NEO_STAGING_DIR",
	"NEO_EXPORTS_DIR",
	"NEO_RESTIC_CACHE",
	"NEO_DNS_DIR",
	"NEO_DROP_DIR",
	"NEO_NOTES_DIR",
	"NEO_ASSISTANT_DIR",
	"NEO_WALLPAPER_DIR",
	"NEO_ICONS_DIR",
	// the restore area (copies and what an in-place restore replaced) and the mirrors of server backups
	"NEO_RESTORED_DIR",
	"NEO_MIRROR_DIR",
] as const;
/** The neo.env settings that name one file of neo's: its folder is neo's too. */
const NEO_FILE_KEYS = [
	"NEO_DB",
	"NEO_SECRET_KEY",
	"NEO_GATEWAY_TOKEN_FILE",
	"NEO_CLOUDFLARED_TOKEN_FILE",
] as const;
export function neoFolders(
	env: Record<string, string | undefined> = process.env,
): string[] {
	const out: string[] = [];
	for (const key of NEO_FOLDER_KEYS) {
		const v = env[key];
		if (v && isAbsolute(v)) out.push(resolve(v));
	}
	for (const key of NEO_FILE_KEYS) {
		const v = env[key];
		if (v && isAbsolute(v)) out.push(dirname(resolve(v)));
	}
	return out.filter((p) => p !== "/");
}

export const isRefusedPath = (path: string): boolean =>
	matchRefused(path) ||
	neoFolders().some((folder) => isInside(folder, resolve("/", path)));

/**
 * G1-2 I-7: a parent of a refused path hands out the refused path under it (`/var`, `/var/lib`, `/opt`, `/etc`). Only
 * the compose analysis refuses these: the folder pickers and the panel's mounts stay as they were. `/run` and
 * `/var/run` are the one exception, the Docker socket lives there and a mount of it is the `docker_socket` flag.
 */
const SOCKET_PARENTS = ["/run", "/var/run"];
const isAncestorOfRefused = (path: string): boolean => {
	const p = resolve("/", path);
	return (
		!SOCKET_PARENTS.includes(p) &&
		[...REFUSED_HOST_PATHS, ...neoFolders()].some(
			(entry) => entry !== p && isInside(p, entry),
		)
	);
};

/** The secret and system parts of `/etc`: refused even read-only. */
const ETC_SECRET = {
	prefix: REFUSED_HOST_PATHS.filter((entry) => entry.startsWith("/etc/")),
	exact: [] as string[],
};
/** A read-only mount of a part of `/etc` that holds no secret of the host (`/etc/letsencrypt`): flagged, not refused. */
const readableEtc = (p: string): boolean =>
	p !== "/etc" && isInside("/etc", p) && !matchRefused(p, ETC_SECRET);

/**
 * Read-only mounts of these (and what is below them) are common and harmless: the D7 list lets them through and they are
 * not flagged. Only for a mount that is `read_only`, judged as written.
 */
const READ_ONLY_OK: readonly string[] = [
	"/etc/hosts",
	"/etc/hostname",
	"/etc/machine-id",
	"/etc/resolv.conf",
	"/etc/localtime",
	"/etc/timezone",
	"/etc/os-release",
	"/etc/ssl/certs",
	"/etc/ca-certificates",
	"/usr/share/zoneinfo",
];

/** The address plan the compose policy judges `networks:` by, and where the stack folders live (the installer's D6 values). */
export interface Policy {
	projectsRoot: string;
	pools: { default: string; proxy: string; lan: string };
	/** The login user's home folder, when it is known: a bind below it is a finding that says "your home folder". */
	home?: string | undefined;
}
export const DEFAULT_POLICY: Policy = {
	projectsRoot: "/srv/stacks",
	pools: {
		default: "172.20.0.0/14",
		proxy: "172.30.0.0/16",
		lan: "172.29.0.0/16",
	},
};

/** The policy of a host: its stack folders and the address plan of the installer (neo.env), D6 defaults for what is missing. */
export const policyFrom = (o: {
	projects: string;
	proxySubnet?: string | undefined;
	lanSubnet?: string | undefined;
	dockerPool?: string | undefined;
}): Policy => ({
	projectsRoot: o.projects,
	pools: {
		default: o.dockerPool || DEFAULT_POLICY.pools.default,
		proxy: o.proxySubnet || DEFAULT_POLICY.pools.proxy,
		lan: o.lanSubnet || DEFAULT_POLICY.pools.lan,
	},
});

/** The name no user stack may use or join: neo's own network, only the override attaches services to it. */
export const PROXY_NETWORK = "neo-proxy";

/** The networks and volumes that exist on the host: an `external` one is judged by what it really is (G1-2 I-5). */
export interface ExternalInventory {
	networks: NetworkRecord[];
	volumes: VolumeRecord[];
}

const COMPOSE_PROJECT = "com.docker.compose.project";

const externalName = (key: string, def: Obj): string | null =>
	def.external === true || isObj(def.external)
		? typeof def.name === "string" && def.name !== ""
			? def.name
			: key
		: null;

/**
 * The model with every `external` network and volume that exists replaced by its real definition (driver, options,
 * subnets), so the checks of a local definition judge it too. One that does not exist stays as it is (Compose fails).
 */
function withExternal(
	model: ComposeModel,
	inventory: ExternalInventory | undefined,
): ComposeModel {
	if (!inventory) return model;
	const networks = isObj(model.networks)
		? Object.fromEntries(
				Object.entries(model.networks).map(([key, value]) => {
					const def = isObj(value) ? value : {};
					const name = externalName(key, def);
					const rec = name && inventory.networks.find((n) => n.name === name);
					return [
						key,
						rec
							? {
									...def,
									external: false,
									driver: rec.driver,
									internal: rec.internal,
									ipam: {
										config: rec.subnets.map((s) => ({ subnet: s.subnet })),
									},
									driver_opts: undefined,
								}
							: value,
					];
				}),
			)
		: model.networks;
	const volumes = isObj(model.volumes)
		? Object.fromEntries(
				Object.entries(model.volumes).map(([key, value]) => {
					const def = isObj(value) ? value : {};
					const name = externalName(key, def);
					const rec = name && inventory.volumes.find((v) => v.name === name);
					return [
						key,
						rec
							? {
									...def,
									external: false,
									driver: rec.driver,
									driver_opts: rec.options,
								}
							: value,
					];
				}),
			)
		: model.volumes;
	return { ...model, networks, volumes } as ComposeModel;
}

/**
 * G1-3 M-4: an `external` network or volume that is not on the host (Compose would fail at `up`, but it could be created
 * inside the window between the check and the start, and nothing about it was judged) or that has several (Docker
 * allows two networks of one name).
 */
export function unresolvedExternal(
	model: ComposeModel,
	inventory: ExternalInventory | undefined,
): string[] {
	if (!inventory) return [];
	const out: string[] = [];
	for (const section of ["networks", "volumes"] as const) {
		const defs = model[section];
		if (!isObj(defs)) continue;
		for (const [key, value] of Object.entries(defs)) {
			const name = externalName(key, isObj(value) ? value : {});
			if (!name) continue;
			const found = (inventory[section] as { name: string }[]).filter(
				(r) => r.name === name,
			).length;
			const kind = section === "networks" ? "network" : "volume";
			if (name === "host" || name === "none" || name === PROXY_NETWORK)
				continue;
			if (found === 0)
				out.push(`the external ${kind} ${name} does not exist on this host`);
			else if (found > 1)
				out.push(`there is more than one ${kind} named ${name} on this host`);
		}
	}
	return out;
}

/** The project label of the external network or volume `key` when it is another stack's, else null. */
function foreignProject(
	model: ComposeModel,
	section: "networks" | "volumes",
	inventory: ExternalInventory | undefined,
): { key: string; name: string; project: string }[] {
	const defs = model[section];
	if (!inventory || !isObj(defs)) return [];
	const out: { key: string; name: string; project: string }[] = [];
	for (const [key, value] of Object.entries(defs)) {
		const name = externalName(key, isObj(value) ? value : {});
		if (!name) continue;
		const rec = (
			inventory[section] as { name: string; labels: Record<string, string> }[]
		).find((r) => r.name === name);
		const project = rec?.labels[COMPOSE_PROJECT];
		if (project && project !== model.name) out.push({ key, name, project });
	}
	return out;
}

/**
 * The real path of `path`: symlinks resolved as far as the path exists, the rest appended as text. A bind source that
 * does not exist yet is judged under the real name of its folder.
 */
export function realPath(path: string, base = "/", depth = 0): string {
	const start = isAbsolute(path) ? resolve(path) : resolve(base, path);
	let current = start;
	const rest: string[] = [];
	for (;;) {
		try {
			return join(realpathSync(current), ...rest.reverse());
		} catch {
			// A dangling symlink is followed by hand: its target may be created later (or exist only on the real host).
			try {
				if (depth < 40 && lstatSync(current).isSymbolicLink())
					return realPath(
						join(
							resolve(dirname(current), readlinkSync(current)),
							...[...rest].reverse(),
						),
						"/",
						depth + 1,
					);
			} catch {
				// not a link either
			}
			const parent = dirname(current);
			if (parent === current) return start;
			rest.push(basename(current));
			current = parent;
		}
	}
}

/** What D7 judges: the path as written (resolved) and its real path. Either one matching refuses. */
const refusedEither = (
	path: string,
	base: string,
	readOnly = false,
): string | null => {
	const written = isAbsolute(path) ? resolve(path) : resolve(base, path);
	if (readOnly && READ_ONLY_OK.some((ok) => isInside(ok, written))) return null;
	// Read-only, a part of /etc without secrets is the owner's to acknowledge (bind_outside_roots); writable it never is.
	const refusedHere = (p: string) =>
		(isRefusedPath(p) && !(readOnly && readableEtc(p))) ||
		isAncestorOfRefused(p);
	if (refusedHere(written)) return written;
	const real = realPath(path, base);
	return refusedHere(real) ? real : null;
};

/** `written` with the project folder under its real name, so only links inside the path count as links. */
const lexical = (
	written: string,
	projectDir: string,
	project: string,
): string =>
	isInside(projectDir, written)
		? join(project, relative(resolve(projectDir), written))
		: written;

/** Sockets of root daemons: a mount of one (or of a folder that holds one) is root on the host (`/var/run` is `/run`). */
const SOCKETS = [
	"/run/docker.sock",
	"/run/containerd/containerd.sock",
	"/run/podman/podman.sock",
	"/run/crio/crio.sock",
	"/run/dbus/system_bus_socket",
	"/run/systemd/private",
	"/run/libvirt/libvirt-sock",
	"/run/tailscale/tailscaled.sock",
	"/run/snapd.socket",
	"/run/lxd/unix.socket",
].flatMap((sock) => [sock, sock.replace("/run/", "/var/run/")]);
const holdsSocket = (folder: string): boolean =>
	SOCKETS.some((sock) => sock === folder || sock.startsWith(`${folder}/`)) ||
	/(docker|containerd|podman|crio)[\w.-]*\.sock/i.test(folder);

/** `env_file` as the model carries it: a string, a list of strings, or a list of `{ path, required }`. */
export function envFilesOf(service: Obj, key = "env_file"): string[] {
	const raw = service[key];
	const entries = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
	const out: string[] = [];
	for (const entry of entries) {
		if (typeof entry === "string") out.push(entry);
		else if (isObj(entry) && typeof entry.path === "string")
			out.push(entry.path);
	}
	return out;
}

const issue = (
	code: ComposeIssue["code"],
	service: string | null,
	message: string,
): ComposeIssue => ({ severity: "error", code, service, message, line: null });

// ---- every reference to a host path in the model ----

/** One place where the compose file makes Docker (or the build) touch a host path. */
interface HostRef {
	service: string | null;
	/** The words D7 uses: "the mount of /x is not allowed". */
	what: string;
	/** And D8: "<service> mounts /x from outside ...". */
	verb: string;
	raw: string;
	base: string;
	readOnly: boolean;
	/** A `type: bind` mount of a service (it can write to its source unless `readOnly`), not a build input or a file. */
	mount: boolean;
	/** The top-level entry the path comes from: who gets it is whoever uses that entry. */
	of?: { section: "volumes" | "configs" | "secrets"; name: string };
	/** A build output (`cache_to`): the build writes there. */
	writes?: boolean;
	/** Mount options that change what the mount may do (`propagation`, `recursive`). */
	options?: string;
}

const LOCAL_CONTEXT_REMOTE = /^([a-z][a-z0-9+.-]*:|[\w.-]+@[\w.-]+:)/i;
/** A build context, `additional_contexts` value or Dockerfile that names a path on this host. */
const isLocalContext = (value: string): boolean =>
	!LOCAL_CONTEXT_REMOTE.test(value);

/** Propagation modes that hand mounts made inside on to the host, or take the host's in. */
const PASSING = new Set(["shared", "rshared", "slave", "rslave"]);

/** `type: bind` entries of `volumes:`, and the short `src:dst[:mode]` strings (a path-like source is a bind). */
function serviceMounts(service: Obj): {
	type: string;
	source: string | undefined;
	readOnly: boolean;
	subpath: string | undefined;
	options: string;
}[] {
	const out: {
		type: string;
		source: string | undefined;
		readOnly: boolean;
		subpath: string | undefined;
		options: string;
	}[] = [];
	for (const entry of list(service.volumes)) {
		if (typeof entry === "string") {
			const parts = entry.split(":");
			const source = parts.length > 1 ? parts[0] : undefined;
			const pathLike =
				source !== undefined &&
				(source.startsWith("/") ||
					source.startsWith(".") ||
					source.startsWith("~") ||
					source.includes("/"));
			out.push({
				type: pathLike ? "bind" : "volume",
				source,
				readOnly: parts.slice(2).join(",").split(",").includes("ro"),
				subpath: undefined,
				options: parts
					.slice(2)
					.join(",")
					.split(",")
					.filter((o) => PASSING.has(o))
					.join(","),
			});
		} else if (isObj(entry)) {
			const how = isObj(entry.bind) ? entry.bind : {};
			const propagation = String(how.propagation ?? "");
			const recursive = String(how.recursive ?? "");
			out.push({
				type: typeof entry.type === "string" ? entry.type : "",
				source: typeof entry.source === "string" ? entry.source : undefined,
				// a read-only mount whose submounts stay writable is not read-only
				readOnly: entry.read_only === true && recursive !== "writable",
				subpath:
					isObj(entry.volume) && typeof entry.volume.subpath === "string"
						? entry.volume.subpath
						: undefined,
				options: [
					PASSING.has(propagation) ? propagation : "",
					recursive === "writable" ? recursive : "",
				]
					.filter(Boolean)
					.join(","),
			});
		}
	}
	return out;
}

const NETWORK_FILESYSTEMS =
	/^(nfs|nfs4|cifs|smb3?|9p|glusterfs|ceph|fuse\.[\w.-]+)$/i;

/** What a local volume's `driver_opts` make the daemon mount, as root: a bind of a host folder, or something else. */
function volumeMount(value: unknown): {
	kind: "none" | "bind" | "tmpfs" | "network" | "other";
	device: string;
} {
	const opts =
		isObj(value) && isObj(value.driver_opts) ? value.driver_opts : {};
	const text = (key: string) =>
		typeof opts[key] === "string" ? (opts[key] as string) : "";
	if (Object.keys(opts).length === 0) return { kind: "none", device: "" };
	const type = text("type");
	const tokens = text("o")
		.split(",")
		.map((t) => t.trim().toLowerCase());
	const device = text("device");
	if (
		type === "none" ||
		type === "bind" ||
		tokens.includes("bind") ||
		tokens.includes("rbind")
	)
		return { kind: "bind", device };
	if (type === "tmpfs" && (device === "" || device === "tmpfs"))
		return { kind: "tmpfs", device };
	if (NETWORK_FILESYSTEMS.test(type)) return { kind: "network", device };
	return { kind: "other", device };
}

const PASSWORD_OPTION = /^(password2?|passwd|pass)$/i;
const PASSWORD_PIECE = /(?<=^|,)\s*(password2?|passwd|pass)=[^,]*/gi;
/** An address with a host of its own, where a value starts: what a plugin connects to. */
const PLUGIN_URL =
	/(?<=^|[=,\s])(?:https?|wss?|tcp|udp):\/\/[^/,\s]+(?:\/[^,\s]*)?/gi;

/** Absolute paths inside the option values of a volume (overlay `lowerdir=`, a plugin's `mountpoint`, ...). */
function pathsInOptions(value: unknown, skip: string[]): string[] {
	const opts =
		isObj(value) && isObj(value.driver_opts) ? value.driver_opts : {};
	const driver =
		isObj(value) && typeof value.driver === "string" ? value.driver : "";
	// the local driver mounts what its options say: nothing in them is set aside as an address
	const plugin = driver !== "" && driver !== "local";
	const out: string[] = [];
	for (const [key, v] of Object.entries(opts)) {
		if (skip.includes(key) || PASSWORD_OPTION.test(key)) continue;
		if (typeof v !== "string") continue;
		// a password is not a folder to mount, and neither is the path of a plugin's address (a key would spell out either)
		const bare = v.replace(PASSWORD_PIECE, "");
		const paths = plugin ? bare.replace(PLUGIN_URL, "") : bare;
		for (const m of paths.matchAll(/(?:^|[=,:\s])(\/[^,\s:]*)/g))
			if (m[1]) out.push(m[1]);
	}
	return out;
}

/**
 * The two folders a stack's paths are judged by: `root`, the project folder (what the stack's own files must stay
 * inside, and the one whose real name the symlink check uses; the checkout of a git stack), and `base`, where relative
 * paths start (Compose's project directory: the compose file's folder of a git stack). A plain string is both.
 */
export interface ProjectDirs {
	/** The owner's home folder, where a link of the stack's folder may lead too; absent for a git stack. */
	linkHome?: string | null;
	/** The seccomp profiles as they were read, by path: what is judged and what Compose gets are then the same bytes. */
	profiles?: Map<string, Buffer | null>;
	root: string;
	base: string;
}
const dirsOf = (dirs: string | ProjectDirs): ProjectDirs =>
	typeof dirs === "string" ? { root: dirs, base: dirs } : dirs;

/** Every host path the model reaches: service mounts, build inputs, `file:` sources, local-volume devices. */
function hostRefs(model: ComposeModel, dirs: string | ProjectDirs): HostRef[] {
	const projectDir = dirsOf(dirs).base;
	const refs: HostRef[] = [];
	const push = (
		service: string | null,
		what: string,
		verb: string,
		raw: string,
		base: string,
		readOnly = false,
		mount = false,
		more: Pick<HostRef, "of" | "writes" | "options"> = {},
	) => refs.push({ service, what, verb, raw, base, readOnly, mount, ...more });
	for (const [name, value] of Object.entries(model.services)) {
		const service = isObj(value) ? value : {};
		for (const m of serviceMounts(service))
			if (m.type === "bind" && m.source !== undefined)
				push(
					name,
					"the mount of",
					"mounts",
					m.source,
					projectDir,
					m.readOnly,
					true,
					{ options: m.options },
				);
		const build = service.build;
		const spec: Obj = isObj(build)
			? build
			: typeof build === "string"
				? { context: build }
				: {};
		const context = typeof spec.context === "string" ? spec.context : ".";
		if (build !== undefined && build !== null && isLocalContext(context)) {
			push(name, "the build context", "builds from", context, projectDir);
			const dockerfile = spec.dockerfile;
			if (typeof dockerfile === "string")
				push(
					name,
					"the Dockerfile",
					"reads the Dockerfile",
					isAbsolute(dockerfile)
						? dockerfile
						: resolve(projectDir, context, dockerfile),
					projectDir,
				);
		}
		const extra = spec.additional_contexts;
		const extras: [string, unknown][] = isObj(extra)
			? Object.entries(extra)
			: strings(extra).map((e) => [
					e.split("=")[0] ?? e,
					e.split("=").slice(1).join("="),
				]);
		for (const [key, path] of extras) {
			if (typeof path !== "string") continue;
			// `oci-layout://<path>` looks like a URL and is a folder on this host
			const layout = /^oci-layout:(?:\/\/)?(.+)$/i.exec(path)?.[1];
			if (layout)
				push(
					name,
					`the build context ${key}`,
					"builds with",
					layout,
					projectDir,
				);
			else if (isLocalContext(path))
				push(name, `the build context ${key}`, "builds with", path, projectDir);
		}
		const ssh = spec.ssh;
		const sshPaths = isObj(ssh)
			? Object.values(ssh)
			: strings(ssh).map((s) => s.split("=").slice(1).join("="));
		for (const path of sshPaths)
			if (typeof path === "string" && path !== "")
				push(name, "the build ssh key", "uses the ssh key", path, projectDir);
		for (const [entries, writes] of [
			[strings(spec.cache_from), false],
			[strings(spec.cache_to), true],
		] as const)
			for (const cache of entries)
				for (const m of cache.matchAll(/(?:src|dest)=([^,]+)/g))
					if (m[1]?.startsWith("/") || m[1]?.startsWith("."))
						push(
							name,
							"the build cache",
							"uses the build cache",
							m[1],
							projectDir,
							false,
							false,
							{ writes },
						);
	}
	for (const section of ["configs", "secrets"] as const) {
		const top = (model as unknown as Obj)[section];
		if (!isObj(top)) continue;
		for (const [name, value] of Object.entries(top)) {
			const file = isObj(value) ? value.file : undefined;
			if (typeof file === "string")
				push(
					null,
					`the file of ${section} ${name}`,
					`reads the ${section} file`,
					file,
					projectDir,
					false,
					false,
					{ of: { section, name } },
				);
		}
	}
	const volumes = model.volumes;
	if (isObj(volumes))
		for (const [name, value] of Object.entries(volumes)) {
			const mount = volumeMount(value);
			const what = `the device of volume ${name}`;
			const of = { of: { section: "volumes", name } } as const;
			const device = () =>
				push(
					null,
					what,
					"mounts the device",
					mount.device,
					"/",
					false,
					false,
					of,
				);
			if (mount.kind !== "network" && mount.device.startsWith("/")) device();
			else if (mount.kind === "bind" && mount.device !== "") device();
			if (mount.kind !== "network")
				for (const path of pathsInOptions(value, ["device"]))
					push(
						null,
						`an option of volume ${name}`,
						"mounts",
						path,
						"/",
						false,
						false,
						of,
					);
		}
	return refs;
}

/** The pools that are not a user stack's to define, as errors; `name` and `external` of a network, service network entries. */
function networkErrors(model: ComposeModel, policy: Policy): ComposeIssue[] {
	const out: ComposeIssue[] = [];
	const networks = isObj(model.networks) ? model.networks : {};
	for (const [key, value] of Object.entries(networks)) {
		const net = isObj(value) ? value : {};
		if (key === PROXY_NETWORK || net.name === PROXY_NETWORK)
			out.push(
				issue(
					"network-policy",
					null,
					`the network ${PROXY_NETWORK} belongs to neod: a stack cannot declare or join it (publish a service through the stack's settings instead)`,
				),
			);
		const ipam = isObj(net.ipam) ? net.ipam : {};
		for (const cfg of list(ipam.config)) {
			const subnet =
				isObj(cfg) && typeof cfg.subnet === "string" ? cfg.subnet : "";
			if (
				subnet !== "" &&
				!subnet.includes(":") &&
				(cidrOverlaps(subnet, policy.pools.proxy) ||
					cidrOverlaps(subnet, policy.pools.lan))
			)
				out.push(
					issue(
						"network-policy",
						null,
						`the subnet ${subnet} of network ${key} lies in a range neod hands out itself (${policy.pools.proxy}, ${policy.pools.lan})`,
					),
				);
		}
	}
	for (const [name, value] of Object.entries(model.services)) {
		const service = isObj(value) ? value : {};
		const joined = Array.isArray(service.networks)
			? strings(service.networks).map((n) => [n, null] as [string, unknown])
			: isObj(service.networks)
				? Object.entries(service.networks)
				: [];
		for (const [net, cfg] of joined) {
			if (net === PROXY_NETWORK)
				out.push(
					issue(
						"network-policy",
						name,
						`the service joins ${PROXY_NETWORK}, which belongs to neod`,
					),
				);
			const address =
				isObj(cfg) && typeof cfg.ipv4_address === "string"
					? cfg.ipv4_address
					: "";
			if (
				address !== "" &&
				(cidrOverlaps(`${address}/30`, policy.pools.proxy) ||
					cidrOverlaps(`${address}/30`, policy.pools.lan))
			)
				out.push(
					issue(
						"network-policy",
						name,
						`the fixed address ${address} lies in a range neod hands out itself`,
					),
				);
		}
	}
	return out;
}

/**
 * D7 on the normalised model (Compose has resolved relative paths there): bind sources, `env_file`, `configs` and
 * `secrets` files, the `device` of a local volume, build inputs, and neo's own networks. A match is an error that
 * acknowledging does not lift. `env_file` and `label_file` must also stay inside the project folder.
 */
export function refusedPaths(
	model: ComposeModel,
	dirs: string | ProjectDirs,
	/** The model without interpolation: Compose drops an `env_file` it has read from the interpolated one. */
	rawModel?: ComposeModel,
	policy: Policy = DEFAULT_POLICY,
	existing?: ExternalInventory,
): ComposeIssue[] {
	const { root: projectDir, base } = dirsOf(dirs);
	const original = model;
	model = withExternal(model, existing);
	const out: ComposeIssue[] = [];
	// A stack whose relative paths do not start at its project folder (a git compose file in a subfolder) says where
	// they start: the path in the model is already resolved from there.
	const from = relative(resolve(projectDir), resolve(base));
	const startNote =
		from === "" ? "" : `; its relative paths start from ${from}`;
	const refuse = (
		service: string | null,
		what: string,
		raw: string,
		path: string,
	) =>
		out.push(
			issue(
				"refused-path",
				service,
				`${what} ${raw} is not allowed (${path} belongs to neod or to the host's system${startNote})`,
			),
		);
	for (const ref of hostRefs(model, { root: projectDir, base })) {
		const hit = refusedEither(ref.raw, ref.base, ref.readOnly);
		if (hit) refuse(ref.service, ref.what, ref.raw, hit);
	}
	const project = realPath(projectDir);
	for (const [name, value] of Object.entries(model.services)) {
		const service = isObj(value) ? value : {};
		const rawService = rawModel?.services[name];
		// The iCloud worker's image name is neo's: a service that builds or names it would be run with the Apple password.
		// (`image`, and the `tags` of a build: a build gives its image those names too)
		const images = [service, isObj(rawService) ? rawService : {}].flatMap(
			(s) => [
				s.image,
				...(isObj(s.build) && Array.isArray(s.build.tags) ? s.build.tags : []),
			],
		);
		const taken = images.find(
			(image) => typeof image === "string" && isNeoWorkerImageRef(image),
		);
		if (typeof taken === "string")
			out.push(
				issue(
					"refused-path",
					name,
					`the image ${taken.slice(0, 80)} is not allowed (neod uses that name for one of its workers)`,
				),
			);
		for (const [key, label, code] of [
			["env_file", "the env_file", "env-file"],
			["label_file", "the label_file", "env-file"],
		] as const) {
			const files = new Set([
				...envFilesOf(service, key),
				...envFilesOf(isObj(rawService) ? rawService : {}, key),
			]);
			for (const file of files) {
				const hit = refusedEither(file, base);
				if (hit) refuse(name, label, file, hit);
				else if (!isInside(project, realPath(file, base)))
					out.push(
						issue(
							code,
							name,
							`${label} ${file} must be inside the project folder`,
						),
					);
			}
		}
	}
	out.push(...networkErrors(model, policy));
	for (const net of foreignProject(original, "networks", existing))
		out.push(
			issue(
				"network-policy",
				null,
				`the network ${net.name} belongs to the stack ${net.project}: a stack cannot join another one's network`,
			),
		);
	return out;
}

/** The log drivers that write on the host and connect nowhere. */
const LOG_DRIVERS = new Set(["local", "json-file", "journald", "none"]);

/**
 * M-b: `include` (its `path`, `env_file` and `project_directory`) and `extends.file` are read by Compose as neo and are
 * merged away before the model reaches the checks above. Reads the compose file itself (and what it names inside the
 * project, a few levels deep) and refuses every such path that leaves the project folder. Every other file Compose or a
 * build reads from a path in the folder goes through `read` too (the env and label files, the `.env` beside an included
 * file, the Dockerfile): a `StackFileRefused` of it is an error of the file.
 */
export function outsideReferences(
	composeFile: string,
	base: string,
	projectDir: string,
	read: (path: string) => string | null,
	seen = new Set<string>(),
	depth = 0,
): ComposeIssue[] {
	const out: ComposeIssue[] = [];
	const project = realPath(projectDir);
	const judged = (path: string): string | null => {
		try {
			return read(path);
		} catch (error) {
			if (!(error instanceof StackFileRefused)) throw error;
			out.push(issue("env-file", null, error.message));
			return null;
		}
	};
	const text = judged(composeFile);
	if (text === null || depth > 5 || seen.has(composeFile)) return out;
	seen.add(composeFile);
	let doc: unknown;
	try {
		// no duplicate-key check: it is quadratic, and Compose refuses a duplicate itself
		doc = parseYaml(text, { uniqueKeys: false, prettyErrors: false });
	} catch {
		return out;
	}
	if (!isObj(doc)) return out;
	const check = (raw: unknown, from: string, what: string, follow: boolean) => {
		if (typeof raw !== "string") return;
		// A value Compose interpolates from the project's own `.env` (which a container can write) cannot be judged here.
		if (raw.includes("$")) {
			out.push(
				issue(
					"env-file",
					null,
					`${what} ${raw} holds a variable and cannot be checked: write the path`,
				),
			);
			return;
		}
		const resolved = isAbsolute(raw) ? resolve(raw) : resolve(from, raw);
		const hit = refusedEither(raw, from);
		if (hit)
			out.push(
				issue(
					"refused-path",
					null,
					`${what} ${raw} is not allowed (${hit} belongs to neod or to the host's system)`,
				),
			);
		else if (!isInside(project, realPath(resolved)))
			out.push(
				issue(
					"env-file",
					null,
					`${what} ${raw} must be inside the project folder`,
				),
			);
		else if (follow)
			out.push(
				...outsideReferences(
					resolved,
					dirname(resolved),
					projectDir,
					read,
					seen,
					depth + 1,
				),
			);
	};
	const each = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
	/** A file read as it is: one written outside the folder is judged with the model, one inside it may lead away. */
	const plain = (raw: unknown, from: string) => {
		if (typeof raw !== "string" || raw.includes("$")) return;
		const path = resolve(from, raw);
		if (isInside(resolve(projectDir), path)) judged(path);
	};
	for (const entry of list(doc.include)) {
		// Compose fills in an included file from the `.env` beside it (or beside its project directory)
		const first = isObj(entry) ? each(entry.path)[0] : entry;
		const own = isObj(entry) ? entry.project_directory : undefined;
		if (typeof first === "string" && !(isObj(entry) && entry.env_file))
			plain(
				".env",
				typeof own === "string"
					? resolve(base, own)
					: dirname(resolve(base, first)),
			);
		if (typeof entry === "string") check(entry, base, "the include", true);
		else if (isObj(entry)) {
			for (const p of each(entry.path)) check(p, base, "the include", true);
			for (const p of each(entry.env_file)) {
				check(p, base, "the include env_file", false);
				plain(p, base);
			}
			check(
				entry.project_directory,
				base,
				"the include project_directory",
				false,
			);
		}
	}
	if (isObj(doc.services))
		for (const svc of Object.values(doc.services)) {
			if (!isObj(svc)) continue;
			const ext = svc.extends;
			if (isObj(ext)) check(ext.file, base, "the extends file", true);
			for (const key of ["env_file", "label_file"])
				for (const file of envFilesOf(svc, key)) plain(file, base);
			const build =
				typeof svc.build === "string" ? { context: svc.build } : svc.build;
			if (!isObj(build)) continue;
			const context = typeof build.context === "string" ? build.context : ".";
			if (!isLocalContext(context)) continue;
			plain(context, base);
			if (build.dockerfile_inline === undefined)
				plain(
					typeof build.dockerfile === "string"
						? build.dockerfile
						: "Dockerfile",
					resolve(base, context),
				);
		}
	return out;
}

const SECURITY_UNCONFINED = /^(seccomp|apparmor|systempaths)[:=]unconfined$/i;

/** D8: a bind from the project folder, `/srv`, `/mnt` or `/media` is not a risk by itself. */
const BIND_ROOTS = ["/srv", "/mnt", "/media"];

/** Service keys whose meaning is known (handled below or harmless). Any other key is `unreviewed_option`. */
const SERVICE_KEYS = new Set(
	`annotations attach blkio_config build cap_add cap_drop cgroup cgroup_parent command configs container_name cpu_count
	cpu_percent cpu_period cpu_quota cpu_rt_period cpu_rt_runtime cpu_shares cpus cpuset credential_spec depends_on deploy
	develop device_cgroup_rules devices dns dns_opt dns_search domainname entrypoint env_file environment expose extends
	external_links extra_hosts gpus group_add healthcheck hostname image init ipc isolation label_file labels links logging
	mac_address mem_limit mem_reservation mem_swappiness memswap_limit network_mode networks oom_kill_disable oom_score_adj
	pid pids_limit platform ports post_start pre_stop privileged profiles pull_policy pull_refresh_after read_only restart
	runtime scale secrets security_opt shm_size stdin_open stop_grace_period stop_signal storage_opt sysctls tmpfs tty
	ulimits use_api_socket user userns_mode uts volumes volumes_from working_dir`.split(
		/\s+/,
	),
);
const TOP_KEYS = new Set([
	"name",
	"version",
	"services",
	"networks",
	"volumes",
	"secrets",
	"configs",
	"include",
]);
const BUILD_KEYS = new Set(
	`context dockerfile dockerfile_inline args ssh labels cache_from cache_to no_cache additional_contexts pull network
	target shm_size extra_hosts isolation privileged secrets tags ulimits platforms provenance sbom entitlements`.split(
		/\s+/,
	),
);

/** A host path of the model that lies in a home folder, as the check of the home reads it. */
export interface HomeRef {
	service: string | null;
	what: string;
	raw: string;
	/**
	 * The path the verdict is about: as Docker will read it (relative paths resolved, `..` gone) when that is in a home
	 * folder, otherwise the real path the written one leads to through a link (see `real`).
	 */
	path: string;
	/** Set when the written path is outside a home folder but a link on the way leads into one: the real path (= `path`). */
	real: string | null;
	/** A bind mount of a service (it may write), not a build input or a file. */
	mount: boolean;
}

/**
 * A real path under the name `/home` has for this process: where `/home` is itself a link (`/var/home`, a Mac's
 * `/System/Volumes/Data/home`), the real path of a link into it starts with the target, and is written `/home/…` again.
 */
function underHome(real: string): string {
	const home = realPath("/home");
	if (home === "/home") return real;
	if (real === home) return "/home";
	return real.startsWith(`${home}/`) ? `/home${real.slice(home.length)}` : real;
}

/**
 * Every host path of the model that is in a home folder (below `folder`, the folder itself, or another user's home): as
 * written, or, when the written path is elsewhere, as its real path (a link `/srv/x -> /home/user` is the home, not /srv).
 * The real path is read the way the panel mounts' is (`realPath`, which follows a link by hand even where this process
 * cannot see the target, as /home is shut out); a link that is in /home itself is for the file helper's verdict to find.
 */
export function homeRefsOf(
	model: ComposeModel,
	dirs: string | ProjectDirs,
	folder: string,
): HomeRef[] {
	const out: HomeRef[] = [];
	for (const ref of hostRefs(model, dirs)) {
		const path = plainPath(
			isAbsolute(ref.raw) ? ref.raw : resolve(ref.base, ref.raw),
		);
		const base = {
			service: ref.service,
			what: ref.what,
			raw: ref.raw,
			mount: ref.mount,
		};
		if (homeClass(folder, path) !== null) {
			out.push({ ...base, path, real: null });
			continue;
		}
		const real = underHome(plainPath(realPath(path)));
		if (real !== path && homeClass(folder, real) !== null)
			out.push({ ...base, path: real, real });
	}
	return out;
}

/** `service:x` of `network_mode`, `pid` or `ipc`: the service of the stack it shares that with. */
const sharedWith = (value: unknown): string | null =>
	typeof value === "string" && value.startsWith("service:")
		? value.slice(8)
		: null;

type Users = Map<string, RiskLevel>;
type Access = { user: string; level: RiskLevel };

/** What each service ends up mounting, the volumes it takes from another service of the stack included. */
function mountsByService(
	model: ComposeModel,
): Map<string, ReturnType<typeof serviceMounts>> {
	const of = (
		name: string,
		seen: Set<string>,
	): ReturnType<typeof serviceMounts> => {
		const value = model.services[name];
		if (!isObj(value) || seen.has(name)) return [];
		seen.add(name);
		const taken = strings(value.volumes_from).flatMap((ref) => {
			const [from = "", mode] = ref.split(":");
			const mounts = from === "container" ? [] : of(from, new Set(seen));
			return mode === "ro"
				? mounts.map((m) => ({ ...m, readOnly: true }))
				: mounts;
		});
		return [...serviceMounts(value), ...taken];
	};
	return new Map(
		Object.keys(model.services).map((name) => [name, of(name, new Set())]),
	);
}

/** Whether a volume's own options mount it read-only, whatever a service asks for. */
const volumeReadOnly = (value: unknown): boolean => {
	const opts =
		isObj(value) && isObj(value.driver_opts) ? value.driver_opts : {};
	return (
		typeof opts.o === "string" &&
		opts.o.split(",").some((o) => o.trim().toLowerCase() === "ro")
	);
};

/** The services that are given a `configs` or `secrets` entry. */
function fileUsers(
	model: ComposeModel,
	section: "configs" | "secrets",
	name: string,
): Users {
	const users: Users = new Map();
	const names = (entries: unknown) =>
		list(entries).map((e) => (isObj(e) ? e.source : e));
	for (const [service, value] of Object.entries(model.services)) {
		const s = isObj(value) ? value : {};
		if (names(s[section]).includes(name)) users.set(service, "read");
		else if (
			section === "secrets" &&
			isObj(s.build) &&
			names(s.build.secrets).includes(name)
		)
			users.set(service, "build");
	}
	return users;
}

/** The services on the network `key` of the file, those that share another service's network included. */
function networkUsers(model: ComposeModel, key: string): string[] {
	const on = (name: string, seen: Set<string>): boolean => {
		const value = model.services[name];
		if (!isObj(value) || seen.has(name)) return false;
		seen.add(name);
		const mode = value.network_mode;
		const from = sharedWith(mode);
		if (from !== null) return on(from, seen);
		if (typeof mode === "string" && mode !== "") return false;
		const nets = Array.isArray(value.networks)
			? strings(value.networks)
			: isObj(value.networks)
				? Object.keys(value.networks)
				: [];
		return nets.length > 0 ? nets.includes(key) : key === "default";
	};
	return Object.keys(model.services).filter((name) => on(name, new Set()));
}

/** A keyed hash of a value of the model, the stack's own folder written as a word so that a check and a deploy agree. */
const hasher =
	(folders: string[], seal: Seal) =>
	(value: unknown): string => {
		const sorted = (v: unknown): unknown =>
			Array.isArray(v)
				? v.map(sorted)
				: isObj(v)
					? Object.fromEntries(
							Object.keys(v)
								.sort()
								.map((k) => [k, sorted(v[k])]),
						)
					: v;
		const text = folders.reduce(
			(out, folder) => out.split(folder).join(STACK_FOLDER),
			JSON.stringify(sorted(value)) ?? "",
		);
		return seal.mac(text);
	};

const MAX_PROFILE = 1024 * 1024;

/** What a profile file says; null for one that is not a small readable file of the owner's. */
function readProfile(path: string, folder: StackDirs): Buffer | null {
	let fd: number | null = null;
	try {
		// one in the stack's folder is read by the rule of the folder's files
		if (
			isInside(folder.root, path) &&
			stackFileProblem(path, folder, MAX_PROFILE) !== null
		)
			return null;
		const real = realPath(path);
		if (isRefusedPath(real)) return null;
		// what was judged is what is read: no link in its place since, and a pipe is not waited for
		fd = openSync(
			real,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_PROFILE) return null;
		return readFileSync(fd);
	} catch {
		return null;
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

/** The profile `dirs` names as `profile`, read once per `dirs.profiles`. */
function profileBytes(
	dirs: string | ProjectDirs,
	profile: string,
): Buffer | null {
	const { root, base, linkHome, profiles } = dirsOf(dirs);
	const path = resolve(base, profile);
	let bytes = profiles?.get(path);
	if (bytes === undefined) {
		bytes = readProfile(path, { root, home: linkHome ?? null });
		profiles?.set(path, bytes);
	}
	return bytes;
}

/**
 * The model with every seccomp profile file replaced by a copy in `into`, neod's own, of the bytes that were judged:
 * Compose reads the profile again at each `up`, and the file in the folder may have been written since.
 */
export function pinProfiles(
	model: ComposeModel,
	dirs: string | ProjectDirs,
	into: string,
): ComposeModel {
	const pinned = (opt: unknown): unknown => {
		const profile = typeof opt === "string" && SECCOMP_FILE.exec(opt)?.[1];
		if (!profile) return opt;
		const bytes = profileBytes(dirs, profile);
		if (bytes === null)
			throw new NeoError(
				"INVALID",
				`The seccomp profile ${profile} cannot be read or is larger than 1 MB`,
			);
		const file = join(
			into,
			`${createHash("sha256").update(bytes).digest("hex")}.json`,
		);
		writeFileAtomic(file, bytes.toString("utf8"), { mode: 0o600 });
		return `seccomp:${file}`;
	};
	return {
		...model,
		services: Object.fromEntries(
			Object.entries(model.services).map(([name, value]) => [
				name,
				isObj(value) && Array.isArray(value.security_opt)
					? { ...value, security_opt: value.security_opt.map(pinned) }
					: value,
			]),
		),
	};
}

/**
 * The profile files of the model that cannot be read: what they say cannot be kept with the approval, so a stack that
 * names one is not deployed.
 */
export function profileIssues(
	model: ComposeModel,
	dirs: string | ProjectDirs,
): ComposeIssue[] {
	const { root, base, linkHome } = dirsOf(dirs);
	return Object.entries(model.services).flatMap(([name, value]) =>
		strings(isObj(value) ? value.security_opt : []).flatMap((opt) => {
			const profile = SECCOMP_FILE.exec(opt)?.[1];
			if (!profile) return [];
			if (refusedEither(profile, base, true))
				return [
					issue(
						"refused-path",
						name,
						`the seccomp profile ${profile} is not allowed (it belongs to neod or to the host's system)`,
					),
				];
			// (Compose takes `~` for its own home folder, not for a folder of the stack)
			if (profile.startsWith("~"))
				return [
					issue(
						"refused-path",
						name,
						`the seccomp profile ${profile} starts with ~, which Compose takes as its own home folder: write the path`,
					),
				];
			if (profileBytes(dirs, profile) !== null) return [];
			if (profile.startsWith("{"))
				return [
					issue(
						"security_opt_unconfined",
						name,
						"A seccomp profile written out in the compose file is not something Compose takes: put it in a file in the stack's folder and name that file",
					),
				];
			// a link that leads away says so, and what to do
			const path = resolve(base, profile);
			const away =
				isInside(root, path) && !isInside(realPath(root), realPath(path))
					? stackFileProblem(path, { root, home: linkHome ?? null })
					: null;
			if (away) return [issue("refused-path", name, away)];
			return [
				issue(
					"security_opt_unconfined",
					name,
					`The seccomp profile ${profile} cannot be read or is larger than 1 MB`,
				),
			];
		}),
	);
}

/** Where the `devices` entries named by a link that may be pointed elsewhere (`leads`) really lead. */
function deviceLinks(
	devices: unknown[],
	leads: (source: string) => string | null,
): string[] {
	const out: string[] = [];
	for (const entry of devices) {
		const source = isObj(entry)
			? entry.source
			: typeof entry === "string"
				? entry.split(":")[0]
				: undefined;
		// (as Docker resolves it: `/dev/..` walks out of `/dev`)
		if (
			typeof source !== "string" ||
			(isAbsolute(source) && resolve(source).startsWith("/dev/"))
		)
			continue;
		const real = leads(source);
		if (real !== null) out.push(real);
	}
	return out;
}

/** The pseudo-service of flags that belong to a top-level section (volumes, networks, secrets). */
export const TOP_LEVEL = "(project)";

interface WritableParent {
	service: string;
	raw: string;
	real: string;
	/** The index of its own ref (a service bind), or -1 for a volume that is a bind of a host folder. */
	index: number;
}

/** A mount the owner added in the panel (a bind or a NAS folder): neo puts it into the override, not the compose file. */
export interface PanelMount {
	service: string;
	source: string;
	readOnly: boolean;
}

/** A panel mount's path as written (normalised) and, when it is a link, where it points: both are judged (G1-5 I-14). */
const panelPaths = (source: string): string[] => [
	...new Set([resolve("/", source), realPath(source, "/")]),
];

/** The `upperdir=` of an overlay volume: a host folder the container writes to. */
function overlayUpper(value: unknown): string | null {
	const opts =
		isObj(value) && isObj(value.driver_opts) ? value.driver_opts : {};
	const o = typeof opts.o === "string" ? opts.o : "";
	return /(?:^|,)upperdir=([^,]+)/.exec(o)?.[1] ?? null;
}

/** The host folders a service mounts writable: its binds, bind-type and overlay volumes (also external ones, `subpath` included), panel mounts. */
function writableParents(
	model: ComposeModel,
	refs: HostRef[],
	reals: string[],
	panel: PanelMount[] = [],
): WritableParent[] {
	const out: WritableParent[] = [];
	for (const m of panel)
		if (!m.readOnly)
			for (const real of panelPaths(m.source))
				out.push({
					service: m.service,
					raw: `the panel mount ${m.source}`,
					real,
					index: -1,
				});
	refs.forEach((ref, index) => {
		if (ref.mount && !ref.readOnly)
			out.push({
				service: ref.service ?? TOP_LEVEL,
				raw: ref.raw,
				real: reals[index] as string,
				index,
			});
	});
	const defs = isObj(model.volumes) ? model.volumes : {};
	for (const [name, value] of Object.entries(model.services))
		for (const m of serviceMounts(isObj(value) ? value : {})) {
			if (m.type !== "volume" || m.readOnly || m.source === undefined) continue;
			const upper = overlayUpper(defs[m.source]);
			if (upper)
				out.push({
					service: name,
					raw: `the overlay volume ${m.source} (${upper})`,
					real: realPath(upper, "/"),
					index: -1,
				});
			const mount = volumeMount(defs[m.source]);
			if (mount.kind !== "bind" || mount.device === "") continue;
			const device = m.subpath ? join(mount.device, m.subpath) : mount.device;
			out.push({
				service: name,
				raw: `the volume ${m.source} (${device})`,
				real: realPath(device, "/"),
				index: -1,
			});
		}
	return out;
}

/** What a deployed stack holds on the host, from its frozen model: the writable folders and every path it uses. */
export interface Footprint {
	name: string;
	/** The deployed revision of the stack being checked (its parents that the new model has too are judged in the model). */
	sameStack?: boolean;
	writable: string[];
	all: string[];
}

export function footprintOf(
	name: string,
	rawModel: ComposeModel,
	projectDir: string | ProjectDirs,
	sameStack = false,
	panel: PanelMount[] = [],
	/** The volumes on the host: an external bind-type volume of that stack counts as its device (G1-4 m-3). */
	inventory?: ExternalInventory,
): Footprint {
	const model = withExternal(rawModel, inventory);
	const refs = hostRefs(model, projectDir);
	const reals = refs.map((ref) => realPath(ref.raw, ref.base));
	return {
		name,
		sameStack,
		writable: writableParents(model, refs, reals, panel).map((p) => p.real),
		all: [...reals, ...panel.flatMap((m) => panelPaths(m.source))],
	};
}

/** The cross-stack keys of `model` against `others` (G1-4 I-11: the re-check after the model was written for the start). */
export function crossKeys(
	model: ComposeModel,
	projectDir: string | ProjectDirs,
	others: Footprint[],
	panel: PanelMount[] = [],
	existing?: ExternalInventory,
	seal: Seal = unkeptSeal,
): string[] {
	return riskFlags(model, projectDir, undefined, existing, others, panel, seal)
		.filter((f) => f.detail.startsWith("cross:"))
		.map(riskKey);
}

export interface RiskFlag {
	code: RiskCode;
	service: string;
	message: string;
	/**
	 * The concrete value behind the flag (the path, the capability list, ...), with how it is used after `RISK_MORE` where
	 * that can get stronger: deploys compare it.
	 */
	detail: string;
	/** Keys that stand for this flag in an approval: another service's, when this one gets the setting from it. */
	was?: string[];
	/** An older version of neod did not look at what this flag records, so its keys say nothing about it. */
	unrecorded?: boolean;
}

/** The identity of a flag: what a deployed revision and a new one are compared by. */
export const riskKey = (f: {
	code: RiskCode;
	service: string;
	detail: string;
}): string => `${f.code}|${f.service}|${f.detail}`;

/** Stands in a key for the stack's own folder: a new file is checked in a private one, and the two must compare. */
const STACK_FOLDER = "(stack folder)";

/** The keys with the stack's own folder `dir` written as that word, wherever a path in them is or lies below it. */
export function inStackFolder(keys: string[], dir: string): string[] {
	// as Docker resolves it, and as it is written
	const spellings = [realPath(dir), dir];
	return keys.map((key) =>
		spellings.reduce(
			(out, folder) =>
				out
					.split(folder)
					.reduce(
						(head, tail) =>
							head +
							(tail === "" || `/>:,"${RISK_MORE}`.includes(tail.charAt(0))
								? STACK_FOLDER
								: folder) +
							tail,
					),
			key,
		),
	);
}

/**
 * The keys that were not among those a dialog showed (`shown`: the keys of the check it made). The stack's own folder
 * `dir` is written as a word on both sides, so that a check of a new file and its deploy compare.
 */
export function notShown(
	keys: string[],
	shown: string[],
	dir: string,
): string[] {
	const seen = new Set(inStackFolder(shown, dir));
	const own = inStackFolder(keys, dir);
	return keys.filter((_, i) => !seen.has(own[i] as string));
}

/**
 * The flags that the ticks of the wizard's Review step do not cover. A tick is for a code, and counts only on a flag
 * that was shown with it (`shown`: the keys of the new file's compose check).
 */
export function unreviewed(
	keys: string[],
	shown: string[],
	ticked: RiskCode[],
	dir: string,
): string[] {
	const unseen = new Set(notShown(keys, shown, dir));
	return keys.filter(
		(key) => !ticked.includes(key.split("|")[0] as RiskCode) || unseen.has(key),
	);
}

const truthy = (v: unknown): boolean =>
	v !== undefined &&
	v !== null &&
	v !== false &&
	v !== "" &&
	!(typeof v === "string" && v.toLowerCase() === "false");

/** D8 on the normalised model. One entry per (code, service, detail). Whatever cannot be proven safe is flagged. */
export function riskFlags(
	model: ComposeModel,
	dirs: string | ProjectDirs,
	policy: Policy = DEFAULT_POLICY,
	existing?: ExternalInventory,
	others: Footprint[] = [],
	/** The owner's panel mounts of this stack: inner paths and, when writable, parents of the nested rule (G1-4 I-12). */
	panel: PanelMount[] = [],
	/** The key of the hashes and the values that are never spelled out. */
	seal: Seal = unkeptSeal,
): RiskFlag[] {
	const projectDir = dirsOf(dirs).root;
	const original = model;
	model = withExternal(model, existing);
	const out: RiskFlag[] = [];
	const project = realPath(projectDir);
	const hashOf = hasher([project, projectDir], seal);
	/**
	 * Returns whether the flag asks for something the list did not have. A value that may hold a secret is not spelled out;
	 * the keyed hash of what it was notices a change.
	 */
	const add = (
		code: RiskCode,
		service: string,
		message: string,
		value = "",
		more?: RiskMore,
		extra: Pick<RiskFlag, "was" | "unrecorded"> = {},
	): boolean => {
		// (a value may hold the separator of a key itself: it is not one there)
		const safe = isRiskMarker(code, value)
			? value
			: seal.hide(hideRiskValue(code, value)).split(RISK_MORE).join("\uFFFD");
		const sealed =
			safe === value
				? more
				: { ...more, hash: hashOf([more?.hash ?? "", value]) };
		const detail = sealed ? riskDetail(safe, sealed) : safe;
		const flag = {
			code,
			service,
			message: seal.hide(hideUserinfo(message)),
			detail,
			...extra,
		};
		const key = riskKey(flag);
		if (out.some((f) => riskCovers(riskKey(f), key))) return false;
		// a stronger one takes the place of the weaker one of the same setting
		const weaker = out.findIndex((f) => riskCovers(key, riskKey(f)));
		if (weaker === -1) out.push(flag);
		else out[weaker] = flag;
		return true;
	};
	const roots = BIND_ROOTS.map((r) => realPath(r));
	const stacksRoot = realPath(policy.projectsRoot);
	const services = new Set(Object.keys(model.services));
	const mounted = mountsByService(model);
	const volumeDefs = isObj(model.volumes) ? model.volumes : {};
	/** The services that get the volume, and whether each can write to it. */
	const volumeUsers = (name: string): Users => {
		const users: Users = new Map();
		const fixed = volumeReadOnly(volumeDefs[name]);
		for (const [service, mounts] of mounted)
			for (const m of mounts) {
				if (m.type !== "volume" || m.source !== name) continue;
				if (users.get(service) === "write") continue;
				users.set(service, m.readOnly || fixed ? "read" : "write");
			}
		return users;
	};
	/** A flag of a setting of the whole file: once for each service that gets it. */
	const addShared = (
		code: RiskCode,
		message: string,
		value: string,
		hash: string,
		users: Users,
		unused: RiskLevel = "",
	) => {
		if (users.size === 0)
			add(code, TOP_LEVEL, message, value, { level: unused, hash });
		for (const [user, level] of users)
			add(code, TOP_LEVEL, message, value, { level, hash, user });
	};

	for (const key of Object.keys(model as unknown as Obj))
		if (!TOP_KEYS.has(key) && !key.startsWith("x-"))
			add(
				"unreviewed_option",
				TOP_LEVEL,
				`uses the top-level key ${key}`,
				key,
				{ hash: hashOf((model as unknown as Obj)[key]) },
			);

	const refs = hostRefs(model, dirs);
	const reals = refs.map((ref) => realPath(ref.raw, ref.base));
	// C-3 / C-4: a writable mount that holds another path the stack uses (a bind source, a build context, a file, the
	// device of a volume) lets its container swap that path for a symlink, and the next start mounts what the link
	// points at. The writable mounts are service binds and local or external volumes that are binds of a host folder.
	const parents = writableParents(model, refs, reals, panel);
	/** How a path is used by the services that get it. */
	const accessOf = (ref: HostRef): Access[] => {
		if (!ref.of) {
			const level: RiskLevel = ref.mount
				? ref.readOnly
					? "read"
					: "write"
				: ref.writes
					? "write"
					: "build";
			return [{ user: "", level }];
		}
		const users =
			ref.of.section === "volumes"
				? volumeUsers(ref.of.name)
				: fileUsers(model, ref.of.section, ref.of.name);
		return users.size === 0
			? [{ user: "", level: "" }]
			: [...users].map(([user, level]) => ({ user, level }));
	};
	/** A flag about a path: one for each service that gets the path, with how. */
	const addPath = (
		ref: { access: Access[]; options?: string },
		service: string,
		message: string,
		value: string,
	) => {
		for (const { user, level } of ref.access)
			add("bind_outside_roots", service, message, value, {
				level,
				user,
				hash: ref.options ? hashOf(ref.options) : "",
			});
	};
	const inners = [
		...refs.map((ref, i) => ({
			service: ref.service ?? TOP_LEVEL,
			raw: ref.raw,
			real: reals[i] as string,
			access: accessOf(ref),
			options: ref.options ?? "",
		})),
		...panel.flatMap((m) =>
			panelPaths(m.source).map((real) => ({
				service: m.service,
				raw: `the panel mount ${m.source}`,
				real,
				access: [
					{ user: "", level: (m.readOnly ? "read" : "write") as RiskLevel },
				],
				options: "",
			})),
		),
	];
	for (const parent of parents)
		for (const other of inners)
			if (other.real !== parent.real && isInside(parent.real, other.real))
				addPath(
					other,
					parent.service,
					`mounts ${parent.raw} writable, and the stack also uses ${other.raw} inside it: the container can swap that path for a link`,
					`nested:${parent.real}>${other.real}`,
				);
	// I-9: the same across what is deployed: a running container of another stack (or of this stack's deployed
	// revision) with a writable mount over a path this model binds, and this model's writable mounts over their paths.
	const ownWritable = new Set(parents.map((p) => p.real));
	for (const other of others) {
		for (const writable of other.writable) {
			if (other.sameStack && ownWritable.has(writable)) continue;
			for (const ref of inners)
				if (ref.real !== writable && isInside(writable, ref.real))
					addPath(
						ref,
						ref.service,
						`uses ${ref.raw} inside ${writable}, which ${other.name} mounts writable: a container there can swap it for a link`,
						`cross:${other.name}:${writable}>${ref.real}`,
					);
		}
		for (const parent of parents)
			for (const inner of other.all)
				if (inner !== parent.real && isInside(parent.real, inner))
					add(
						"bind_outside_roots",
						parent.service,
						`mounts ${parent.raw} writable, and ${other.name} uses ${inner} inside it: the container can swap that path for a link`,
						`cross:${other.name}:${parent.real}>${inner}`,
					);
	}
	refs.forEach((ref, index) => {
		const service = ref.service ?? TOP_LEVEL;
		const written = isAbsolute(ref.raw)
			? resolve(ref.raw)
			: resolve(ref.base, ref.raw);
		const real = reals[index] as string;
		if (
			ref.mount &&
			ref.readOnly &&
			READ_ONLY_OK.some((ok) => isInside(ok, written))
		)
			return;
		const used = { access: accessOf(ref), options: ref.options ?? "" };
		const flag = (message: string, value: string) =>
			addPath(used, service, message, value);
		// C-3: Docker resolves a bind source again at every container start. A source that is a symlink (or sits below
		// one) can be pointed somewhere else by whoever can write the link; one that is neo-checked today is not tomorrow.
		// Only where a container can write the link: the project folder and the shared roots (`/var/run` and
		// `/etc/localtime` are links on every Debian, and no container makes them).
		const spelled = lexical(written, projectDir, project);
		if (
			!ref.raw.includes("$") &&
			spelled !== real &&
			[project, ...roots].some((root) => isInside(root, spelled))
		)
			flag(
				`${ref.verb} ${ref.raw}, which is or lies below a symbolic link (to ${real})`,
				`symlink:${spelled}`,
			);
		if (ref.raw.includes("$"))
			flag(
				`${ref.verb} ${ref.raw}, which still holds a variable and cannot be judged`,
				ref.raw,
			);
		if (holdsSocket(written) || holdsSocket(real))
			add(
				"docker_socket",
				service,
				"can reach the Docker socket: root on the host",
				real,
			);
		// A folder in the login user's home is not "outside" like /opt: it is the owner's own files, and says so. Every one
		// is a finding; the owner acknowledges it with the rest. (The detail is the path, as it was before this wording.)
		const home = policy.home;
		// (judged as written: neo does not look at the home folder's disk, so its own `realPath` says nothing about it)
		const asWritten = plainPath(written);
		if (home && asWritten !== home && isInside(home, asWritten)) {
			flag(`uses your home folder: ${asWritten}`, asWritten);
			return;
		}
		const inside = isInside(project, real);
		const otherStack = !inside && isInside(stacksRoot, real);
		if (otherStack || (!inside && !roots.some((root) => isInside(root, real))))
			flag(
				otherStack
					? `${ref.verb} ${ref.raw} from another stack's folder`
					: `${ref.verb} ${ref.raw} from outside the project folder, /srv, /mnt and /media`,
				real,
			);
	});

	for (const [name, value] of Object.entries(model.services)) {
		const s = isObj(value) ? value : {};
		for (const key of Object.keys(s))
			if (!SERVICE_KEYS.has(key) && !key.startsWith("x-"))
				add(
					"unreviewed_option",
					name,
					`uses the option ${key}, which neod has not reviewed`,
					key,
					{ hash: hashOf(s[key]) },
				);
		if (truthy(s.privileged))
			add(
				"privileged",
				name,
				"runs privileged: full access to the host",
				"true",
			);
		const caps = strings(s.cap_add);
		if (list(s.cap_add).length > 0)
			add(
				"cap_add",
				name,
				`adds capabilities (${caps.join(", ")})`,
				[...caps].sort().join(","),
			);
		if (list(s.devices).length > 0) {
			// a device named by a path that is a link a container or a commit can point elsewhere
			const linked = deviceLinks(list(s.devices), (source) => {
				const base = dirsOf(dirs).base;
				const spelled = lexical(resolve(base, source), projectDir, project);
				const real = realPath(source, base);
				return real !== spelled &&
					[project, ...roots].some((root) => isInside(root, spelled))
					? real
					: null;
			});
			add(
				"devices",
				name,
				"gets host devices",
				JSON.stringify(s.devices),
				linked.length > 0 ? { hash: hashOf(linked) } : undefined,
				linked.length > 0 ? { unrecorded: true } : {},
			);
		}
		if (list(s.device_cgroup_rules).length > 0)
			add(
				"devices",
				name,
				"sets device cgroup rules (access to host devices)",
				`cgroup-rules:${JSON.stringify(s.device_cgroup_rules)}`,
			);
		if (truthy(s.gpus))
			add("devices", name, "gets GPUs", `gpus:${JSON.stringify(s.gpus)}`);
		const deploy = isObj(s.deploy) ? s.deploy : {};
		const reservations =
			isObj(deploy.resources) && isObj(deploy.resources.reservations)
				? deploy.resources.reservations
				: {};
		if (list(reservations.devices).length > 0)
			add(
				"devices",
				name,
				"reserves host devices",
				`reservations:${JSON.stringify(reservations.devices)}`,
			);
		if (truthy(s.use_api_socket))
			add(
				"docker_socket",
				name,
				"gets the Docker API socket: root on the host",
				"use_api_socket",
			);
		if (
			typeof s.runtime === "string" &&
			!/^(runc|io\.containerd\.runc\.v2)$/.test(s.runtime)
		)
			add(
				"unreviewed_option",
				name,
				`uses the container runtime ${s.runtime}`,
				`runtime=${s.runtime}`,
			);

		// G1-2 I-6: a log driver runs in the Docker daemon, in the host's network namespace, past the container firewall:
		// syslog, gelf, fluentd, splunk, ... connect to whatever address the options name, as root.
		const logging = isObj(s.logging) ? s.logging : {};
		const logDriver = typeof logging.driver === "string" ? logging.driver : "";
		if (logDriver !== "" && !LOG_DRIVERS.has(logDriver)) {
			const opts = isObj(logging.options) ? logging.options : {};
			const addresses = Object.entries(opts)
				.filter(([key]) => /address|url|endpoint|host/i.test(key))
				.sort(([a], [b]) => (a < b ? -1 : 1));
			// a comma in a name or a value would read as one more address
			const pairs = addresses.map(
				([key, v]) =>
					[
						key.replace(/[,=]/g, "_"),
						String(v).split(",").join("%2C"),
					] as const,
			);
			const address = pairs.map(([key, v]) => `${key}=${v}`).join(",");
			const shown = pairs
				.map(([key, v]) => `${key}=${hideAddress(v)}`)
				.join(",");
			add(
				"network_driver",
				name,
				`uses the log driver ${logDriver}${shown ? ` (${shown})` : ""}: the Docker daemon connects to it from the host, past neod's firewall`,
				`logging=${logDriver}${address ? `:${address}` : ""}`,
				{ hash: hashOf(opts) },
			);
		}

		// namespaces
		const own = (ref: string) => services.has(ref);
		const container = (kind: string, v: unknown) => {
			if (typeof v !== "string") return;
			if (v === "host") return;
			if (v.startsWith("container:"))
				add(
					"shares_namespace",
					name,
					`joins the ${kind} of the container ${v.slice(10)}`,
					`${kind}=${v}`,
				);
			else if (v.startsWith("service:") && !own(v.slice(8)))
				add(
					"shares_namespace",
					name,
					`joins the ${kind} of ${v.slice(8)}, which is not in this stack`,
					`${kind}=${v}`,
				);
		};
		if (s.network_mode === "host")
			add("network_mode_host", name, "uses the host's network");
		else if (
			typeof s.network_mode === "string" &&
			!["none", "bridge", "default", ""].includes(s.network_mode) &&
			!(s.network_mode.startsWith("service:") && own(s.network_mode.slice(8)))
		)
			add(
				"shares_namespace",
				name,
				`uses the network mode ${s.network_mode}`,
				`network_mode=${s.network_mode}`,
			);
		if (s.pid === "host")
			add("pid_host", name, "shares the host's process list");
		if (s.ipc === "host") add("ipc_host", name, "shares the host's IPC");
		if (s.uts === "host")
			add(
				"shares_namespace",
				name,
				"shares the host's hostname and domain",
				"uts=host",
			);
		if (s.cgroup === "host")
			add(
				"shares_namespace",
				name,
				"uses the host's cgroup namespace",
				"cgroup=host",
			);
		container("network", s.network_mode);
		container("pid", s.pid);
		container("ipc", s.ipc);
		for (const ref of strings(s.volumes_from)) {
			const target = ref.split(":")[0] ?? "";
			if (ref.startsWith("container:") || !own(target))
				add(
					"shares_namespace",
					name,
					`takes the volumes of ${ref}`,
					`volumes_from=${ref}`,
				);
		}
		if (s.userns_mode === "host")
			add("userns_host", name, "turns off user namespace remapping");
		for (const opt of strings(s.security_opt))
			if (
				SECURITY_UNCONFINED.test(opt) ||
				!/^no-new-privileges([:=](true|false))?$/i.test(opt)
			) {
				// a profile in a file of its own: what the file says is what is allowed
				const profile = SECCOMP_FILE.exec(opt)?.[1];
				add(
					"security_opt_unconfined",
					name,
					SECURITY_UNCONFINED.test(opt)
						? "turns off seccomp, AppArmor or the masked system paths"
						: `changes the confinement (${opt})`,
					opt,
					profile
						? {
								hash: seal.mac(
									profileBytes(dirs, profile) ?? "unreadable profile",
								),
							}
						: undefined,
					profile ? { unrecorded: true } : {},
				);
			}
		if (
			isObj(s.sysctls)
				? Object.keys(s.sysctls).length > 0
				: list(s.sysctls).length > 0
		)
			add(
				"sysctls",
				name,
				"sets kernel parameters (sysctls)",
				JSON.stringify(s.sysctls),
			);
		if (typeof s.cgroup_parent === "string" && s.cgroup_parent !== "")
			add("cgroup_parent", name, "sets a cgroup parent", s.cgroup_parent);
		if (list(s.ports).length > 0)
			add(
				"published_ports",
				name,
				"publishes ports (neod removes them: published services go through the gateway)",
			);
		for (const hook of [...list(s.post_start), ...list(s.pre_stop)])
			if (isObj(hook) && truthy(hook.privileged))
				add("privileged", name, "runs a lifecycle hook privileged", "hook");

		// mounts that are not binds
		const entries = (type: string) =>
			list(s.volumes).filter((v) => isObj(v) && (v.type ?? "") === type);
		for (const m of serviceMounts(s)) {
			if (!["bind", "volume", "tmpfs", "image"].includes(m.type))
				add(
					"unreviewed_option",
					name,
					`uses the mount type ${m.type || "(none)"}`,
					`mount=${m.type}`,
					{ hash: hashOf(entries(m.type)) },
				);
			if (m.type === "bind" && m.source === undefined)
				add(
					"unreviewed_option",
					name,
					"has a bind mount without a source",
					"bind-without-source",
					{ hash: hashOf(entries("bind")) },
				);
		}

		// build
		const build = s.build;
		if (isObj(build)) {
			for (const key of Object.keys(build))
				if (!BUILD_KEYS.has(key) && !key.startsWith("x-"))
					add(
						"unreviewed_option",
						name,
						`uses the build option ${key}`,
						`build.${key}`,
						{ hash: hashOf(build[key]) },
					);
			if (truthy(build.privileged))
				add("privileged", name, "builds privileged", "build");
			if (list(build.entitlements).length > 0)
				add(
					"privileged",
					name,
					"asks for build entitlements",
					`entitlements:${strings(build.entitlements).join(",")}`,
				);
			if (build.network === "host")
				add("network_mode_host", name, "builds on the host's network", "build");
		}
	}

	// M-f: `dev.neo.*` labels are neo's own (the Docker pages read them): a file that sets one spoofs a stack, a share or a volume
	const neoLabels = (value: unknown): [string, unknown][] => {
		const labels = isObj(value) ? value.labels : undefined;
		const entries: [string, unknown][] = isObj(labels)
			? Object.entries(labels)
			: strings(labels).map((l) => [
					l.split("=")[0] ?? l,
					l.split("=").slice(1).join("="),
				]);
		return entries.filter(([key]) => key.startsWith("dev.neo."));
	};
	for (const [name, value] of Object.entries(model.services))
		for (const [key, set] of neoLabels(value))
			add(
				"unreviewed_option",
				name,
				`sets the neod label ${key}`,
				`label:${key}`,
				{ hash: hashOf(set) },
			);
	for (const section of ["volumes", "networks"] as const) {
		const defs = model[section];
		if (isObj(defs))
			for (const [name, value] of Object.entries(defs))
				for (const [key, set] of neoLabels(value))
					add(
						"unreviewed_option",
						TOP_LEVEL,
						`${section === "volumes" ? "volume" : "network"} ${name} sets the neod label ${key}`,
						`${name}:label:${key}`,
						{ hash: hashOf(set) },
					);
	}

	// top-level volumes, networks
	/** The name on the host of an `external` entry: the same words in the file can name another one. */
	const outsideName = (
		section: "volumes" | "networks",
		key: string,
	): string | null => {
		const defs = original[section];
		const def = isObj(defs) && isObj(defs[key]) ? (defs[key] as Obj) : {};
		return externalName(key, def);
	};
	for (const [name, value] of Object.entries(volumeDefs)) {
		const def = isObj(value) ? value : {};
		if (def.external) continue;
		const driver = typeof def.driver === "string" ? def.driver : "local";
		const mount = volumeMount(def);
		const outside = outsideName("volumes", name);
		const flag = (message: string, detail: string, hash: unknown) =>
			addShared(
				"volume_mount",
				message,
				detail,
				hash === null ? "" : hashOf(hash),
				volumeUsers(name),
			);
		if (driver !== "local")
			flag(
				`volume ${name} uses the volume driver ${driver}`,
				`${name}:driver=${driver}`,
				[def.driver_opts, outside],
			);
		else if (mount.kind === "network" || mount.kind === "other")
			flag(
				`volume ${name} makes the daemon mount ${JSON.stringify((def.driver_opts as Obj).type ?? "")} ${mount.device}`.trim(),
				`${name}:${JSON.stringify(def.driver_opts)}`,
				outside,
			);
		else if (mount.kind === "bind" && mount.device === "")
			flag(
				`volume ${name} is a bind mount without a device`,
				`${name}:nodevice`,
				[def.driver_opts, outside],
			);
	}
	for (const vol of foreignProject(original, "volumes", existing))
		addShared(
			"volume_mount",
			`volume ${vol.name} belongs to the stack ${vol.project}`,
			`${vol.key}:foreign=${vol.project}`,
			hashOf(vol.name),
			volumeUsers(vol.key),
		);
	const originalNetworks = isObj(original.networks) ? original.networks : {};
	const networks = isObj(model.networks) ? model.networks : {};
	for (const [name, value] of Object.entries(networks)) {
		const net = isObj(value) ? value : {};
		const driver = typeof net.driver === "string" ? net.driver : "bridge";
		const external = truthy(
			isObj(originalNetworks[name]) ? originalNetworks[name].external : false,
		);
		const realName = typeof net.name === "string" ? net.name : name;
		const reach: RiskLevel = truthy(net.internal) ? "closed" : "open";
		const users: Users = new Map(
			networkUsers(model, name).map((user) => [user, reach]),
		);
		const flag = (
			code: RiskCode,
			message: string,
			value: string,
			of: unknown,
		) =>
			addShared(
				code,
				message,
				value,
				hashOf([of, external ? realName : null]),
				users,
				reach,
			);
		if (external && realName === "host")
			flag(
				"network_mode_host",
				`network ${name} is the host's network`,
				`${name}:host`,
				null,
			);
		// an external network that does not exist (or no inventory) is Compose's to refuse; one that exists is judged below
		if (truthy(net.external)) continue;
		const opts = isObj(net.driver_opts) ? net.driver_opts : {};
		if (driver !== "bridge")
			flag(
				"network_driver",
				`network ${name} uses the driver ${driver}, which neod's firewall does not see`,
				`${name}:driver=${driver}`,
				opts,
			);
		const extraOpts = Object.keys(opts).filter(
			(k) => k !== "com.docker.network.driver.mtu",
		);
		if (extraOpts.length > 0)
			flag(
				"network_driver",
				`network ${name} sets driver options (${extraOpts.join(", ")})`,
				`${name}:opts=${extraOpts.sort().join(",")}`,
				extraOpts.map((k) => [k, opts[k]]),
			);
		if (truthy(net.enable_ipv6))
			flag(
				"network_driver",
				`network ${name} turns IPv6 on`,
				`${name}:ipv6`,
				null,
			);
		const ipam = isObj(net.ipam) ? net.ipam : {};
		if (typeof ipam.driver === "string" && ipam.driver !== "default")
			flag(
				"network_driver",
				`network ${name} uses the IPAM driver ${ipam.driver}`,
				`${name}:ipam=${ipam.driver}`,
				ipam,
			);
		for (const cfg of list(ipam.config)) {
			const subnet =
				isObj(cfg) && typeof cfg.subnet === "string" ? cfg.subnet : "";
			if (subnet === "") continue;
			if (subnet.includes(":"))
				flag(
					"network_driver",
					`network ${name} uses the IPv6 subnet ${subnet}`,
					`${name}:${subnet}`,
					cfg,
				);
			else if (
				!cidrOverlaps(subnet, policy.pools.default) &&
				!cidrOverlaps(subnet, policy.pools.proxy) &&
				!cidrOverlaps(subnet, policy.pools.lan)
			)
				flag(
					"network_driver",
					`network ${name} uses the subnet ${subnet}, outside the ranges neod manages`,
					`${name}:${subnet}`,
					cfg,
				);
		}
	}
	// What a service gets from another one of the stack counts as its own setting: its volumes, its network, its
	// processes, its shared memory.
	const inherit = (
		to: string,
		from: string,
		codes: RiskCode[],
		readOnly = false,
	): boolean => {
		let changed = false;
		for (const f of [...out]) {
			if (f.service !== from || !codes.includes(f.code)) continue;
			const key = splitRiskKey(riskKey(f));
			// read while an image was built: nothing a container has
			if (key.more?.level === "build") continue;
			const more = key.more && {
				...key.more,
				level: readOnly && key.more.level === "write" ? "read" : key.more.level,
			};
			changed =
				add(f.code, to, f.message, key.value, more ?? undefined, {
					was: [`${f.code}|${from}|${key.value}`, ...(f.was ?? [])],
					...(f.unrecorded ? { unrecorded: true } : {}),
				}) || changed;
		}
		return changed;
	};
	for (let changed = true; changed; ) {
		changed = false;
		for (const [name, value] of Object.entries(model.services)) {
			const s = isObj(value) ? value : {};
			for (const ref of strings(s.volumes_from)) {
				const [from = "", mode] = ref.split(":");
				if (from !== "container" && from !== name && services.has(from))
					changed =
						inherit(
							name,
							from,
							["bind_outside_roots", "docker_socket"],
							mode === "ro",
						) || changed;
			}
			for (const [key, code] of [
				["network_mode", "network_mode_host"],
				["pid", "pid_host"],
				["ipc", "ipc_host"],
			] as const) {
				const from = sharedWith(s[key]);
				if (from !== null && from !== name && services.has(from))
					changed = inherit(name, from, [code]) || changed;
			}
		}
	}
	return out;
}

/**
 * The keys of `current` that `deployed` does not include: another setting, or more of one (`riskCovers`).
 * `published_ports` is informational (D5 removes the ports) and never counts.
 */
export function newRisks(current: string[], deployed: string[]): string[] {
	const have = new Set(deployed);
	return [...new Set(current)].filter(
		(key) =>
			!key.startsWith("published_ports|") &&
			!have.has(key) &&
			!deployed.some((allowed) => riskCovers(allowed, key)),
	);
}

/** What the owner looked at when a deploy waits: the commit, the compose text and the new flags, as one hash. */
export const approvalToken = (
	commit: string | null,
	composeSha256: string,
	keys: string[],
): string =>
	createHash("sha256")
		.update(JSON.stringify([commit, composeSha256, [...new Set(keys)].sort()]))
		.digest("hex")
		.slice(0, 32);

/** The codes behind some keys, in order, once each. */
export const codesOf = (keys: string[]): RiskCode[] => [
	...new Set(keys.map((key) => key.split("|")[0] as RiskCode)),
];

/** The flags a deploy has to be acknowledged for (everything but the informational `published_ports`). */
export function acknowledgeable(risks: RiskCode[]): RiskCode[] {
	return [...new Set(risks)].filter((code) => code !== "published_ports");
}

/**
 * The first bind of a compose file that is not deployed yet whose source D7 refuses, with the mount it belongs to; a
 * source with a variable is left to the check of the deploy. The App Store asks this of every template.
 */
export function refusedBind(
	services: Record<string, unknown>,
): { service: string; source: string } | null {
	for (const [service, value] of Object.entries(services))
		for (const m of serviceMounts(isObj(value) ? value : {})) {
			if (m.type !== "bind" || !m.source?.startsWith("/")) continue;
			if (m.source.includes("$")) continue;
			if (refusedEither(m.source, "/", m.readOnly))
				return { service, source: m.source };
		}
	return null;
}
