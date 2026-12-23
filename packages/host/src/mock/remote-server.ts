import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fingerprintOfBlob, parseHostKey } from "../remote/ssh.js";
import {
	type RemoteConn,
	type RemoteDisk,
	RemoteError,
	type RemoteExecOptions,
	type RemoteExecResult,
	type RemoteFacts,
	type RemoteHostKey,
	type RemoteListing,
	type RemoteProject,
	type RemoteServerDriver,
	type RemoteStandalone,
} from "../remote/types.js";

// A fake server for the mock host (NEO_HOST=mock) and the unit tests: its file system is a temporary folder (`root`), its host key
// comes from its address, and it has one compose project (`authentik`, with a Postgres service). The same interface as the real
// driver; nothing is started and nothing leaves the machine.

export interface MockRemoteOptions {
	/** The folder that stands for the server's `/` (made in the temp dir when left out). */
	root?: string;
	/** The login fails with `Permission denied (publickey)`. */
	failAuth?: boolean;
	/** Coolify and one app it deployed run on the server (default true). */
	coolify?: boolean;
}

export interface MockRemote extends RemoteServerDriver {
	/** The server's file system. */
	readonly root: string;
	/** Fails the login of every test (the "add the key on the server" screen). */
	failAuth: boolean;
	/** What the test reports about the server; tests change it (no rsync, no docker, no sudo). */
	facts: RemoteFacts;
	/** The commands that ran (before / after commands). */
	commands: { line: string; code: number }[];
	/** The compose calls, in order. */
	composeCalls: {
		project: string;
		action: "stop" | "start";
		sudo: boolean;
		services?: string[];
	}[];
	/** The pulls and pushes, in order. */
	transfers: {
		kind: "pull" | "push";
		paths: string[];
		elevate: boolean;
		excludes: string[];
	}[];
	/** The dry runs of pulls (size estimates), in order; they are not transfers. */
	dryRuns: { paths: string[]; excludes: string[] }[];
	/** When set, a dry run reports this many bytes instead of the real size (a test of "the disk is too small"). */
	fakeBytes: number | null;
	/** Moves aside, in order. */
	moves: { from: string; to: string; sudo: boolean }[];
	/** Everything that was asked of the server with the key material (a test checks that no secret is elsewhere). */
	connections: RemoteConn[];
	/** The host key the server offers now; another one after `rotateHostKey`. */
	rotateHostKey(address: string): void;
	/** The containers of the server's compose projects. */
	containers(): {
		id: string;
		project: string;
		service: string;
		image: string;
		running: boolean;
	}[];
	/** The dump scripts: set to the same fake databases the local mock uses. */
	execStream:
		| ((spec: {
				container: string;
				argv: string[];
				stdin?: NodeJS.ReadableStream;
				stdout?: NodeJS.WritableStream;
				signal?: AbortSignal;
				stderrMaxBytes?: number;
		  }) => Promise<{ code: number | null; stderr: string }>)
		| null;
	/** A before / after command that contains this text fails. */
	failCommandsContaining: string | null;
	/** The server runs Coolify and an app it deployed (Coolify's labels on its containers). On by default. */
	coolify: boolean;
	/** The compose label `working_dir` of the Coolify app's containers: its own folder by default, a test sets Coolify's deployment folder (`/artifacts/<id>`, which is not on the server). */
	coolifyWorkingDir: string;
	/** The calls of `directories`, in order. */
	directoryCalls: { paths: string[]; sudo: boolean }[];
	/** `directories` sees nothing unless it runs as root (`sudo`, or the root user): as /data/coolify (0700) on a Coolify server. */
	rootOnlyData: boolean;
	/** The calls that stopped or started a container that Compose did not start, in order. */
	containerCalls: { name: string; action: "stop" | "start"; sudo: boolean }[];
	/** Containers that are not on the server any more (removed or renamed): they are not listed and cannot be stopped or started. */
	goneContainers: Set<string>;
	/** Containers that docker on the server would not inspect: they are listed marked `partial` (no volumes, binds, ports or environment). */
	unreadContainers: Set<string>;
	/** The containers Compose did not start, as the fake databases need them (id, image, running). */
	standaloneContainers(): {
		id: string;
		name: string;
		image: string;
		running: boolean;
	}[];
	/** Sets whether a container runs, as if the owner had stopped or started it by hand (not a call of neo: nothing is recorded). */
	setRunning(name: string, running: boolean): void;
	/** Fails the next scans of the other containers (`standalone`) with this text, until it is set to null. */
	failStandalone: string | null;
	/** Fails the next scans of the compose projects (`projects`) with this text, until it is set to null. */
	failProjects: string | null;
	/** The file systems the server answers `disks` with (one `/` by default); a test may change them. */
	diskList: RemoteDisk[];
	/** Fails the next `disks` calls with this text, until it is set to null. */
	failDisks: string | null;
	/** The paths of each `disks` call, in order. */
	diskCalls: string[][];
}

const sshString = (data: Buffer | string): Buffer => {
	const body = typeof data === "string" ? Buffer.from(data) : data;
	const len = Buffer.alloc(4);
	len.writeUInt32BE(body.length);
	return Buffer.concat([len, body]);
};

export function keyOf(address: string, generation: number): RemoteHostKey {
	const raw = createHash("sha256").update(`${address}#${generation}`).digest();
	const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(raw)]);
	return {
		type: "ssh-ed25519",
		key: `ssh-ed25519 ${blob.toString("base64")}`,
		fingerprint: fingerprintOfBlob(blob),
	};
}

const PROJECT = "authentik";
const PROJECT_DIR = "/opt/authentik";
const VOLUME = "authentik_db";
const VOLUME_PATH = `/var/lib/docker/volumes/${VOLUME}/_data`;
const BIND = "/srv/media";

// What Coolify deployed on the fake server: an app (its names are in the labels, the compose project is an id) and Coolify itself.
const COOLIFY_PROJECT = "m7x2r5vbt9d3f6h1j4n8p0qz";
const COOLIFY_DIR = `/data/coolify/applications/${COOLIFY_PROJECT}`;
const COOLIFY_VOLUME = `${COOLIFY_PROJECT}_data`;
const COOLIFY_VOLUME_PATH = `/var/lib/docker/volumes/${COOLIFY_VOLUME}/_data`;
const COOLIFY_SOURCE_DIR = "/data/coolify/source";
const COOLIFY_ITSELF = [
	"coolify",
	"coolify-db",
	"coolify-redis",
	"coolify-realtime",
] as const;

// Containers the fake server runs with `docker run` (no compose project): a media server, a Postgres and, with Coolify, a database
// that Coolify deployed (named by an id, its names in the labels).
const PLEX = "plex";
const PLEX_VOLUME = "plex_config";
const PLEX_VOLUME_PATH = `/var/lib/docker/volumes/${PLEX_VOLUME}/_data`;
const NOTES_DB = "notes-db";
const NOTES_VOLUME = "notes_pg";
const NOTES_VOLUME_PATH = `/var/lib/docker/volumes/${NOTES_VOLUME}/_data`;
const COOLIFY_DB = "w6d3k9y2t5r8b1n4c7m0zxhq";
const COOLIFY_DB_VOLUME = `${COOLIFY_DB}_data`;
const COOLIFY_DB_VOLUME_PATH = `/var/lib/docker/volumes/${COOLIFY_DB_VOLUME}/_data`;

function write(root: string, path: string, text: string): void {
	const file = join(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
}

function seed(root: string, user: string): void {
	const home = `/home/${user}`;
	write(root, `${home}/documents/notes.txt`, "notes\n");
	write(root, `${home}/photos/cat.txt`, "cat\n");
	mkdirSync(join(root, home, ".config"), { recursive: true });
	write(root, "/data/coolify/config.json", '{"mock":true}\n');
	write(root, "/etc/caddy/Caddyfile", "example.org\n");
	write(root, `${PROJECT_DIR}/compose.yaml`, "services: {}\n");
	write(root, `${VOLUME_PATH}/PG_VERSION`, "16\n");
	write(root, `${BIND}/readme.txt`, "media\n");
	write(root, `${COOLIFY_DIR}/docker-compose.yaml`, "services: {}\n");
	write(root, `${COOLIFY_VOLUME_PATH}/index.html`, "<p>blog</p>\n");
	write(root, `${COOLIFY_SOURCE_DIR}/docker-compose.yml`, "services: {}\n");
	write(root, `${PLEX_VOLUME_PATH}/Preferences.xml`, "<Preferences/>\n");
	write(root, `${NOTES_VOLUME_PATH}/PG_VERSION`, "16\n");
	write(root, `${COOLIFY_DB_VOLUME_PATH}/PG_VERSION`, "16\n");
	mkdirSync(join(root, "/root"), { recursive: true });
}

const UNREADABLE = new Set(["/root", "/lost+found"]);

/** A tiny matcher for rsync exclude patterns: `*` and `?` wildcards, matched against a name or the path below the pulled folder. */
function excluded(patterns: readonly string[], relative: string): boolean {
	const name = basename(relative);
	return patterns.some((p) => {
		const re = new RegExp(
			`^${p
				.replace(/[.+^${}()|[\]\\]/g, "\\$&")
				.replace(/\*/g, ".*")
				.replace(/\?/g, ".")}$`,
		);
		return re.test(name) || re.test(relative) || re.test(`/${relative}`);
	});
}

function copyFiltered(
	from: string,
	to: string,
	relative: string,
	excludes: readonly string[],
): void {
	const info = statSync(from);
	if (info.isDirectory()) {
		mkdirSync(to, { recursive: true });
		for (const entry of readdirSync(from)) {
			const child = `${relative}/${entry}`;
			if (excluded(excludes, child)) continue;
			copyFiltered(join(from, entry), join(to, entry), child, excludes);
		}
		return;
	}
	mkdirSync(dirname(to), { recursive: true });
	cpSync(from, to);
}

/** The bytes of what `copyFiltered` would copy. */
function sizeFiltered(
	from: string,
	relative: string,
	excludes: readonly string[],
): number {
	const info = statSync(from);
	if (!info.isDirectory()) return info.size;
	let total = 0;
	for (const entry of readdirSync(from)) {
		const child = `${relative}/${entry}`;
		if (excluded(excludes, child)) continue;
		total += sizeFiltered(join(from, entry), child, excludes);
	}
	return total;
}

export function createMockRemote(options: MockRemoteOptions = {}): MockRemote {
	// the folder is made when the fake server is first used: a host that never sees a server leaves nothing behind
	let made: string | undefined = options.root;
	const rootOf = () => {
		made ??= mkdtempSync(join(tmpdir(), "neo-mock-remote-"));
		return made;
	};
	const seeded = new Set<string>();
	const generations = new Map<string, number>();
	const running = new Map<string, boolean>([
		["authentik-db", true],
		["authentik-server", true],
		[PLEX, true],
		[NOTES_DB, true],
		[COOLIFY_DB, true],
	]);
	const standaloneList = (): RemoteStandalone[] => {
		const all: RemoteStandalone[] = [
			{
				id: "mockplex0001",
				name: PLEX,
				image: "lscr.io/linuxserver/plex:latest",
				running: running.get(PLEX) === true,
				ports: ["32400/tcp"],
				envKeys: ["PATH", "PUID", "PGID"],
				volumes: [{ name: PLEX_VOLUME, mountpoint: PLEX_VOLUME_PATH }],
				bindMounts: [{ source: BIND }],
				coolify: null,
			},
			{
				id: "mocknotes0001",
				name: NOTES_DB,
				image: "postgres:16",
				running: running.get(NOTES_DB) === true,
				ports: ["5432/tcp"],
				envKeys: ["PATH", "POSTGRES_PASSWORD"],
				volumes: [{ name: NOTES_VOLUME, mountpoint: NOTES_VOLUME_PATH }],
				bindMounts: [],
				coolify: null,
			},
			...(self.coolify
				? [
						{
							id: "mockcooldb001",
							name: COOLIFY_DB,
							image: "postgres:16-alpine",
							running: running.get(COOLIFY_DB) === true,
							ports: ["5432/tcp"],
							envKeys: ["PATH", "POSTGRES_PASSWORD"],
							volumes: [
								{ name: COOLIFY_DB_VOLUME, mountpoint: COOLIFY_DB_VOLUME_PATH },
							],
							bindMounts: [],
							coolify: {
								resource: "analytics-db",
								project: "home",
								environment: "production",
							},
						},
					]
				: []),
		];
		return all
			.filter((c) => !self.goneContainers.has(c.name))
			.map((c) =>
				self.unreadContainers.has(c.name)
					? {
							...c,
							ports: [],
							envKeys: [],
							volumes: [],
							bindMounts: [],
							partial: true as const,
						}
					: c,
			)
			.sort((a, b) => a.name.localeCompare(b.name));
	};
	const at = (path: string) => join(rootOf(), path);
	const ensure = (user: string) => {
		if (seeded.has(user)) return;
		seeded.add(user);
		if (!existsSync(at("/data"))) seed(rootOf(), user);
		else mkdirSync(at(`/home/${user}`), { recursive: true });
	};

	const gate = (conn: RemoteConn) => {
		self.connections.push(conn);
		if (!conn.hostKey)
			throw new RemoteError(
				"host-key-unknown",
				"the host key of this server is not trusted yet",
			);
		const offered = keyOf(conn.address, generations.get(conn.address) ?? 0);
		if (parseHostKey(conn.hostKey)?.fingerprint !== offered.fingerprint)
			throw new RemoteError("host-key-changed", "its host key changed");
		if (
			self.failAuth ||
			conn.address.includes("down") ||
			conn.address.includes("denied")
		)
			throw new RemoteError("auth", "Permission denied (publickey)");
		ensure(conn.user);
	};

	const self: MockRemote = {
		get root() {
			return rootOf();
		},
		failAuth: options.failAuth ?? false,
		facts: {
			system: "Debian GNU/Linux 12 (bookworm)",
			rights: {
				rsync: true,
				docker: true,
				dockerSudo: false,
				root: false,
				sudo: true,
			},
		},
		commands: [],
		composeCalls: [],
		transfers: [],
		dryRuns: [],
		fakeBytes: null,
		moves: [],
		connections: [],
		execStream: null,
		failCommandsContaining: null,
		coolify: options.coolify ?? true,
		coolifyWorkingDir: COOLIFY_DIR,
		directoryCalls: [],
		rootOnlyData: false,
		failProjects: null,
		failStandalone: null,
		unreadContainers: new Set<string>(),
		diskList: [
			{
				mount: "/",
				totalBytes: 500_000_000_000,
				usedBytes: 180_000_000_000,
				freeBytes: 320_000_000_000,
			},
		],
		failDisks: null,
		diskCalls: [],
		containerCalls: [],
		goneContainers: new Set<string>(),

		setRunning(name, value) {
			running.set(name, value);
		},

		standaloneContainers() {
			return standaloneList().map((c) => ({
				id: c.id,
				name: c.name,
				image: c.image ?? "",
				running: c.running,
			}));
		},

		rotateHostKey(address) {
			generations.set(address, (generations.get(address) ?? 0) + 1);
		},

		containers() {
			return [
				{
					id: "mockdb000001",
					project: PROJECT,
					service: "db",
					image: "postgres:16-alpine",
					name: "authentik-db",
				},
				{
					id: "mocksrv00001",
					project: PROJECT,
					service: "server",
					image: "ghcr.io/example/app:1",
					name: "authentik-server",
				},
			].map(({ name, ...c }) => ({
				...c,
				running: running.get(name) === true,
			}));
		},

		async localRsync() {
			return true;
		},

		async scanHostKeys(address) {
			if (address.includes("unreachable"))
				throw new RemoteError(
					"unreachable",
					`${address} did not offer an ssh host key on port 22`,
				);
			return [keyOf(address, generations.get(address) ?? 0)];
		},

		async test(conn) {
			gate(conn);
			return {
				system: self.facts.system,
				rights: {
					...self.facts.rights,
					root: self.facts.rights.root || conn.user === "root",
				},
			};
		},

		async browse(conn, path): Promise<RemoteListing> {
			gate(conn);
			const target = path ?? `/home/${conn.user}`;
			const dir = at(target);
			if (!existsSync(dir) || !statSync(dir).isDirectory())
				throw new RemoteError("failed", `${target} cannot be opened`);
			const base = target === "/" ? "" : target;
			const folders = readdirSync(dir, { withFileTypes: true })
				.filter((e) => e.isDirectory())
				.map((e) => ({
					name: e.name,
					path: `${base}/${e.name}`,
					readable: !UNREADABLE.has(`${base}/${e.name}`),
				}))
				.sort((a, b) => a.name.localeCompare(b.name));
			return {
				path: target,
				parent: target === "/" ? null : dirname(target),
				folders,
				truncated: false,
			};
		},

		async disks(conn, paths): Promise<RemoteDisk[]> {
			gate(conn);
			self.diskCalls.push([...paths]);
			if (self.failDisks) throw new RemoteError("failed", self.failDisks);
			return self.diskList.map((d) => ({ ...d }));
		},

		async directories(conn, paths, sudo): Promise<string[]> {
			gate(conn);
			self.directoryCalls.push({ paths: [...paths], sudo });
			// /data/coolify is root only on a real Coolify server: nothing there is seen without root
			if (
				self.rootOnlyData &&
				!sudo &&
				conn.user !== "root" &&
				!self.facts.rights.root
			)
				return [];
			return paths.filter((p) => {
				const dir = at(p);
				return existsSync(dir) && statSync(dir).isDirectory();
			});
		},

		async projects(conn): Promise<RemoteProject[]> {
			gate(conn);
			if (self.failProjects) throw new RemoteError("failed", self.failProjects);
			const coolify: RemoteProject[] = self.coolify
				? [
						{
							project: COOLIFY_PROJECT,
							workingDir: self.coolifyWorkingDir,
							containers: [
								{
									id: "mockcool0001",
									name: `${COOLIFY_PROJECT}-070000000001`,
									service: "web",
									image: "nginx:1.27-alpine",
									running: true,
									ports: ["80/tcp"],
									envKeys: ["PATH"],
								},
							],
							volumes: [
								{ name: COOLIFY_VOLUME, mountpoint: COOLIFY_VOLUME_PATH },
							],
							bindMounts: [],
							coolify: {
								resource: "blog",
								project: "home",
								environment: "production",
							},
						},
						{
							project: "coolify",
							workingDir: COOLIFY_SOURCE_DIR,
							containers: COOLIFY_ITSELF.map((name, i) => ({
								id: `mockcoolself${i}`,
								name,
								service: name === "coolify" ? "coolify" : name.slice(8),
								image: "ghcr.io/coollabsio/coolify:4",
								running: true,
								ports: [],
								envKeys: ["PATH"],
							})),
							volumes: [],
							bindMounts: [],
							coolify: null,
						},
					]
				: [];
			const all: RemoteProject[] = [
				{
					project: PROJECT,
					workingDir: PROJECT_DIR,
					coolify: null,
					containers: self.containers().map((c) => ({
						id: c.id,
						name: c.id === "mockdb000001" ? "authentik-db" : "authentik-server",
						service: c.service,
						image: c.image,
						running: c.running,
						ports: c.service === "db" ? ["5432/tcp"] : ["9000/tcp"],
						envKeys:
							c.service === "db" ? ["PATH", "POSTGRES_PASSWORD"] : ["PATH"],
					})),
					volumes: [{ name: VOLUME, mountpoint: VOLUME_PATH }],
					bindMounts: [{ source: BIND, service: "server" }],
				},
				...coolify,
			];
			for (const p of all)
				p.containers = p.containers.map((c) =>
					c.name !== null && self.unreadContainers.has(c.name)
						? { ...c, ports: [], envKeys: [], partial: true as const }
						: c,
				);
			// as the real driver lists them: by name
			return all.sort((a, b) => a.project.localeCompare(b.project));
		},

		async standalone(conn): Promise<RemoteStandalone[]> {
			gate(conn);
			if (self.failStandalone)
				throw new RemoteError("failed", self.failStandalone);
			return standaloneList();
		},

		async container(conn, spec) {
			gate(conn);
			self.containerCalls.push({ ...spec });
			if (!standaloneList().some((c) => c.name === spec.name))
				throw new RemoteError(
					"failed",
					`Error response from daemon: No such container: ${spec.name}`,
				);
			running.set(spec.name, spec.action === "start");
		},

		async command(conn, line) {
			gate(conn);
			const code =
				self.failCommandsContaining &&
				line.includes(self.failCommandsContaining)
					? 1
					: 0;
			self.commands.push({ line, code });
			return { code, output: code === 0 ? "" : "the command failed" };
		},

		async compose(conn, spec) {
			gate(conn);
			self.composeCalls.push({ ...spec });
			if (spec.project !== PROJECT)
				throw new RemoteError(
					"failed",
					`no configuration file provided for ${spec.project}`,
				);
			const names: Record<string, string> = {
				db: "authentik-db",
				server: "authentik-server",
			};
			const wanted = spec.services?.length
				? spec.services.map((s) => names[s]).filter((n): n is string => !!n)
				: Object.values(names);
			for (const name of wanted) running.set(name, spec.action === "start");
		},

		async moveAside(conn, spec) {
			gate(conn);
			self.moves.push({ ...spec });
			if (!existsSync(at(spec.from))) return;
			if (existsSync(at(spec.to)))
				throw new RemoteError("failed", `${spec.to} exists`);
			renameSync(at(spec.from), at(spec.to));
		},

		async pull(conn, spec, io) {
			gate(conn);
			if (spec.dryRun) {
				// what rsync --dry-run --stats prints: nothing is copied, the size of what would be is
				self.dryRuns.push({ paths: spec.paths, excludes: spec.excludes });
				let total = 0;
				for (const path of spec.paths) {
					const from = at(path);
					if (!existsSync(from)) {
						io.onLine(
							`rsync: link_stat "${path}" failed: No such file or directory (2)`,
						);
						return { code: 23 };
					}
					total += sizeFiltered(from, "", spec.excludes);
				}
				io.onLine(`Number of files: ${spec.paths.length}`);
				io.onLine(`Total file size: ${self.fakeBytes ?? total} bytes`);
				return { code: 0 };
			}
			self.transfers.push({
				kind: "pull",
				paths: spec.paths,
				elevate: spec.elevate,
				excludes: spec.excludes,
			});
			for (const path of spec.paths) {
				const from = at(path);
				if (!existsSync(from)) {
					io.onLine(
						`rsync: link_stat "${path}" failed: No such file or directory (2)`,
					);
					return { code: 23 };
				}
				const to = join(spec.dest, path);
				rmSync(to, { recursive: true, force: true });
				copyFiltered(from, to, "", spec.excludes);
			}
			io.onLine(`Number of files: ${spec.paths.length}`);
			return { code: 0 };
		},

		async push(conn, spec, io) {
			gate(conn);
			self.transfers.push({
				kind: "push",
				paths: [spec.target],
				elevate: spec.elevate,
				excludes: [],
			});
			const to = at(spec.target);
			if (!existsSync(dirname(to))) {
				io.onLine(
					`rsync: mkdir "${dirname(spec.target)}" failed: No such file or directory (2)`,
				);
				return { code: 11 };
			}
			if (spec.isDir) mkdirSync(to, { recursive: true });
			cpSync(spec.source, to, { recursive: true, force: true });
			io.onLine("pushed");
			return { code: 0 };
		},

		async exec(
			conn: RemoteConn,
			container: string,
			argv: string[],
			opts: RemoteExecOptions & { sudo: boolean },
		): Promise<RemoteExecResult> {
			gate(conn);
			if (!self.execStream) {
				opts.stdin?.resume();
				return { code: 0, stderr: "" };
			}
			return self.execStream({
				container,
				argv,
				...(opts.stdin ? { stdin: opts.stdin } : {}),
				...(opts.stdout ? { stdout: opts.stdout } : {}),
				signal: opts.signal,
				...(opts.stderrMaxBytes !== undefined
					? { stderrMaxBytes: opts.stderrMaxBytes }
					: {}),
			});
		},
	};
	return self;
}
