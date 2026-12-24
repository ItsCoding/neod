import { randomBytes } from "node:crypto";
import {
	type RemoteConn,
	RemoteError,
	type RemoteFacts,
	type RemoteHostKey,
	type RemoteProject,
	type RemoteServerDriver,
	type RemoteStandalone,
	resolveCoolifyFolders,
} from "@neo/host";
import {
	type AttentionItem,
	COOLIFY_DEPLOY_DIR,
	containerConfigOf,
	containerItemLabel,
	containerTitle,
	coolifyFolderCandidates,
	MAX_DUMP_CONTAINER_NAME,
	MAX_SERVER_DISKS,
	NeoError,
	projectConfigOf,
	projectItemLabel,
	projectTitle,
	RemoteBackupPath,
	type RemoteContainerView,
	type RemoteProjectView,
	type ScanEntry,
	type ScanFound,
	type ServerAddInput,
	type ServerContainerConfig,
	ServerDisk,
	type ServerFoldersConfig,
	type ServerItemsInput,
	type ServerListing,
	type ServerProjectConfig,
	type ServerPublicKey,
	type ServerRef,
	type ServerScanView,
	type ServerStats,
	type ServerTestResult,
	type ServerView,
	serverItemGroup,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import { type DetectedDatabase, detectDatabases } from "../dumps/detect.js";
import type { ItemStore } from "../items/store.js";
import type { BackupKeys } from "./keys.js";
import type { ScanScheduler } from "./scan.js";
import type { HostKeyRecord, ServerRecord, ServerStore } from "./store.js";
import {
	followContainer,
	liveUnit,
	readMemory,
	refreshUnit,
	remember,
	seedCopied,
	stableName,
	storedUnit,
	writeMemory,
} from "./volumes.js";

// Other servers over SSH (B6): the servers, their keys and what the owner does in the Add a server sheet (test, trust the host key,
// browse folders, find compose projects). The items themselves (folders, projects) are `backup_item` rows with the server's id as
// `ref`; their backup and restore are the jobs of `jobs.ts`.

export const CHANGED_KEY =
	"ssh to the server failed: its host key changed. Compare the new fingerprint with the server's, then replace the stored key if you expected the change";
export const KEY_MOVED = "The host key changed since you looked; test again";
const KEY_PREFERENCE = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"];

/** The offered keys, the strongest first: the one the owner is shown and trusts. */
export function preferred(keys: RemoteHostKey[]): RemoteHostKey[] {
	const rank = (k: RemoteHostKey) => {
		const at = KEY_PREFERENCE.indexOf(k.type);
		return at < 0 ? KEY_PREFERENCE.length : at;
	};
	return [...keys].sort((a, b) => rank(a) - rank(b));
}

const record = (key: RemoteHostKey): HostKeyRecord => ({
	type: key.type,
	fingerprint: key.fingerprint,
	key: key.key,
});

/** One sentence for a failure of ssh, in the words the owner can act on. */
export function failureText(error: unknown, user: string): string {
	if (error instanceof RemoteError) {
		if (error.kind === "host-key-changed") return CHANGED_KEY;
		if (error.kind === "auth")
			return `Permission denied (publickey). Add neod's public key to ~/.ssh/authorized_keys of ${user} on the server, then test again`;
		if (error.kind === "host-key-unknown")
			return "The host key of this server is not trusted yet";
		return error.message;
	}
	if (error instanceof NeoError) return error.message;
	return error instanceof Error ? error.message : "The server did not answer";
}

export interface ServersDeps {
	/** Where what is learned about an item's volumes is kept. */
	db: Db;
	keys: BackupKeys;
	servers: ServerStore;
	items: ItemStore;
	/** The server's side of ssh and rsync; a host without one cannot back up other servers. */
	remote: RemoteServerDriver | undefined;
	clock: () => number;
	/** Whether this host has rsync (the optional installer part). */
	localRsync: () => Promise<boolean>;
	/** Starts the first backup of an item (the Add a server sheet's "Back up now as well"). */
	runItem: (id: string) => Promise<unknown>;
	/** Whether an item has a backup or restore running. */
	busy: (itemId: string) => boolean;
	/** Whether a run of an item started or ended at or after `at`: a look at the server from before it is out of date. */
	ranSince: (itemId: string, at: number) => boolean;
}

const FOLDERS_SUFFIX = "-folders";

export const foldersItemId = (serverId: string): string =>
	`${serverId}${FOLDERS_SUFFIX}`;

/** What a database service of a project looks like to the detection of the local stacks. */
export function databasesIn(project: RemoteProject): DetectedDatabase[] {
	const byService = new Map<string, RemoteProject["containers"][number]>();
	for (const c of project.containers) {
		if (!c.service) continue;
		const known = byService.get(c.service);
		if (!known || (!known.running && c.running)) byService.set(c.service, c);
	}
	return detectDatabases(
		[...byService.entries()].map(([service, c]) => ({
			service,
			container: c.running ? c.id : null,
			image: c.image,
			envKeys: c.envKeys,
			ports: c.ports,
		})),
	);
}

/** The containers Coolify's installer names; its own compose project is called `coolify`. */
const COOLIFY_CONTAINERS: ReadonlySet<string> = new Set([
	"coolify",
	"coolify-db",
	"coolify-redis",
	"coolify-realtime",
]);

/** Coolify's own project: not deployed by Coolify (it has no labels), so it is told by its name and its containers' names. */
export const isCoolifyItself = (p: RemoteProject): boolean =>
	p.project === "coolify" &&
	p.containers.some((c) => c.name !== null && COOLIFY_CONTAINERS.has(c.name));

/** What the panel shows of a scanned project. */
export function viewOf(p: RemoteProject): RemoteProjectView {
	const services = new Map<
		string,
		{ service: string; image: string | null; running: boolean }
	>();
	for (const c of p.containers) {
		if (!c.service) continue;
		const known = services.get(c.service);
		services.set(c.service, {
			service: c.service,
			image: known?.image ?? c.image,
			running: (known?.running ?? false) || c.running,
		});
	}
	return {
		project: p.project as never,
		workingDir: p.workingDir as never,
		services: [...services.values()] as never,
		volumes: p.volumes.map(({ name, mountpoint }) => ({
			name,
			mountpoint,
		})) as never,
		bindMounts: p.bindMounts.map((b) => ({
			source: b.source,
			service: b.service,
		})) as never,
		databases: databasesIn(p).map((db) => ({
			service: db.service,
			engine: db.engine,
		})) as never,
		coolify: p.coolify as never,
		coolifyItself: isCoolifyItself(p),
	};
}

/** A scanned project as the scan stores and lists it. */
export function foundOf(view: RemoteProjectView): ScanFound {
	const { title, subtitle } = projectTitle(view);
	return { kind: "project", name: view.project, title, subtitle };
}

/**
 * The database of a container Compose did not start, by the same detection as a compose service. The dump is named after the
 * container (its `service`), which a service name holds up to 63 characters: a longer name has no dump.
 */
export function databasesOfContainer(c: RemoteStandalone): DetectedDatabase[] {
	if (c.name.length > MAX_DUMP_CONTAINER_NAME) return [];
	return detectDatabases([
		{
			service: c.name,
			container: c.running ? c.id : null,
			image: c.image,
			envKeys: c.envKeys,
			ports: c.ports,
		},
	]);
}

/** What the panel shows of a scanned container. */
export function containerViewOf(c: RemoteStandalone): RemoteContainerView {
	return {
		name: c.name as never,
		image: c.image,
		running: c.running,
		volumes: c.volumes.map(({ name, mountpoint }) => ({
			name,
			mountpoint,
		})) as never,
		bindMounts: c.bindMounts as never,
		databases: databasesOfContainer(c).map((db) => ({
			service: db.service,
			engine: db.engine,
		})) as never,
		coolify: c.coolify as never,
	};
}

/** A scanned container as the scan stores and lists it. */
export function foundOfContainer(view: RemoteContainerView): ScanFound {
	const { title, subtitle } = containerTitle(view);
	return { kind: "container", name: view.name, title, subtitle };
}

/** A look at a server that was just made: its compose projects and/or its other containers (only what was asked for). */
export interface Look {
	projects?: RemoteProject[];
	containers?: RemoteStandalone[];
}

/** What a scan of a saved server saw: its compose projects and its other containers. */
interface ServerLook {
	projects: RemoteProject[];
	containers: RemoteStandalone[];
}

/**
 * "1 container could not be read in full: web-1": the containers docker would not inspect (the scan has only what `docker ps` says
 * of them: no volumes, binds, ports or environment), by name; null when there are none.
 */
function unreadNote(look: ServerLook): string | null {
	const names = [
		...look.projects.flatMap((p) =>
			p.containers
				.filter((c) => c.partial)
				.map((c) => c.name ?? c.id.slice(0, 12)),
		),
		...look.containers.filter((c) => c.partial).map((c) => c.name),
	];
	if (names.length === 0) return null;
	return clip(
		`${names.length === 1 ? "1 container" : `${names.length} containers`} could not be read in full: ${names.join(", ")}`,
		500,
	);
}

/** "3 new projects are", "1 new container is", "2 new projects and containers are": for the daily message. */
export function newThings(fresh: readonly ScanFound[]): string {
	const n = fresh.length;
	const projects = fresh.some((f) => f.kind === "project");
	const containers = fresh.some((f) => f.kind === "container");
	const what =
		projects && containers
			? "projects and containers"
			: containers
				? n === 1
					? "container"
					: "containers"
				: n === 1
					? "project"
					: "projects";
	return `${n} new ${what} ${n === 1 ? "is" : "are"}`;
}

/** A container Coolify deployed again under a new name is the same entry. */
const entryName = (e: ScanEntry): string =>
	e.kind === "container" ? stableName(e.name) : e.name;
const sameEntry = (a: ScanEntry, b: ScanEntry): boolean =>
	a.kind === b.kind && entryName(a) === entryName(b);

const clip = (text: string, max: number): string =>
	text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** `df` of a server is read again after this long, never sooner. */
const STATS_MS = 60_000;
/** Where Docker keeps the named volumes by default. */
const DOCKER_VOLUMES = "/var/lib/docker/volumes";

/** The longest item name the Backups list allows (`BackupItemView.name`). */
const ITEM_NAME_MAX = 200;

export class ServersService {
	/** The scans that are running (one per server): a second request gets the answer of the first. */
	private readonly scanning = new Map<string, Promise<ServerView>>();
	/** The last answer of `df` per server (kept in memory only: a minute old, it is read again). */
	private readonly diskStats = new Map<string, ServerStats>();
	private readonly diskRuns = new Map<string, Promise<ServerStats>>();
	/** The daily scan (the wiring makes it; `start` and `stop` follow the app). */
	scans: ScanScheduler | undefined;

	constructor(private readonly d: ServersDeps) {}

	private need(): RemoteServerDriver {
		if (!this.d.remote)
			throw new NeoError(
				"UNAVAILABLE",
				"Other servers cannot be backed up on this host",
			);
		return this.d.remote;
	}

	// ---- reading ----

	itemsOf(serverId: string): string[] {
		return this.d.items
			.all()
			.filter(
				(r) =>
					(r.kind === "server-folders" ||
						r.kind === "server-project" ||
						r.kind === "server-container") &&
					r.ref === serverId,
			)
			.map((r) => r.id);
	}

	view(record: ServerRecord): ServerView {
		return {
			id: record.id,
			name: record.name,
			address: record.address,
			port: record.port,
			user: record.user,
			hostKey: record.hostKey
				? {
						type: record.hostKey.type,
						fingerprint: record.hostKey.fingerprint as never,
					}
				: null,
			system: record.system,
			rights: record.rights,
			lastTest: record.lastTest,
			items: this.itemsOf(record.id),
			scan: this.scanView(record),
		};
	}

	/** The compose projects and the containers of a server that have an item. */
	private backedUp(serverId: string): {
		projects: Set<string>;
		containers: Set<string>;
	} {
		const names = (kind: "server-project" | "server-container", key: string) =>
			new Set(
				this.d.items
					.byKind(kind)
					.filter((r) => r.ref === serverId)
					.map((r) => (r.config as Record<string, unknown>)[key])
					.filter((p): p is string => typeof p === "string"),
			);
		return {
			projects: names("server-project", "project"),
			containers: new Set(
				[...names("server-container", "container")].map(stableName),
			),
		};
	}

	/** What the last scan found that is not backed up and not ignored, and what is ignored: as things stand now. */
	scanView(record: ServerRecord): ServerScanView | null {
		if (!record.scan) return null;
		const has = this.backedUp(record.id);
		const isBackedUp = (e: ScanEntry) =>
			(e.kind === "project" ? has.projects : has.containers).has(entryName(e));
		const isIgnored = (e: ScanEntry) =>
			record.ignored.some((i) => sameEntry(i, e));
		const found = record.scan.found;
		return {
			at: record.scan.at,
			error: record.scan.error,
			...(record.scan.warning ? { warning: record.scan.warning } : {}),
			new: found.filter((f) => !isBackedUp(f) && !isIgnored(f)).slice(0, 200),
			ignored: record.ignored
				.filter((i) => !isBackedUp(i))
				.map(
					(i) =>
						found.find((f) => sameEntry(f, i)) ?? {
							...i,
							title: i.name,
							subtitle: null,
						},
				)
				.slice(0, 200),
		};
	}

	async list(): Promise<{
		servers: ServerView[];
		localRsync: boolean;
		keyAvailable: boolean;
	}> {
		return {
			servers: this.d.servers.list().map((s) => this.view(s)),
			localRsync: await this.d.localRsync(),
			keyAvailable: this.d.keys.available,
		};
	}

	get(id: string): ServerView {
		return this.view(this.mustGet(id));
	}

	/** The stored server (with its host key), or nothing when it was removed. */
	find(id: string): ServerRecord | undefined {
		return this.d.servers.get(id);
	}

	mustGet(id: string): ServerRecord {
		const found = this.d.servers.get(id);
		if (!found) throw new NeoError("NOT_FOUND", "No such server");
		return found;
	}

	publicKey(): ServerPublicKey {
		if (!this.d.keys.available)
			return {
				available: false,
				publicKey: null,
				fingerprint: null,
				command: null,
			};
		const key = this.d.keys.ensure();
		return {
			available: true,
			publicKey: key.publicKey,
			fingerprint: key.fingerprint,
			// the key line holds only base64 and the key's name, so single quotes are all it needs. `restrict` (OpenSSH 7.2 and later)
			// turns off forwarding, a terminal and the login scripts for this key; commands, which is all neo runs, still work.
			command: `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo 'restrict ${key.publicKey}' >> ~/.ssh/authorized_keys`,
		};
	}

	/** The connection of a saved server (the key opened for this one call). */
	connOf(
		server: Pick<ServerRecord, "address" | "port" | "user" | "hostKey">,
	): RemoteConn {
		return {
			address: server.address,
			port: server.port,
			user: server.user,
			hostKey: server.hostKey?.key ?? null,
			privateKey: this.d.keys.privateKey(),
		};
	}

	// ---- host keys and the test ----

	private async scan(address: string, port: number): Promise<RemoteHostKey[]> {
		return preferred(await this.need().scanHostKeys(address, port));
	}

	/** The key the owner trusted (by fingerprint) among those the server offers now. */
	private async trusted(
		address: string,
		port: number,
		fingerprint: string,
	): Promise<RemoteHostKey> {
		let offered: RemoteHostKey[];
		try {
			offered = await this.scan(address, port);
		} catch (error) {
			throw new NeoError("UNAVAILABLE", failureText(error, ""));
		}
		const key = offered.find((k) => k.fingerprint === fingerprint);
		if (!key) throw new NeoError("CONFLICT", KEY_MOVED);
		return key;
	}

	private target(ref: ServerRef): {
		saved: ServerRecord | undefined;
		address: string;
		port: number;
		user: string;
		trustedFingerprint: string | undefined;
	} {
		if ("id" in ref) {
			const saved = this.mustGet(ref.id);
			return {
				saved,
				address: saved.address,
				port: saved.port,
				user: saved.user,
				trustedFingerprint: undefined,
			};
		}
		return {
			saved: undefined,
			address: ref.address,
			port: ref.port,
			user: ref.user,
			trustedFingerprint: ref.trustedFingerprint,
		};
	}

	/**
	 * The connection a ref stands for, with the one host key ssh may accept. A saved server uses its stored key; a server that is
	 * being added uses the key whose fingerprint the owner confirmed. Throws a `NeoError` when neither is possible.
	 */
	private async connection(ref: ServerRef): Promise<{
		conn: RemoteConn;
		saved: ServerRecord | undefined;
		user: string;
	}> {
		const t = this.target(ref);
		this.d.keys.ensure();
		let hostKey: string | null = null;
		if (t.saved?.hostKey) hostKey = t.saved.hostKey.key;
		else if (t.trustedFingerprint)
			hostKey = (await this.trusted(t.address, t.port, t.trustedFingerprint))
				.key;
		if (!hostKey)
			throw new NeoError(
				"CONFLICT",
				"Test the connection and trust the host key first",
			);
		return {
			conn: {
				address: t.address,
				port: t.port,
				user: t.user,
				hostKey,
				privateKey: this.d.keys.privateKey(),
			},
			saved: t.saved,
			user: t.user,
		};
	}

	/** The test: reachable, host key, key accepted, what the server is and what the user may do. Never throws for a server that says no. */
	private async probe(ref: ServerRef): Promise<ServerTestResult> {
		const remote = this.need();
		this.d.keys.ensure();
		const t = this.target(ref);
		const empty = {
			reachable: false,
			hostKey: null,
			authenticated: null,
			system: null,
			rights: null,
		} as const;
		let offered: RemoteHostKey[];
		try {
			offered = await this.scan(t.address, t.port);
		} catch (error) {
			return { ok: false, ...empty, error: failureText(error, t.user) };
		}
		const first = offered[0] as RemoteHostKey;
		const shown = (
			state: "new" | "trusted" | "changed",
			stored: string | null,
		) => ({
			type: first.type,
			fingerprint: first.fingerprint as never,
			state,
			stored: stored as never,
		});
		let use: RemoteHostKey | undefined;
		if (t.saved?.hostKey) {
			const stored = t.saved.hostKey;
			use = offered.find((k) => k.fingerprint === stored.fingerprint);
			if (!use)
				return {
					ok: false,
					...empty,
					reachable: true,
					hostKey: shown("changed", stored.fingerprint),
					error: CHANGED_KEY,
				};
		} else if (t.trustedFingerprint) {
			use = offered.find((k) => k.fingerprint === t.trustedFingerprint);
			if (!use)
				return {
					ok: false,
					...empty,
					reachable: true,
					hostKey: shown("new", null),
					error: KEY_MOVED,
				};
		} else
			return {
				ok: false,
				...empty,
				reachable: true,
				hostKey: shown("new", null),
				error: null,
			};
		const key = { type: use.type, fingerprint: use.fingerprint as never };
		const base = {
			reachable: true,
			hostKey: { ...key, state: "trusted" as const, stored: null },
		};
		const conn: RemoteConn = {
			address: t.address,
			port: t.port,
			user: t.user,
			hostKey: use.key,
			privateKey: this.d.keys.privateKey(),
		};
		let result: ServerTestResult;
		try {
			const facts = await remote.test(conn);
			const error = facts.rights.rsync
				? null
				: "rsync is not installed on the server; neod needs it to copy files (it is required)";
			result = {
				ok: error === null,
				...base,
				authenticated: true,
				system: facts.system,
				rights: facts.rights,
				error,
			};
		} catch (error) {
			const kind = error instanceof RemoteError ? error.kind : "failed";
			result = {
				ok: false,
				...base,
				reachable: kind !== "unreachable",
				hostKey:
					kind === "unreachable"
						? null
						: kind === "host-key-changed"
							? shown("changed", t.saved?.hostKey?.fingerprint ?? null)
							: base.hostKey,
				authenticated: kind === "auth" ? false : null,
				system: null,
				rights: null,
				error: failureText(error, t.user),
			};
		}
		return result;
	}

	/** The test of a saved server is remembered (what it is, what the user may do, when and how it went). */
	async test(ref: ServerRef): Promise<ServerTestResult> {
		const result = await this.probe(ref);
		if ("id" in ref && this.d.servers.get(ref.id))
			this.d.servers.update(
				ref.id,
				{
					system: result.system,
					rights: result.rights,
					lastTest: { at: this.d.clock(), ok: result.ok, error: result.error },
				},
				this.d.clock(),
			);
		return result;
	}

	/** Stores the host key the owner trusts for a saved server (the first one, or the replacement of a changed one). */
	async trustHostKey(id: string, fingerprint: string): Promise<ServerView> {
		const server = this.mustGet(id);
		const key = await this.trusted(server.address, server.port, fingerprint);
		this.d.servers.update(id, { hostKey: record(key) }, this.d.clock());
		return this.get(id);
	}

	// ---- the disks ----

	/**
	 * The paths whose file systems matter: what the items of the server copy (folders, bind mounts, a project's folder) and, when
	 * any volume is switched on, Docker's volume folder. Nothing in it comes from the server: it is the owner's own configuration.
	 */
	private statsPaths(serverId: string): string[] {
		const out = new Set<string>();
		let volumes = false;
		const unit = (config: Record<string, unknown>) => {
			const vols = config.volumes;
			if (Array.isArray(vols) && vols.some((v) => v?.enabled === true))
				volumes = true;
			const binds = config.bindMounts;
			if (Array.isArray(binds))
				for (const b of binds)
					if (b?.enabled === true && typeof b.source === "string")
						out.add(b.source);
			const dir = config.projectDir as
				| { path?: unknown; enabled?: unknown }
				| null
				| undefined;
			if (dir?.enabled === true && typeof dir.path === "string")
				out.add(dir.path);
		};
		for (const r of this.d.items.all()) {
			if (r.ref !== serverId) continue;
			const config = r.config as Record<string, unknown>;
			if (r.kind === "server-folders" && Array.isArray(config.paths))
				for (const p of config.paths) if (typeof p === "string") out.add(p);
			if (r.kind === "server-project" || r.kind === "server-container")
				unit(config);
		}
		if (volumes) out.add(DOCKER_VOLUMES);
		return [...out].slice(0, 50);
	}

	/**
	 * The disks of a saved server: one read-only `df` over SSH, at most once a minute (also when it failed, and when several ask at
	 * once). A server that cannot be asked says why and keeps the disks it had; nothing here throws for a server that says no.
	 */
	async stats(id: string): Promise<ServerStats> {
		const server = this.mustGet(id);
		const kept = this.diskStats.get(id);
		if (kept && this.d.clock() - kept.at < STATS_MS) return kept;
		const running = this.diskRuns.get(id);
		if (running) return running;
		const run = this.readDisks(server, kept).finally(() =>
			this.diskRuns.delete(id),
		);
		this.diskRuns.set(id, run);
		return run;
	}

	private async readDisks(
		server: ServerRecord,
		before: ServerStats | undefined,
	): Promise<ServerStats> {
		let answer: ServerStats;
		try {
			const { conn } = await this.connection({ id: server.id as never });
			const found = await this.need().disks(
				conn,
				this.statsPaths(server.id),
				AbortSignal.timeout(30_000),
			);
			// what the server printed is checked again here: only numbers and a plain path are passed on
			const disks = found
				.flatMap((d) => {
					const ok = ServerDisk.safeParse(d);
					return ok.success ? [ok.data] : [];
				})
				.slice(0, MAX_SERVER_DISKS);
			answer = { at: this.d.clock(), error: null, disks };
		} catch (cause) {
			answer = {
				at: this.d.clock(),
				error: clip(failureText(cause, server.user), 500),
				disks: before?.disks ?? [],
			};
		}
		// the server may have been removed while it was being asked
		if (this.d.servers.get(server.id)) this.diskStats.set(server.id, answer);
		return answer;
	}

	// ---- browsing ----

	async browse(
		ref: ServerRef,
		path: string | undefined,
	): Promise<ServerListing> {
		const { conn } = await this.connection(ref);
		try {
			return await this.need().browse(
				conn,
				path ?? null,
				AbortSignal.timeout(60_000),
			);
		} catch (error) {
			throw new NeoError("UNAVAILABLE", failureText(error, conn.user));
		}
	}

	/** Asks the server's docker something (the compose projects, the other containers); every failure is a `NeoError`. */
	private async askDocker<T>(
		ref: ServerRef,
		ask: (
			remote: RemoteServerDriver,
			conn: RemoteConn,
			sudo: boolean,
			signal: AbortSignal,
			rights: RemoteFacts["rights"] | null,
		) => Promise<T>,
	): Promise<T> {
		const { conn, saved } = await this.connection(ref);
		const rights = saved?.rights ?? (await this.testRights(conn));
		if (rights && !rights.docker)
			throw new NeoError(
				"CONFLICT",
				"The SSH user cannot use docker on that server (add it to the docker group, or allow passwordless sudo)",
			);
		try {
			return await ask(
				this.need(),
				conn,
				rights?.dockerSudo ?? false,
				AbortSignal.timeout(90_000),
				rights,
			);
		} catch (error) {
			throw new NeoError("UNAVAILABLE", failureText(error, conn.user));
		}
	}

	/** The compose projects, a Coolify app deployed from /artifacts with its own folder as working folder (see `resolveCoolifyFolders`). */
	private remoteProjects(ref: ServerRef): Promise<RemoteProject[]> {
		return this.askDocker(ref, async (remote, conn, sudo, signal, rights) =>
			resolveCoolifyFolders(
				remote,
				conn,
				await remote.projects(conn, sudo, signal),
				// /data/coolify is root only: the folder is looked up as a backup reads it (root, or sudo when the user may), and a
				// folder that is not found only counts as gone when that was possible
				{
					sudo: rights !== null && !rights.root && rights.sudo,
					trusted: rights !== null && (rights.root || rights.sudo),
				},
				signal,
			),
		);
	}

	private remoteContainers(ref: ServerRef): Promise<RemoteStandalone[]> {
		return this.askDocker(ref, (remote, conn, sudo, signal) =>
			remote.standalone(conn, sudo, signal),
		);
	}

	private async testRights(conn: RemoteConn) {
		try {
			return (await this.need().test(conn)).rights;
		} catch {
			return null;
		}
	}

	async projects(ref: ServerRef): Promise<RemoteProjectView[]> {
		return (await this.remoteProjects(ref)).map(viewOf);
	}

	async containers(ref: ServerRef): Promise<RemoteContainerView[]> {
		return (await this.remoteContainers(ref)).map(containerViewOf);
	}

	/**
	 * The databases of a project of a saved server right now, or null when the server cannot be asked. `known` is a look at the
	 * server that was just made: it saves another ssh call per project when many are added together.
	 */
	async databasesOf(
		serverId: string,
		project: string,
		known?: Look | null,
	): Promise<DetectedDatabase[] | null> {
		try {
			const projects =
				known?.projects ??
				(await this.remoteProjects({ id: serverId as never }));
			const found = projects.find((p) => p.project === project);
			return found ? databasesIn(found) : [];
		} catch {
			return null;
		}
	}

	/** The same for a container Compose did not start: its database, named after the container. */
	async databasesOfContainer(
		serverId: string,
		container: string,
		known?: Look | null,
	): Promise<DetectedDatabase[] | null> {
		try {
			const containers =
				known?.containers ??
				(await this.remoteContainers({ id: serverId as never }));
			const found = containers.find((c) => c.name === container);
			return found ? databasesOfContainer(found) : [];
		} catch {
			return null;
		}
	}

	// ---- servers and their items ----

	/** `<server id>-p<8 hex>` for a project, `<server id>-c<8 hex>` for a container. */
	private newItemId(serverId: string, kind: "p" | "c" = "p"): string {
		return `${serverId}-${kind}${randomBytes(4).toString("hex")}`;
	}

	private createFolders(
		server: ServerRecord,
		config: ServerFoldersConfig,
	): string {
		const id = foldersItemId(server.id);
		const existing = this.d.items.get(id);
		const clean: ServerFoldersConfig = {
			paths: [...new Set(config.paths)],
			excludes: [...new Set(config.excludes)],
		};
		if (existing) {
			// what was picked until now is what an item of the release before is taken to hold
			const now = this.d.clock();
			writeMemory(
				this.d.db,
				id,
				seedCopied(readMemory(this.d.db, id), existing.config as object),
				now,
			);
			this.d.items.update(id, { config: clean }, now);
		} else
			this.d.items.insert({
				id,
				kind: "server-folders",
				ref: server.id,
				name: `${server.name} › Folders`,
				config: clean,
				now: this.d.clock(),
			});
		return id;
	}

	/**
	 * The name of a new item: `<server> › <label>`. When another item of the server has that name already (the same app in two Coolify
	 * environments, a project and a container of one name) the new one says what sets it apart: `<server> › <label> (<apart>)`.
	 * Items made before keep their names.
	 */
	private itemName(server: ServerRecord, label: string, apart: string): string {
		const names = new Set(
			this.itemsOf(server.id).map((id) => this.d.items.get(id)?.name),
		);
		// an item's name is at most ITEM_NAME_MAX characters (the Backups list refuses longer ones): the label is shortened, never the suffix
		const base = `${server.name} › ${label}`;
		const plain = clip(base, ITEM_NAME_MAX);
		const suffix = ` (${apart})`;
		const longer = clip(base, ITEM_NAME_MAX - suffix.length) + suffix;
		return names.has(plain) && !names.has(longer) ? longer : plain;
	}

	/**
	 * A project of a server as an item, or the replaced configuration of its item (which keeps its name). `look` is a look at the
	 * server just made: the item of a Coolify project is named `<server> › <resource>`, one of any other `<server> › <project>`.
	 */
	private async createProject(
		server: ServerRecord,
		config: ServerProjectConfig,
		look?: Look | null,
	): Promise<string> {
		const seen = look?.projects?.find((p) => p.project === config.project);
		const same = this.d.items
			.byKind("server-project")
			.find(
				(r) =>
					r.ref === server.id &&
					(r.config as { project?: string }).project === config.project,
			);
		const dumps = await this.normaliseDumps(server, config, [], look);
		const stored = storedUnit({ ...config, dumps });
		if (same) {
			this.d.items.update(same.id, { config: stored }, this.d.clock());
			this.rememberUnit(same.id, seen);
			return same.id;
		}
		const id = this.newItemId(server.id);
		this.d.items.insert({
			id,
			kind: "server-project",
			ref: server.id,
			name: this.itemName(
				server,
				seen ? projectItemLabel(viewOf(seen)) : config.project,
				seen?.coolify?.environment ?? "project",
			),
			config: stored,
			now: this.d.clock(),
		});
		this.rememberUnit(id, seen);
		return id;
	}

	/** Where the volumes of an item are, as the look it was made from shows them; a change of their names is followed with it. */
	private rememberUnit(
		itemId: string,
		seen: RemoteProject | RemoteStandalone | undefined,
	): void {
		if (!seen) return;
		const memory = remember(readMemory(this.d.db, itemId), liveUnit(seen));
		writeMemory(this.d.db, itemId, { ...memory, new: [] }, this.d.clock());
	}

	/**
	 * A container Compose did not start as an item, or the replaced configuration of its item (which keeps its name). The item of a
	 * Coolify container is named `<server> › <resource>`, one of any other `<server> › <container>`.
	 */
	private async createContainer(
		server: ServerRecord,
		config: ServerContainerConfig,
		look?: Look | null,
	): Promise<string> {
		const seen = look?.containers?.find((c) => c.name === config.container);
		const same = this.d.items
			.byKind("server-container")
			.find(
				(r) =>
					r.ref === server.id &&
					stableName((r.config as { container?: string }).container ?? "") ===
						stableName(config.container),
			);
		const dumps = await this.normaliseDumps(server, config, [], look);
		const stored = storedUnit({ ...config, dumps });
		if (same) {
			this.d.items.update(same.id, { config: stored }, this.d.clock());
			this.rememberUnit(same.id, seen);
			return same.id;
		}
		const id = this.newItemId(server.id, "c");
		this.d.items.insert({
			id,
			kind: "server-container",
			ref: server.id,
			name: this.itemName(
				server,
				seen ? containerItemLabel(containerViewOf(seen)) : config.container,
				seen?.coolify?.environment ?? "container",
			),
			config: stored,
			now: this.d.clock(),
		});
		this.rememberUnit(id, seen);
		return id;
	}

	/**
	 * Only databases the server shows can be switched on, with the engine detection found (never the one the request says). The
	 * configuration of a project names its `project`, that of a container its `container` (its database is named after it).
	 */
	async normaliseDumps(
		server: Pick<ServerRecord, "id">,
		config: {
			project?: string | undefined;
			container?: string | undefined;
			dumps?: ServerProjectConfig["dumps"];
		},
		stored: ServerProjectConfig["dumps"] = [],
		look?: Look | null,
	): Promise<NonNullable<ServerProjectConfig["dumps"]>> {
		if (config.dumps === undefined) return stored ?? [];
		const wanted = config.dumps;
		const unit = config.container ?? config.project ?? "";
		const found = wanted.some((d) => d.enabled)
			? config.container !== undefined
				? await this.databasesOfContainer(server.id, config.container, look)
				: await this.databasesOf(server.id, unit, look)
			: null;
		const out: NonNullable<ServerProjectConfig["dumps"]> = [];
		for (const dump of wanted) {
			if (out.some((o) => o.service === dump.service))
				throw new NeoError("INVALID", `${dump.service} is listed twice`);
			const detected = found?.find((f) => f.service === dump.service);
			const before = stored?.find((s) => s.service === dump.service);
			if (dump.enabled && !detected && !before)
				throw new NeoError(
					"INVALID",
					config.container !== undefined
						? `${dump.service} is not a database neod can dump (only a Postgres, MySQL or MariaDB container whose name is up to ${MAX_DUMP_CONTAINER_NAME} characters long, dumped under its own name)`
						: `${dump.service} is not a database neod can dump (Postgres, MySQL and MariaDB services of ${unit})`,
				);
			out.push({
				service: dump.service,
				engine: detected?.engine ?? before?.engine ?? dump.engine,
				enabled: dump.enabled,
				...(before?.lastAt !== undefined ? { lastAt: before.lastAt } : {}),
				...(before?.lastBytes !== undefined
					? { lastBytes: before.lastBytes }
					: {}),
				...(before?.lastError !== undefined
					? { lastError: before.lastError }
					: {}),
			});
		}
		return out;
	}

	async add(
		input: ServerAddInput & {
			projects: ServerProjectConfig[];
			containers?: ServerContainerConfig[] | undefined;
		},
	): Promise<{
		server: ServerView;
		started: string[];
	}> {
		this.need();
		if (this.d.servers.byName(input.name))
			throw new NeoError("CONFLICT", "A server with this name exists already");
		this.d.keys.ensure();
		const key = await this.trusted(
			input.address,
			input.port,
			input.trustedFingerprint,
		);
		const id = this.d.servers.newId();
		this.d.servers.insert({
			id,
			name: input.name,
			address: input.address,
			port: input.port,
			user: input.user,
			hostKey: record(key),
			now: this.d.clock(),
		});
		// what the server is and may do, for the details sheet and the first run; a failure is shown there, not here
		await this.test({ id }).catch(() => undefined);
		const server = this.mustGet(id);
		const made: string[] = [];
		try {
			if (input.folders) made.push(this.createFolders(server, input.folders));
			// one look at both kinds when docker answers: it names the items and is the server's first scan (a look that fails keeps
			// the details at "Not scanned yet", and the daily scan makes the first one)
			const full = server.rights?.docker
				? await this.look(server, { projects: true, containers: true })
				: null;
			await this.createUnits(server, input, made, full);
			if (full?.projects && full.containers)
				this.keepFirstScan(server, input, {
					projects: full.projects,
					containers: full.containers,
				});
		} catch (error) {
			// nothing is half added: the server goes again with what was made of it
			for (const itemId of made) this.d.items.remove(itemId);
			this.d.servers.remove(id);
			throw error;
		}
		const started: string[] = [];
		if (input.backupNow)
			for (const itemId of made)
				try {
					await this.d.runItem(itemId);
					started.push(itemId);
				} catch {
					// an item that cannot start yet (no repository, rsync missing) is told by its own page
				}
		return { server: this.get(id), started };
	}

	async update(input: {
		id: string;
		name?: string | undefined;
		user?: string | undefined;
		address?: string | undefined;
		port?: number | undefined;
		trustedFingerprint?: string | undefined;
	}): Promise<ServerView> {
		const server = this.mustGet(input.id);
		this.busyCheck(server.id);
		const moved =
			(input.address !== undefined && input.address !== server.address) ||
			(input.port !== undefined && input.port !== server.port);
		const address = input.address ?? server.address;
		const port = input.port ?? server.port;
		let hostKey: HostKeyRecord | undefined;
		if (moved) {
			if (!input.trustedFingerprint)
				throw new NeoError(
					"INVALID",
					"A new address needs its host key: test the connection and trust it",
				);
			hostKey = record(
				await this.trusted(address, port, input.trustedFingerprint),
			);
		}
		if (input.name !== undefined && input.name !== server.name) {
			const taken = this.d.servers.byName(input.name);
			if (taken && taken.id !== server.id)
				throw new NeoError(
					"CONFLICT",
					"A server with this name exists already",
				);
		}
		const now = this.d.clock();
		this.d.servers.update(
			server.id,
			{
				...(input.name !== undefined ? { name: input.name } : {}),
				...(input.user !== undefined ? { user: input.user } : {}),
				...(moved ? { address, port, hostKey: hostKey ?? null } : {}),
				// what was learned about the old place does not describe the new one
				...(moved || input.user !== undefined
					? { system: null, rights: null, lastTest: null, scan: null }
					: {}),
				// the same name may be another machine at another address
				...(moved ? { ignored: [] } : {}),
			},
			now,
		);
		if (input.name !== undefined && input.name !== server.name)
			for (const itemId of this.itemsOf(server.id)) {
				const row = this.d.items.get(itemId);
				if (!row) continue;
				// what stands after the server's name stays: "Folders", the project or, for a Coolify project, the app's name
				const prefix = `${server.name} › `;
				const label = row.name.startsWith(prefix)
					? row.name.slice(prefix.length)
					: row.kind === "server-folders"
						? "Folders"
						: ((row.config as { project?: string; container?: string })
								.project ??
								(row.config as { container?: string }).container) ||
							"";
				this.d.items.update(
					itemId,
					{ name: clip(`${input.name} › ${label}`, ITEM_NAME_MAX) },
					now,
				);
			}
		return this.get(server.id);
	}

	async addItems(
		input: ServerItemsInput & {
			projects: ServerProjectConfig[];
			containers?: ServerContainerConfig[] | undefined;
		},
	): Promise<{ server: ServerView; started: string[] }> {
		const server = this.mustGet(input.id);
		const made: string[] = [];
		if (input.folders) made.push(this.createFolders(server, input.folders));
		await this.createUnits(server, input, made);
		return {
			server: this.get(server.id),
			started: await this.start(made, input),
		};
	}

	/** The items of the projects and containers a request names; one look at the server serves them all (ids go to `made` as they are made). */
	private async createUnits(
		server: ServerRecord,
		input: {
			projects: ServerProjectConfig[];
			containers?: ServerContainerConfig[] | undefined;
		},
		made: string[],
		given?: Look | null,
	): Promise<void> {
		const containers = input.containers ?? [];
		const look =
			given ??
			(await this.look(server, {
				projects: input.projects.length > 0,
				containers: containers.length > 0,
			}));
		for (const project of input.projects)
			made.push(await this.createProject(server, project, look));
		for (const container of containers)
			made.push(await this.createContainer(server, container, look));
	}

	/**
	 * A look at the server's compose projects and/or other containers (only what is asked for) for names and databases; null when
	 * nothing is asked or the server cannot be asked (the items are named by their project or container then).
	 */
	private async look(
		server: ServerRecord,
		need: { projects: boolean; containers: boolean },
	): Promise<Look | null> {
		if (!need.projects && !need.containers) return null;
		try {
			const ref = { id: server.id };
			const [projects, containers] = await Promise.all([
				need.projects ? this.remoteProjects(ref) : undefined,
				need.containers ? this.remoteContainers(ref) : undefined,
			]);
			return {
				...(projects ? { projects } : {}),
				...(containers ? { containers } : {}),
			};
		} catch {
			return null;
		}
	}

	/**
	 * The look made while a server is added is its first scan, so the details never say "Not scanned yet" right after adding. What the
	 * owner did not tick goes on the ignored list (visible and undoable in the details), so no "new" message appears at once.
	 */
	private keepFirstScan(
		server: ServerRecord,
		input: {
			projects: ServerProjectConfig[];
			containers?: ServerContainerConfig[] | undefined;
		},
		seen: ServerLook,
	): void {
		const left: ScanEntry[] = [
			...seen.projects
				.filter((p) => !input.projects.some((x) => x.project === p.project))
				.map((p) => ({ kind: "project" as const, name: p.project as never })),
			...seen.containers
				.filter(
					(c) => !(input.containers ?? []).some((x) => x.container === c.name),
				)
				.map((c) => ({ kind: "container" as const, name: c.name as never })),
		];
		this.keepScan(server, seen, null);
		if (left.length > 0)
			this.d.servers.update(
				server.id,
				{ ignored: left.slice(-500) },
				this.d.clock(),
			);
	}

	/** The first backup of the items that were made, when it was asked for; one that cannot start yet is told by its own page. */
	private async start(
		made: string[],
		input: { backupNow?: boolean | undefined },
	): Promise<string[]> {
		const started: string[] = [];
		if (input.backupNow)
			for (const itemId of made)
				try {
					await this.d.runItem(itemId);
					started.push(itemId);
				} catch {}
		return started;
	}

	// ---- the scan: what is on a server that is not backed up ----

	/**
	 * Looks at a saved server and keeps what it found (names only) for the list of new things and the daily message. A server that
	 * cannot be asked keeps the list of the scan before, with the reason. Never throws for a server that says no.
	 */
	rescan(id: string): Promise<ServerView> {
		const running = this.scanning.get(id);
		if (running) return running;
		const run = this.scanOnce(id).finally(() => this.scanning.delete(id));
		this.scanning.set(id, run);
		return run;
	}

	private async scanOnce(id: string): Promise<ServerView> {
		const server = this.mustGet(id);
		let seen: ServerLook | null = null;
		let error: string | null = null;
		const lookedAt = this.d.clock();
		try {
			seen = await this.lookAll(server);
		} catch (cause) {
			error = clip(failureText(cause, server.user), 500);
		}
		if (seen) {
			this.repointDeployFolders(server, seen.projects);
			this.refreshItems(server, seen, lookedAt);
		}
		this.keepScan(server, seen, error);
		// the server answered: its disks are read with the scan (never more than once a minute, and never a reason to fail)
		if (error === null) await this.stats(id).catch(() => undefined);
		return this.get(id);
	}

	/**
	 * The items that earlier scans saved with Coolify's deployment folder (`/artifacts/<id>`, gone after the deploy) as project folder
	 * get the app's own folder, or none when the server has none. Only that exact folder of an app Coolify deployed is touched: any
	 * other folder is the owner's choice, and a switch the owner turned off stays off. An app whose folder the scan could not look
	 * up (the server did not answer the check) keeps what it has.
	 */
	private repointDeployFolders(
		server: ServerRecord,
		projects: readonly RemoteProject[],
	): void {
		const now = this.d.clock();
		for (const row of this.d.items.byKind("server-project")) {
			if (row.ref !== server.id) continue;
			const config = row.config as Partial<ServerProjectConfig>;
			const dir = config.projectDir;
			// the owner's own folder is never touched
			if (dir && !COOLIFY_DEPLOY_DIR.test(dir.path)) continue;
			const seen = projects.find((p) => p.project === config.project);
			if (!seen?.coolify) continue;
			// not looked up (the check could not tell): what is saved stays
			if (seen.workingDir !== null && COOLIFY_DEPLOY_DIR.test(seen.workingDir))
				continue;
			const own = RemoteBackupPath.safeParse(seen.workingDir);
			if (!dir) {
				// no folder (the check could not see it, or it was not there): every scan looks again, so that a later fix of the
				// rights puts the app's own folder in. Only Coolify's own folder of the app is put in, switched on.
				if (
					!own.success ||
					!coolifyFolderCandidates(seen.project).includes(own.data)
				)
					continue;
				this.d.items.update(
					row.id,
					{
						config: {
							...config,
							projectDir: { path: own.data, enabled: true },
						},
					},
					now,
				);
				continue;
			}
			this.d.items.update(
				row.id,
				{
					config: {
						...config,
						projectDir: own.success
							? { path: own.data, enabled: dir.enabled }
							: null,
					},
				},
				now,
			);
		}
	}

	/**
	 * Brings the items of a server up to what a scan saw: volumes and containers that have new names since a redeploy, and volumes
	 * and bind mounts an app got since. An app docker could not read in full, or that is not there, keeps what it has; so does an
	 * item with a backup or restore running (the backup does this itself), or one that ran since the look, which is older then.
	 */
	private refreshItems(
		server: ServerRecord,
		seen: ServerLook,
		lookedAt: number,
	): void {
		for (const itemId of this.itemsOf(server.id)) {
			const row = this.d.items.get(itemId);
			if (
				!row ||
				row.kind === "server-folders" ||
				this.d.busy(itemId) ||
				this.d.ranSince(itemId, lookedAt)
			)
				continue;
			const config = row.config as { project?: string; container?: string };
			const found =
				row.kind === "server-project"
					? seen.projects.find((p) => p.project === config.project)
					: followContainer(seen.containers, config.container ?? "").found;
			if (!found) continue;
			const partial =
				"containers" in found
					? found.containers.some((c) => c.partial)
					: found.partial;
			if (!partial) refreshUnit(this.d.db, itemId, found, this.d.clock());
		}
	}

	/** The compose projects and the other containers of a saved server; throws when either cannot be read. */
	private async lookAll(server: ServerRecord): Promise<ServerLook> {
		const ref = { id: server.id };
		const projects = await this.remoteProjects(ref);
		const containers = await this.remoteContainers(ref);
		return { projects, containers };
	}

	/** Keeps what was found (the entries of both kinds); a failure keeps the list of the scan before and records the reason. */
	private keepScan(
		server: ServerRecord,
		seen: ServerLook | null,
		error: string | null,
	): void {
		// the server may have been removed while it was being asked
		const current = this.d.servers.get(server.id);
		if (!current) return;
		const now = this.d.clock();
		this.d.servers.update(
			server.id,
			{
				scan: {
					at: now,
					error,
					// a scan that failed keeps the note of the one before, as it keeps its list
					warning: seen ? unreadNote(seen) : (current.scan?.warning ?? null),
					found: seen
						? [
								...seen.projects.map((p) => foundOf(viewOf(p))),
								...seen.containers.map((c) =>
									foundOfContainer(containerViewOf(c)),
								),
							].slice(0, 500)
						: (current.scan?.found ?? []),
				},
			},
			now,
		);
	}

	/** Whether any backup or restore of a server's items is running. */
	busyServer(serverId: string): boolean {
		return this.itemsOf(serverId).some((id) => this.d.busy(id));
	}

	/** Puts a found thing on the ignored list, or takes it off again. */
	ignore(id: string, entry: ScanEntry, ignore: boolean): ServerView {
		const server = this.mustGet(id);
		const rest = server.ignored.filter((i) => !sameEntry(i, entry));
		this.d.servers.update(
			id,
			{ ignored: ignore ? [...rest, entry].slice(-500) : rest },
			this.d.clock(),
		);
		return this.get(id);
	}

	/**
	 * Backs up what the server has now that is not backed up yet, everything ticked as the Add a server sheet does (volumes, binds,
	 * the project's folder, the databases found with their dumps), with the server's default schedule. `names` picks some of it;
	 * without it every project that is neither backed up nor ignored is made. Asks the server again: nothing is made from the
	 * list that was stored.
	 */
	async backUpFound(input: {
		id: string;
		names?: ScanEntry[] | undefined;
		backupNow?: boolean | undefined;
	}): Promise<{ server: ServerView; started: string[]; made: string[] }> {
		const server = this.mustGet(input.id);
		const seen = await this.lookAll(server);
		const { projects, containers } = seen;
		const has = this.backedUp(server.id);
		const named = (entry: ScanEntry) =>
			input.names?.some((n) => sameEntry(n, entry)) ?? true;
		// a thing that has an item is never made again: its item keeps its settings (commands, stop, unticked volumes)
		const free = (entry: ScanEntry) =>
			!(entry.kind === "project" ? has.projects : has.containers).has(
				entryName(entry),
			);
		const picked = (entry: ScanEntry) =>
			named(entry) &&
			free(entry) &&
			(input.names !== undefined ||
				!server.ignored.some((i) => sameEntry(i, entry)));
		const pickedProjects = projects.filter((p) =>
			picked({ kind: "project", name: p.project as never }),
		);
		const pickedContainers = containers.filter((c) =>
			picked({ kind: "container", name: c.name as never }),
		);
		// what docker would not inspect is known by name only: an item made from it would look backed up without its volumes
		const unread = [
			...pickedProjects
				.filter((p) => p.containers.some((c) => c.partial))
				.map((p) => p.project),
			...pickedContainers.filter((c) => c.partial).map((c) => c.name),
		];
		if (input.names && unread.length > 0)
			throw new NeoError(
				"CONFLICT",
				`Docker on the server could not read ${unread.join(", ")} in full, so it cannot be added now`,
			);
		const wantedProjects = pickedProjects.filter(
			(p) => !p.containers.some((c) => c.partial),
		);
		const wantedContainers = pickedContainers.filter((c) => !c.partial);
		if (
			input.names &&
			!projects.some((p) =>
				named({ kind: "project", name: p.project as never }),
			) &&
			!containers.some((c) =>
				named({ kind: "container", name: c.name as never }),
			)
		)
			throw new NeoError("NOT_FOUND", "That is not on the server any more");
		const made: string[] = [];
		const look: Look = { projects, containers };
		for (const p of wantedProjects)
			made.push(
				await this.createProject(server, projectConfigOf(viewOf(p)), look),
			);
		for (const c of wantedContainers)
			made.push(
				await this.createContainer(
					server,
					containerConfigOf(containerViewOf(c)),
					look,
				),
			);
		this.keepScan(server, seen, null);
		return {
			server: this.get(server.id),
			started: await this.start(made, input),
			made,
		};
	}

	/** The daily message: servers with things found that are not backed up and not ignored. */
	attention(): AttentionItem[] {
		const out: AttentionItem[] = [];
		for (const server of this.d.servers.list()) {
			const fresh = this.scanView(server)?.new ?? [];
			if (fresh.length === 0) continue;
			out.push({
				id: `server-scan:${server.id}`,
				level: "warn",
				title: clip(`${server.name}: ${newThings(fresh)} not backed up`, 300),
				detail: clip(
					`${fresh.map((f) => f.title).join(", ")}. Open the server to back them up or ignore them.`,
					500,
				),
				href: `/backups/server/${server.id}`,
			});
		}
		return out;
	}

	private busyCheck(serverId: string) {
		for (const id of this.itemsOf(serverId))
			if (this.d.busy(id))
				throw new NeoError(
					"CONFLICT",
					"busy: a backup or restore of this server is running",
				);
	}

	/**
	 * Takes a server away: the typed name is the safeguard. Its items are switched off and stay with their backups (the backups are kept
	 * until the owner deletes the item: `driver.remove` forgets them); the stored host key goes with the server's row. neo's key stays: it belongs to all servers.
	 */
	remove(id: string, confirm: string): void {
		const server = this.mustGet(id);
		if (confirm !== server.name)
			throw new NeoError("INVALID", "Type the name of the server to remove it");
		this.busyCheck(id);
		const now = this.d.clock();
		for (const itemId of this.itemsOf(id))
			this.d.items.update(itemId, { enabled: false }, now);
		this.d.servers.remove(id);
		this.diskStats.delete(id);
	}

	/** The group of a server's items in the item list. */
	groupOf(serverId: string): string {
		return serverItemGroup(serverId);
	}
}
