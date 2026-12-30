import { posix } from "node:path";
import {
	type ContainerRecord,
	type DockerDriver,
	type ParsedDomain,
	parseDomainXml,
	type VmDriver,
} from "@neo/host";
import { type BoxId, DATA_SLOTS, type Stack, stackDataRoot } from "@neo/shared";
import { looseDocuments, MAX_YAML } from "../stacks/compose-yaml.js";

// Who uses a folder (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): Docker containers (their binds and named volumes,
// stopped ones too), stacks that were never deployed (the binds of their compose file), machines (disk files, CD images, shared
// folders) and neo's own folders. Computed when asked, never stored in a scan. A path gets every owner whose path is it or one
// of its parents, the closest first.

export type OwnerKind =
	"container" | "stack" | "machine" | "machine-pool" | "neo";

export interface Owner {
	kind: OwnerKind;
	stack?: string;
	service?: string;
	container?: string;
	machine?: string;
	area?: string;
	/** Where the owner sees the folder (a mount's target, a disk's device name, a share's guest name). */
	target?: string;
	rw?: boolean;
	/** A stack that was never deployed: the folder is in its compose file, nothing uses it yet. */
	planned?: boolean;
	/** The disk of the original of a machine that was moved to another box: kept, held by no definition, deleted only by the owner. */
	keptOriginal?: boolean;
	/** The page of the app that owns it. */
	link: string;
}

export interface OwnerEntry {
	path: string;
	owner: Owner;
}
export interface OwnerSources {
	entries: OwnerEntry[];
}

/** The pages the owner chips link to (the Disk app's web side follows these addresses). */
export const OWNER_LINKS = {
	docker: "/docker",
	/** Containers of a compose project that is not one of neo's stacks (started by hand). */
	containers: "/docker/containers",
	// Names are one path segment each: a name with `#`, `?` or a space must not break the link.
	stackStorage: (stack: string) =>
		`/docker/${encodeURIComponent(stack)}/storage`,
	stack: (stack: string) => `/docker/${encodeURIComponent(stack)}`,
	machine: (name: string) => `/machines/${encodeURIComponent(name)}`,
	machines: "/machines",
	backups: "/backups",
	maintenance: "/maintenance",
	notes: "/notes",
	nas: "/disk/nas",
	boxes: "/settings/boxes",
} as const;

/** At most this many owners are listed for one path. */
export const MAX_OWNERS = 8;

const KIND_ORDER: Record<OwnerKind, number> = {
	container: 0,
	stack: 1,
	machine: 2,
	"machine-pool": 3,
	neo: 4,
};

/** An absolute path without a trailing slash; "" for the root and for anything that is not absolute (never an owner). */
function clean(path: string): string {
	if (!path.startsWith("/")) return "";
	const trimmed = path.replace(/\/+$/, "");
	return trimmed;
}

const label = (o: Owner): string =>
	[o.container, o.machine, o.stack, o.service, o.area, o.target].join("\u0000");

/** The owners of each path: every entry whose path is the path or one of its parents, the closest first. */
export function ownersFor(
	paths: string[],
	sources: OwnerSources,
): Record<string, Owner[]> {
	const entries = sources.entries
		.map((e) => ({ ...e, path: clean(e.path) }))
		.filter((e) => e.path !== "");
	const out: Record<string, Owner[]> = {};
	for (const asked of paths) {
		const path = clean(asked) || asked;
		out[asked] = entries
			.filter((e) => path === e.path || path.startsWith(`${e.path}/`))
			.sort(
				(a, b) =>
					b.path.length - a.path.length ||
					KIND_ORDER[a.owner.kind] - KIND_ORDER[b.owner.kind] ||
					(label(a.owner) < label(b.owner) ? -1 : 1),
			)
			.slice(0, MAX_OWNERS)
			.map((e) => e.owner);
	}
	return out;
}

/**
 * The owner lookup the router uses: the sources are gathered when asked and kept for a few seconds, so a page that asks for the
 * owners of twenty folders at once (and a second page open) gathers once. A gathering under way is shared.
 */
export class DiskOwners {
	private cached: { at: number; sources: OwnerSources } | null = null;
	private gathering: Promise<OwnerSources> | null = null;

	constructor(
		private readonly deps: OwnerDeps,
		private readonly clock: () => number = Date.now,
		private readonly ttlMs = 15_000,
	) {}

	private sources(): Promise<OwnerSources> {
		if (this.cached && this.clock() - this.cached.at < this.ttlMs)
			return Promise.resolve(this.cached.sources);
		this.gathering ??= collectOwnerSources(this.deps)
			.then((sources) => {
				this.cached = { at: this.clock(), sources };
				return sources;
			})
			.finally(() => {
				this.gathering = null;
			});
		return this.gathering;
	}

	async of(paths: string[]): Promise<Record<string, Owner[]>> {
		return ownersFor(paths, await this.sources());
	}
}

/**
 * The owners of the folders of every computer: a lookup of its own for each, made when it is asked for. `/srv/stacks/x` here says
 * nothing about `/srv/stacks/x` there. A computer that cannot be asked now has no owners: the page says so instead.
 */
export class OwnersByBox {
	private readonly made = new Map<BoxId, DiskOwners>();

	constructor(
		private readonly make: (box: BoxId) => DiskOwners,
		/** Whether a second box answers now. */
		private readonly live: (box: BoxId) => boolean,
	) {}

	async of(box: BoxId, paths: string[]): Promise<Record<string, Owner[]>> {
		if (box !== "local" && !this.live(box))
			return Object.fromEntries(paths.map((path) => [path, []]));
		let owners = this.made.get(box);
		if (!owners) {
			owners = this.make(box);
			this.made.set(box, owners);
		}
		return await owners.of(paths);
	}

	/** The box was taken off the list. */
	forget(box: BoxId): void {
		this.made.delete(box);
	}
}

/** An owner without the keys that have no value. */
function owner(fields: Owner): Owner {
	return Object.fromEntries(
		Object.entries(fields).filter(([, v]) => v !== undefined),
	) as unknown as Owner;
}

// ---- compose files of stacks that were never deployed ----

export interface PlannedBind {
	service: string;
	source: string;
	target: string;
	rw: boolean;
}

const isHostPath = (source: string): boolean =>
	source.startsWith("/") ||
	source === "." ||
	source.startsWith("./") ||
	source.startsWith("../");

/**
 * The bind mounts a compose file asks for, relative sources resolved against the project folder. Named volumes, tmpfs and any
 * source with a `$` (a variable that is not resolved here) are left out. Null when the text is not YAML neod reads or longer than
 * `max`; an empty list when it has no services. Compose reads every document of the file, so all of them count. `fill` fills in the
 * variables of a source before it is judged.
 */
export function plannedBinds(
	text: string,
	projectDir: string,
	fill: (written: string) => string = (written) => written,
	max = MAX_YAML,
): PlannedBind[] | null {
	const services = looseDocuments(text, max)?.flatMap((doc) => {
		const map = (doc as { services?: unknown } | null)?.services;
		return typeof map === "object" && map !== null && !Array.isArray(map)
			? Object.entries(map)
			: [];
	});
	if (!services) return null;
	const out: PlannedBind[] = [];
	for (const [service, def] of services) {
		const volumes = (def as { volumes?: unknown } | null)?.volumes;
		if (!Array.isArray(volumes)) continue;
		for (const raw of volumes) {
			let source: string | undefined;
			let target: string | undefined;
			let rw = true;
			if (typeof raw === "string") {
				const [src, dst, mode] = fill(raw).split(":");
				source = src;
				target = dst;
				rw = !(mode ?? "").split(",").includes("ro");
			} else if (typeof raw === "object" && raw !== null) {
				const long = raw as Record<string, unknown>;
				if (long.type !== "bind") continue;
				source =
					typeof long.source === "string" ? fill(long.source) : undefined;
				target = typeof long.target === "string" ? long.target : undefined;
				rw = long.read_only !== true;
			}
			if (!source || !target || source.includes("$") || !isHostPath(source))
				continue;
			out.push({
				service,
				source: posix.resolve(projectDir, source),
				target,
				rw,
			});
		}
	}
	return out;
}

// ---- gathering ----

export interface OwnerDeps {
	/** The computer whose folders these are (default: this server). The drivers below are that computer's. */
	box?: BoxId;
	/** Containers with their mounts (`containers({ all: true })`). */
	docker?: Pick<DockerDriver, "containers">;
	/** `/var/lib/docker`. */
	dockerRoot: string;
	/** The folders with Docker's images and layers: where they are, and what a move left behind. */
	dockerStores?: () => readonly string[];
	stacks?: {
		/** All of them: the ones of other computers (`box`) are left out here. */
		list(): Promise<Pick<Stack, "name" | "lastDeploy" | "box">[]>;
		/** `composeDir`: where the relative paths of the compose file start (a git stack's compose file folder); `projectDir` when absent. */
		get(
			name: string,
		): Promise<{ projectDir: string; composeDir?: string } | null>;
		composeGet(name: string): Promise<{ text: string }>;
	};
	/** `/srv/stacks`: where neo keeps the folders of its own stacks. */
	stacksRoot: string;
	vm?: Pick<VmDriver, "list" | "dumpXml" | "pools">;
	/** The kept originals of moved machines on this computer: the disk files they hold (pool, volume), by machine name. */
	originals?: () => {
		name: string;
		volumes: { pool: string; volume: string }[];
	}[];
	neo: {
		/** `/var/lib/neo`. */
		dataDir: string;
		backupCache?: string;
		notesDir?: string;
		/** The mount points of the NAS shares neo manages. */
		nasMounts: () => Promise<string[]>;
	};
	onError: (what: string) => void;
}

const DOCKER_AREA = "Docker images, volumes and build cache";

/** `stacks` are the names of neo's stacks; null when they are not known (then no container links to a stack page). */
function containerEntries(
	containers: ContainerRecord[],
	stacks: ReadonlySet<string> | null,
): OwnerEntry[] {
	const out: OwnerEntry[] = [];
	for (const c of containers) {
		for (const m of c.mounts ?? []) {
			// A named volume is its folder under the Docker root, which holds `_data`.
			const path = clean(
				m.type === "volume" ? m.source.replace(/\/_data$/, "") : m.source,
			);
			if (path === "") continue;
			out.push({
				path,
				owner: owner({
					kind: "container",
					stack: c.project ?? undefined,
					service: c.project ? (c.service ?? undefined) : undefined,
					container: c.name,
					target: m.target,
					rw: m.rw,
					link: !c.project
						? OWNER_LINKS.docker
						: stacks?.has(c.project)
							? OWNER_LINKS.stackStorage(c.project)
							: OWNER_LINKS.containers,
				}),
			});
		}
	}
	return out;
}

function machineEntries(name: string, domain: ParsedDomain): OwnerEntry[] {
	const out: OwnerEntry[] = [];
	const add = (path: string | null, target: string) => {
		if (path && path.startsWith("/"))
			out.push({
				path,
				owner: owner({
					kind: "machine",
					machine: name,
					target: target || undefined,
					link: OWNER_LINKS.machine(name),
				}),
			});
	};
	for (const d of domain.disks) {
		add(d.path, d.target);
		for (const file of d.backing) add(file, d.target);
	}
	for (const c of domain.cdroms) add(c.path, c.target);
	for (const f of domain.filesystems) add(f.source, f.target);
	return out;
}

/**
 * Everything that can own a folder, gathered from Docker, the stacks, libvirt and neo's own layout. A source that fails is
 * reported (`onError`) and skipped; the others still answer.
 */
export async function collectOwnerSources(
	deps: OwnerDeps,
): Promise<OwnerSources> {
	const entries: OwnerEntry[] = [];
	const own = deps.box ?? "local";

	let stackList: Pick<Stack, "name" | "lastDeploy">[] = [];
	let stackNames: Set<string> | null = null;
	if (deps.stacks) {
		try {
			stackList = (await deps.stacks.list()).filter(
				(s) => (s.box ?? "local") === own,
			);
			stackNames = new Set(stackList.map((s) => s.name));
		} catch {
			deps.onError("the stacks");
		}
	}

	if (deps.docker) {
		try {
			entries.push(
				...containerEntries(
					await deps.docker.containers({ all: true }),
					stackNames,
				),
			);
		} catch {
			deps.onError("the containers");
		}
	}

	if (deps.stacks) {
		for (const stack of stackList) {
			if (stack.lastDeploy !== null) continue;
			try {
				const detail = await deps.stacks.get(stack.name);
				if (!detail) continue;
				const compose = await deps.stacks.composeGet(stack.name);
				const binds = plannedBinds(
					compose.text,
					detail.composeDir ?? detail.projectDir,
				);
				if (binds === null) {
					deps.onError(`the compose file of ${stack.name}`);
					continue;
				}
				for (const b of binds)
					entries.push({
						path: b.source,
						owner: owner({
							kind: "stack",
							stack: stack.name,
							service: b.service,
							target: b.target,
							rw: b.rw,
							planned: true,
							link: OWNER_LINKS.stackStorage(stack.name),
						}),
					});
			} catch {
				deps.onError(`the compose file of ${stack.name}`);
			}
		}
	}

	if (deps.vm) {
		let names: string[] = [];
		try {
			// The disks of this computer: a machine on another one has its files there.
			names = (await deps.vm.list())
				.filter((m) => (m.box ?? own) === own)
				.map((m) => m.name);
		} catch {
			deps.onError("the machines");
		}
		for (const name of names) {
			try {
				entries.push(
					...machineEntries(name, parseDomainXml(await deps.vm.dumpXml(name))),
				);
			} catch {
				deps.onError(`the definition of ${name}`);
			}
		}
		try {
			const pools = await deps.vm.pools();
			for (const pool of pools)
				entries.push({
					path: pool.path,
					owner: owner({
						kind: "machine-pool",
						area: pool.name,
						link: OWNER_LINKS.machines,
					}),
				});
			for (const original of deps.originals?.() ?? [])
				for (const v of original.volumes) {
					const dir = pools.find((p) => p.name === v.pool)?.path;
					if (dir)
						entries.push({
							path: posix.join(dir, v.volume),
							owner: owner({
								kind: "machine",
								machine: original.name,
								keptOriginal: true,
								link: OWNER_LINKS.machine(original.name),
							}),
						});
				}
		} catch {
			deps.onError("the machine pools");
		}
	}

	const neo = (path: string, area: string, link: string, stack?: string) =>
		entries.push({
			path,
			owner: owner({ kind: "neo", stack, area, link }),
		});
	// Maintenance is about this server; a second box has its row in the settings
	const system = own === "local" ? OWNER_LINKS.maintenance : OWNER_LINKS.boxes;
	neo(deps.dockerRoot, DOCKER_AREA, OWNER_LINKS.docker);
	for (const folder of deps.dockerStores?.() ?? [])
		neo(folder, "Docker images and build cache", OWNER_LINKS.docker);
	for (const stack of stackList) {
		neo(
			posix.join(deps.stacksRoot, stack.name),
			"Stack folder",
			OWNER_LINKS.stack(stack.name),
			stack.name,
		);
		// a second box has no data disks: the same path there is something else
		if (own !== "local") continue;
		for (const slot of DATA_SLOTS)
			neo(
				posix.join(stackDataRoot(slot), stack.name),
				"App data",
				OWNER_LINKS.stack(stack.name),
				stack.name,
			);
	}
	neo(deps.neo.dataDir, "neod's own data", system);
	if (deps.neo.backupCache)
		neo(deps.neo.backupCache, "Backup cache", OWNER_LINKS.backups);
	if (deps.neo.notesDir) neo(deps.neo.notesDir, "Notes", OWNER_LINKS.notes);
	try {
		for (const mount of await deps.neo.nasMounts())
			neo(mount, `NAS share ${posix.basename(mount)}`, OWNER_LINKS.nas);
	} catch {
		deps.onError("the NAS shares");
	}
	neo("/var/log", "System logs and journal", system);
	neo("/var/cache/apt", "Package cache", system);

	return { entries };
}
