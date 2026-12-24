import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	WALL_FIXED,
	type WallPaths,
} from "../../packages/host/src/docker/wall.js";
import { execFileResult, spawnStream } from "../../packages/host/src/exec.js";
import type {
	DockerDriver,
	HostExec,
	RealDockerOptions,
	SpawnStream,
} from "../../packages/host/src/ports.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import {
	dockerIsInstalled,
	installWith,
	seedImages,
	stageRelease,
} from "./docker-install.js";
import { container, copyDirInto, root, run, sh } from "./helpers.js";

// Shared setup of the Docker tests on the dev target: Docker installed by the release (stage 72), the pinned test
// images loaded without the internet, the driver's `docker` calls run inside the container as `neo` (the user the
// server runs as) with exactly the environment the driver asks for, and a cleanup that never prunes.

/** The test images of `install/dev-target/images.lock`: `short` to `repo:tag` and to the pinned reference. */
export const TEST_IMAGES: Record<string, { tag: string; pinned: string }> =
	Object.fromEntries(
		readFileSync(join(root, "install/dev-target/images.lock"), "utf8")
			.split("\n")
			.filter((l) => l.trim() !== "" && !l.startsWith("#"))
			.map((l) => {
				const [short = "", pinned = ""] = l.trim().split(/\s+/);
				return [short, { tag: pinned.split("@")[0] ?? "", pinned }];
			}),
	);

const MIN_FREE_BYTES = 4 * 1024 ** 3;
const REMOTE = "/var/tmp/neo-dockerhost";

/** Free bytes under `/var/lib/docker` inside the target (the anonymous volume of the inner Docker). */
export function innerDockerFreeBytes(): number {
	const out = run(["df", "-B1", "--output=avail", "/var/lib/docker"]).out;
	return Number(out.trim().split("\n").pop()?.trim() ?? 0);
}

/**
 * Docker installed by neo's stage 72 (the release is installed when the host has no working Docker yet), the pinned
 * test images loaded, and room for more: under 4 GiB free in the inner data root throws with the way out.
 */
export function ensureDockerHost(): void {
	if (
		!dockerIsInstalled() ||
		run(["runuser", "-u", "neo", "--", "docker", "ps"]).status !== 0
	) {
		const scripts = stageRelease(REMOTE);
		try {
			const r = installWith(scripts, ["--no-virtio-win"]);
			if (r.status !== 0)
				throw new Error(`install.sh failed (${r.status}): ${r.err}\n${r.out}`);
		} finally {
			run(["rm", "-rf", REMOTE]);
		}
	}
	seedImages();
	if (innerDockerFreeBytes() < MIN_FREE_BYTES)
		throw new Error(
			"less than 4 GiB free for the Docker inside the dev target: run `pnpm dev-target:down` and `pnpm dev-target:up` to start with an empty data root",
		);
}

/** Runs `docker <args>` inside the target as root (default) or as `neo`; returns stdout and throws on failure. */
export function innerDocker(
	args: string[],
	user: "neo" | "root" = "root",
): string {
	const r = run(["docker", ...args], user === "neo" ? "neo" : undefined);
	if (r.status !== 0)
		throw new Error(`docker ${args.join(" ")} failed (${r.status}): ${r.err}`);
	return r.out;
}

/** `env -i NAME=value ...` words: the child sees exactly the environment the driver chose. */
const envWords = (env: Record<string, string> | undefined): string[] =>
	env ? ["env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`)] : [];

const DEFAULT_CONFIG = "/var/lib/neo/docker";

/**
 * Test shim only. The driver runs on the Mac and makes folders of one call there: a `DOCKER_CONFIG` with registry
 * credentials (D4) and the `TMPDIR` of an `up` or a build. Docker runs inside the target, so they are copied to the same
 * paths inside it for the call and removed afterwards (on a real host the driver and docker share one file system).
 * Synchronous, so that `dockerSpawn` can use it too.
 */
function putFolders(env: Record<string, string> | undefined): string[] {
	const folders = [env?.DOCKER_CONFIG, env?.TMPDIR].filter(
		(path): path is string => path !== undefined && path !== DEFAULT_CONFIG,
	);
	for (const folder of folders) {
		execFileSync("docker", ["exec", container, "mkdir", "-p", folder]);
		copyDirInto(folder, folder);
		execFileSync("docker", [
			"exec",
			container,
			"chown",
			"-R",
			"neo:neo",
			folder,
		]);
	}
	return folders;
}

function dropFolders(folders: string[]): void {
	for (const folder of folders)
		spawnSync("docker", ["exec", container, "rm", "-rf", folder], {
			stdio: "ignore",
		});
}

/** neod starts Compose from its own folder; here too, so that relative paths and what buildx allows by itself match. */
const WORKING_DIR = ["-w", "/var/lib/neo"];

/** Runs a program inside the dev target as the `neo` user with exactly the environment given. */
export const dockerExec: HostExec = async (file, args, opts) => {
	const folders = putFolders(opts?.env);
	try {
		return await execFileResult(
			"docker",
			[
				"exec",
				"-i",
				...WORKING_DIR,
				"-u",
				"neo",
				container,
				...envWords(opts?.env),
				file,
				...args,
			],
			{
				...(opts?.input !== undefined ? { input: opts.input } : {}),
				...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
				...(opts?.signal ? { signal: opts.signal } : {}),
			},
		);
	} finally {
		dropFolders(folders);
	}
};

export const dockerSpawn: SpawnStream = (file, args, opts) => {
	const folders = putFolders(opts?.env);
	const child = spawnStream(
		"docker",
		[
			"exec",
			// a program that reads its standard input: docker keeps it open only with -i
			...(opts?.stdin ? ["-i"] : []),
			...WORKING_DIR,
			"-u",
			"neo",
			container,
			...envWords(opts?.env),
			file,
			...args,
		],
		{ stderr: opts?.stderr === true, stdin: opts?.stdin === true },
	);
	child.onExit(() => dropFolders(folders));
	return child;
};

// ---- the limit on what Compose may open (docker/wall.ts): its paths are looked at where Compose runs ----

const asNeo = (args: string[]) =>
	execFileResult("docker", ["exec", "-u", "neo", container, ...args]);

/** A folder of one call, made by the driver on this machine: it has to be in the target before a rule can name it. */
function carry(path: string): void {
	if (!path.startsWith(join(tmpdir(), "neo-docker-")) || !existsSync(path))
		return;
	execFileSync("docker", ["exec", container, "mkdir", "-p", path]);
	execFileSync("docker", ["exec", container, "chown", "neo:neo", path]);
}

/** The paths the driver asks about for every call, which no test changes: asked once, a call would take seconds otherwise. */
const UNCHANGING = new Set([
	...WALL_FIXED.map((rule) => rule.path),
	"/",
	"/etc",
	"/var",
	"/var/lib",
	"/var/lib/neo",
	"/var/lib/neo/stacks",
	"/srv",
	"/srv/stacks",
	"/mnt",
	"/opt",
	"/home",
	"/root",
	"/run",
	"/tmp",
]);
const known = new Map<string, ReturnType<WallPaths["real"]>>();

async function lookAt(path: string): ReturnType<WallPaths["real"]> {
	carry(path);
	const r = await asNeo([
		"sh",
		"-c",
		'p=$(readlink -e -- "$1") || exit 3; if [ -d "$p" ]; then echo d; else echo f; fi; printf %s "$p"',
		"sh",
		path,
	]);
	if (r.code !== 0) return null;
	const [kind, ...real] = r.stdout.split("\n");
	return { path: real.join("\n"), dir: kind === "d" };
}

export const targetWallPaths: WallPaths = {
	real(path) {
		if (!UNCHANGING.has(path)) return lookAt(path);
		let found = known.get(path);
		if (!found) {
			found = lookAt(path);
			known.set(path, found);
		}
		return found;
	},
	readable: async (path) => (await asNeo(["test", "-r", path])).code === 0,
	make: async (path) => {
		await asNeo(["mkdir", "-p", "-m", "700", "--", path]);
	},
};

/** The real driver as the server has it, with `docker` run inside the target: limited unless `extra` says otherwise. */
export const targetDocker = (extra: RealDockerOptions = {}): DockerDriver =>
	createRealDocker({
		exec: dockerExec,
		spawn: dockerSpawn,
		tmpDir: tmpdir(),
		wallPaths: targetWallPaths,
		// a look at a path is a `docker exec` here, far slower than on a server
		wallAnswerMs: 60_000,
		...extra,
	});

/**
 * The tests of the limit prove nothing where it is off: they fail then, they never skip. (The dev target takes the kernel
 * of the machine under it.)
 */
export async function expectWallOn(): Promise<void> {
	const state = await targetDocker().wall?.();
	if (!state?.on)
		throw new Error(
			`Compose is not limited in the dev target: ${JSON.stringify(state)}`,
		);
}

/** Killing the `docker exec` client does not stop the program inside; the event and log followers are stopped here. */
export function stopInnerFollowers(): void {
	run(["bash", "-c", "pkill -u neo -f '^docker (events|logs)' ; true"]);
}

/**
 * Removes what the Docker tests left in the target: containers, volumes and networks with the label `neo.test=1` or the
 * name prefix `neo-t-` (and the compose projects they belong to), the images the tests tagged, their scratch folders.
 * Never `prune`. The fixture registries (`neo-t-registry*`) are kept unless `registries` is true.
 */
export function cleanupInnerDocker(opts: { registries?: boolean } = {}): void {
	const skip = opts.registries ? "cat" : "grep -v -E ' neo-t-registry'";
	sh(
		[
			"set +e",
			`ids=$(docker ps -aq --filter label=neo.test=1; docker ps -a --format '{{.ID}} {{.Names}}' --filter name=neo-t- | ${skip} | cut -d' ' -f1)`,
			'[ -n "$ids" ] && docker rm -f -v $ids >/dev/null 2>&1',
			"for n in $(docker network ls --format '{{.Name}}' | grep '^neo-t-'); do docker network rm $n >/dev/null 2>&1; done",
			"for v in $(docker volume ls -q | grep '^neo-t-'); do docker volume rm $v >/dev/null 2>&1; done",
			"for i in $(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^localhost:5000/neo-test/p'); do docker rmi $i >/dev/null 2>&1; done",
			"rm -rf /srv/neo-test-stacks",
			"true",
		].join("\n"),
	);
}

/** What is left of the tests: names of `neo-t-` containers, volumes, networks and compose projects. */
export function innerLeftovers(): string[] {
	const out: string[] = [];
	const lines = (cmd: string[]) =>
		spawnSync("docker", ["exec", container, ...cmd], { encoding: "utf8" })
			.stdout.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
	for (const n of lines(["docker", "ps", "-a", "--format", "{{.Names}}"]))
		if (n.startsWith("neo-t-")) out.push(`container ${n}`);
	for (const n of lines(["docker", "volume", "ls", "-q"]))
		if (n.startsWith("neo-t-")) out.push(`volume ${n}`);
	for (const n of lines(["docker", "network", "ls", "--format", "{{.Name}}"]))
		if (n.startsWith("neo-t-")) out.push(`network ${n}`);
	for (const n of lines([
		"docker",
		"ps",
		"-a",
		"--format",
		'{{.Label "com.docker.compose.project"}}',
	]))
		if (n.startsWith("neo-t-")) out.push(`compose project ${n}`);
	return [...new Set(out)];
}
