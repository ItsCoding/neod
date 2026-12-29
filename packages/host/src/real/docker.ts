import { randomBytes } from "node:crypto";
import type { Readable } from "node:stream";
import {
	ContainerState,
	isDockerImageRef,
	isLocalImageRef,
	NEO_WORKER_IMAGE_LABELS,
	NeoError,
} from "@neo/shared";
import { withAuthConfig } from "../docker/auth-config.js";
import { createDockerCli, DOCKER_TIMEOUTS } from "../docker/cli.js";
import { createComposeRunner } from "../docker/compose.js";
import { dockerError } from "../docker/errors.js";
import {
	createDockerEvents,
	type DockerEvents,
	parseDockerEvent,
} from "../docker/events.js";
import { followDocker } from "../docker/follow.js";
import { dockerExec } from "../docker/exec.js";
import { dockerExecStream } from "../docker/exec-stream.js";
import {
	assertBuildSpec,
	assertDockerId,
	assertDockerName,
	assertImageId,
	assertLocalImageTag,
} from "../docker/ids.js";
import { readLogs } from "../docker/logs.js";
import {
	parseImages,
	parseInspectContainers,
	parseNetworks,
	parsePullDigest,
	parseStats,
	parseSystemDf,
	parseVolumeSizes,
	parseVolumes,
} from "../docker/parse.js";
import { runOnceArgv } from "../docker/run-args.js";
import { MEDIA_LABEL_FILTER } from "../docker/run-once-options.js";
import { inspectContainer } from "../docker/streams.js";
import { VOLUME_BROWSER_LABEL, volumeReadArgs } from "../docker/volume-read.js";
import { createComposeWall } from "../docker/wall.js";
import { execFileResult, spawnStream } from "../exec.js";
import type {
	ContainerRecord,
	DockerDriver,
	DockerEvent,
	DockerInfo,
	ImageRecord,
	RealDockerOptions,
	RunOnceSpec,
} from "../ports.js";

const PROJECT_LABEL = "com.docker.compose.project";
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const LABEL_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$/;

/**
 * Closes the output of a `docker run` client that was told to stop. The client passes SIGTERM on to its container and stays
 * until all output is written, so one whose reader has stopped would stay for ever.
 */
const closeOutput = (child: { stdout: NodeJS.ReadableStream }): void => {
	(child.stdout as Readable).destroy();
};

const lines = (text: string): string[] =>
	text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);

/** The inspect of a list that is shown: all containers together, then each on its own. */
const SHOWN_INSPECT_MS = 10_000;
const ONE_INSPECT_MS = 5_000;

const PS_FORMAT = [
	"{{.ID}}",
	"{{.Names}}",
	"{{.State}}",
	"{{.Image}}",
	`{{.Label "${PROJECT_LABEL}"}}`,
	'{{.Label "com.docker.compose.service"}}',
	'{{.Label "dev.neo.stack"}}',
].join("\t");

/** A line of `docker ps` with `PS_FORMAT` as a record: what inspect would say is left unknown. */
function psRecord(line: string): ContainerRecord {
	const [id = "", name = "", state, image = "", project, service, stack] =
		line.split("\t");
	const status = ContainerState.safeParse(state);
	return {
		id,
		name,
		stack: null,
		project: project || null,
		service: service || null,
		image,
		state: status.success ? status.data : "dead",
		health: null,
		exitCode: null,
		startedAt: null,
		restartCount: 0,
		ports: [],
		networks: [],
		labels: {
			...(project ? { [PROJECT_LABEL]: project } : {}),
			...(service ? { "com.docker.compose.service": service } : {}),
			...(stack ? { "dev.neo.stack": stack } : {}),
		},
		imageId: "",
	};
}

/**
 * The error of a failed `docker build`: the last `ERROR` line of the plain progress output says what failed (a missing
 * base image keeps its NOT_FOUND). A build that fails on the project's own content is INVALID, not an internal error.
 */
function buildError(output: string): NeoError {
	const errors = output
		.split("\n")
		.map((l) => l.replace(/^#\d+\s+[\d.]+\s+/, "").trim())
		.filter((l) => /^(ERROR|error)\b/.test(l));
	const text = errors.at(-1) ?? output;
	const mapped = dockerError(text);
	return mapped.code === "INTERNAL"
		? new NeoError("INVALID", mapped.message)
		: mapped;
}

/** Each `docker stop` / `docker rm -f` of `runOnce`'s reaping may take this long (a stuck daemon must not hold a job for ever). */
const REAP_CALL_MS = 30_000;

/** `--label key=value` / `--opt key=value` pairs: keys are plain names, nothing contains a NUL or a line break. */
function pairs(
	flag: "--label" | "--opt",
	values: Record<string, string>,
): string[] {
	const out: string[] = [];
	for (const [key, value] of Object.entries(values)) {
		if (!LABEL_KEY.test(key))
			throw new NeoError("INVALID", `not a valid ${flag.slice(2)} name`);
		if (/[\0\n\r]/.test(value))
			throw new NeoError("INVALID", `the value of ${key} is not valid`);
		out.push(flag, `${key}=${value}`);
	}
	return out;
}

export function createRealDocker(
	options: RealDockerOptions = {},
): DockerDriver {
	// what Compose and a build may open; only the calls that say so are limited (compose.ts, buildImage)
	const wall = createComposeWall({
		exec: options.exec ?? execFileResult,
		mode: options.wall ?? "on",
		...(options.wallPaths ? { paths: options.wallPaths } : {}),
		...(options.wallRoots?.stacks
			? { stacksRoot: options.wallRoots.stacks }
			: {}),
		...(options.wallRoots?.state ? { stateRoot: options.wallRoots.state } : {}),
		...(options.wallAnswerMs ? { answerMs: options.wallAnswerMs } : {}),
	});
	const cli = createDockerCli(
		options.exec ?? execFileResult,
		options.spawn ?? spawnStream,
		{
			...(options.dockerConfigDir
				? { dockerConfigDir: options.dockerConfigDir }
				: {}),
			...(options.home ? { home: options.home } : {}),
			...(options.tmpDir ? { tmpDir: options.tmpDir } : {}),
			wall,
		},
	);
	const removeRetryMs = options.removeRetryMs ?? 2000;
	const reapAfterMs = options.reapAfterMs ?? 15_000;
	const compose = createComposeRunner(cli, {
		...(options.tmpDir ? { tmpDir: options.tmpDir } : {}),
	});

	/** `docker inspect` of containers; the ones that vanished meanwhile are left out. */
	async function inspectContainers(
		ids: string[],
		timeoutMs: number = DOCKER_TIMEOUTS.read,
	): Promise<ContainerRecord[]> {
		if (ids.length === 0) return [];
		const r = await cli.raw(["inspect", "--type", "container", "--", ...ids], {
			timeoutMs,
		});
		if (r.stdout.trim().startsWith("["))
			return parseInspectContainers(r.stdout);
		if (r.code !== 0 && !/No such/i.test(r.stderr)) throw dockerError(r.stderr);
		return [];
	}

	/** Containers inspected each on its own; one that does not answer comes as `docker ps` knows it. */
	async function inspectEach(ids: string[]): Promise<ContainerRecord[]> {
		const found = new Map<string, ContainerRecord | null>();
		const silent: string[] = [];
		for (let i = 0; i < ids.length; i += 8) {
			const some = ids.slice(i, i + 8);
			const before = silent.length;
			await Promise.all(
				some.map(async (id) => {
					try {
						const [record] = await inspectContainers([id], ONE_INSPECT_MS);
						found.set(id, record ?? null);
					} catch {
						silent.push(id);
					}
				}),
			);
			// none of them answered: it is not one container, the rest is not tried
			if (silent.length - before === some.length) {
				silent.push(...ids.slice(i + 8));
				break;
			}
		}
		if (silent.length > 0) {
			const out = await cli.run(
				[
					"ps",
					"--all",
					"--no-trunc",
					"--format",
					PS_FORMAT,
					...silent.flatMap((id) => ["--filter", `id=${id}`]),
				],
				{ timeoutMs: DOCKER_TIMEOUTS.read },
			);
			for (const line of lines(out)) {
				const record = psRecord(line);
				found.set(record.id, record);
			}
		}
		return ids.flatMap((id) => found.get(id) ?? []);
	}

	/** `<noun> ls -q` then `<noun> inspect`: the list commands print human sizes and no labels. */
	async function listAndInspect(
		noun: "image" | "volume" | "network",
		listArgs: string[],
	): Promise<string> {
		const listed = lines(
			await cli.run([noun, "ls", "--quiet", ...listArgs], {
				timeoutMs: DOCKER_TIMEOUTS.read,
			}),
		);
		// Docker's containerd image store (the default of new installs) leaves the nameless images out of a plain `image ls`, the
		// classic store lists them: ask for them by name, so that both stores give the same list (and a prune finds them).
		const dangling =
			noun === "image" && listArgs.length === 0
				? lines(
						await cli.run(
							["image", "ls", "--quiet", "--filter", "dangling=true"],
							{ timeoutMs: DOCKER_TIMEOUTS.read },
						),
					)
				: [];
		const ids = [...new Set([...listed, ...dangling])];
		if (ids.length === 0) return "[]";
		const r = await cli.raw([noun, "inspect", "--", ...ids], {
			timeoutMs: DOCKER_TIMEOUTS.read,
		});
		if (r.stdout.trim().startsWith("[")) return r.stdout;
		if (r.code !== 0 && !/No such/i.test(r.stderr)) throw dockerError(r.stderr);
		return "[]";
	}

	// ---- events: one `docker events` child for all listeners ----
	const listeners = new Set<(e: DockerEvent) => void>();
	let events: DockerEvents | null = null;

	return {
		wall: () => wall.state(),

		async info(): Promise<DockerInfo> {
			const v = await cli.raw(["compose", "version", "--short"], {
				timeoutMs: DOCKER_TIMEOUTS.read,
			});
			const composeVersion =
				v.code === 0 ? v.stdout.trim().replace(/^v/, "") : "";
			const down: DockerInfo = {
				serverVersion: "",
				composeVersion,
				firewallBackend: null,
				rootDir: "",
				storageDriver: "",
				available: false,
			};
			const r = await cli.raw(["info", "--format", "{{json .}}"], {
				timeoutMs: DOCKER_TIMEOUTS.read,
			});
			if (r.code !== 0) return down;
			try {
				const info = JSON.parse(r.stdout) as Record<string, unknown>;
				const fw = info.FirewallBackend as { Driver?: unknown } | undefined;
				if (typeof info.ServerVersion !== "string") return down;
				return {
					serverVersion: info.ServerVersion,
					composeVersion,
					firewallBackend: typeof fw?.Driver === "string" ? fw.Driver : null,
					rootDir:
						typeof info.DockerRootDir === "string" ? info.DockerRootDir : "",
					storageDriver: typeof info.Driver === "string" ? info.Driver : "",
					available: true,
				};
			} catch {
				return down;
			}
		},

		async containers(filter) {
			if (filter?.project !== undefined && !PROJECT_NAME.test(filter.project))
				throw new NeoError("INVALID", "not a valid project name");
			const out = await cli.run(
				[
					"ps",
					"--no-trunc",
					"--quiet",
					...(filter?.all ? ["--all"] : []),
					...(filter?.project
						? ["--filter", `label=${PROJECT_LABEL}=${filter.project}`]
						: []),
				],
				{ timeoutMs: DOCKER_TIMEOUTS.read },
			);
			const ids = lines(out);
			if (!filter?.partial) return inspectContainers(ids);
			// a list that is shown: somebody waits for it, and one silent container must not take the others with it
			return inspectContainers(ids, SHOWN_INSPECT_MS).catch(() =>
				inspectEach(ids),
			);
		},

		container: (id) => inspectContainer(cli, id),

		async containerAction(id, action) {
			assertDockerId(id);
			const args =
				action === "remove" ? ["rm", "--force", "--", id] : [action, "--", id];
			await cli.run(args, { timeoutMs: DOCKER_TIMEOUTS.action });
		},

		async stats() {
			const out = await cli.run(
				["stats", "--no-stream", "--no-trunc", "--format", "{{json .}}"],
				{ timeoutMs: DOCKER_TIMEOUTS.read },
			);
			return parseStats(out, Date.now());
		},

		async images() {
			return parseImages(await listAndInspect("image", []));
		},

		async pullImage(ref, opts) {
			if (!isDockerImageRef(ref))
				throw new NeoError("INVALID", "not a valid image reference");
			if (isLocalImageRef(ref))
				throw new NeoError("INVALID", "local images are built, not pulled");
			// One `auths` entry in a directory of this call only: nothing lands in /var/lib/neo/docker.
			return withAuthConfig(
				options.tmpDir,
				opts.auth ? [opts.auth] : [],
				async (configDir) => {
					const seen: string[] = [];
					const { code, tail } = await cli.stream(["pull", "--", ref], {
						onLine: (l) => {
							seen.push(l);
							opts.onLine?.(l);
						},
						...(opts.signal ? { signal: opts.signal } : {}),
						env: cli.env({}, configDir ? { configDir } : {}),
						timeoutMs: DOCKER_TIMEOUTS.long,
					});
					if (code !== 0) throw dockerError(tail, { ref });
					const digest = parsePullDigest(seen.join("\n"));
					if (digest) return { digest };
					// the output has no digest line (containerd image store): ask for it
					const r = await cli.raw(
						[
							"image",
							"inspect",
							"--format",
							"{{json .RepoDigests}}",
							"--",
							ref,
						],
						{ timeoutMs: DOCKER_TIMEOUTS.read },
					);
					if (r.code === 0) {
						try {
							const list = JSON.parse(r.stdout) as string[];
							const found = list[0]?.split("@")[1];
							if (found) return { digest: found };
						} catch {
							// no digest known
						}
					}
					return { digest: null };
				},
			);
		},

		async removeImage(id) {
			assertImageId(id);
			await cli.run(["rmi", "--", id], { timeoutMs: DOCKER_TIMEOUTS.action });
		},

		async buildImage(spec, opts) {
			assertBuildSpec(spec);
			const seen: string[] = [];
			const { code, tail } = await cli.stream(
				[
					"build",
					"--progress=plain",
					"--file",
					`${spec.context.replace(/\/+$/, "")}/${spec.dockerfile}`,
					...spec.tags.flatMap((tag) => ["--tag", tag]),
					...Object.entries(spec.buildArgs).flatMap(([key, value]) => [
						"--build-arg",
						`${key}=${value}`,
					]),
					...Object.entries(spec.labels ?? {}).flatMap(([key, value]) => [
						"--label",
						`${key}=${value}`,
					]),
					"--",
					spec.context,
				],
				{
					onLine: (line) => {
						seen.push(line);
						if (seen.length > 200) seen.shift();
						opts.onLine?.(line);
					},
					...(opts.signal ? { signal: opts.signal } : {}),
					env: cli.env({ DOCKER_BUILDKIT: "1" }),
					timeoutMs: DOCKER_TIMEOUTS.long,
					wall: {
						read: [spec.context],
						write: [],
						...(spec.release ? { own: [spec.context] } : {}),
						temp: true,
						build: "folder",
					},
				},
			);
			if (code !== 0) throw buildError(seen.join("\n") || tail);
			// the id of the tag just made: the same `.Id` that `images()` lists
			const id = (
				await cli.run(
					["image", "inspect", "--format", "{{.Id}}", "--", spec.tags[0] ?? ""],
					{ timeoutMs: DOCKER_TIMEOUTS.read },
				)
			).trim();
			if (!/^(sha256:)?[a-f0-9]{12,64}$/.test(id))
				throw new NeoError("INTERNAL", "docker did not report the image id");
			return { imageId: id };
		},

		async tagImage(source, target) {
			assertLocalImageTag(source);
			assertLocalImageTag(target);
			await cli.run(["tag", "--", source, target], {
				timeoutMs: DOCKER_TIMEOUTS.action,
			});
		},

		async removeImageTag(ref) {
			assertLocalImageTag(ref);
			await cli.run(["image", "rm", "--", ref], {
				timeoutMs: DOCKER_TIMEOUTS.action,
			});
		},

		async pruneImages(opts) {
			// The workers' images (the iCloud and the Takeout worker; label set by install stage 72) are never pruned: a kept release,
			// a run that started before an update and a rollback run by the ID of one. The installer removes the ones no release
			// names. `docker image prune` is not used: it cannot exclude an image by ID, and its `label!=` filters are ANDed by
			// Docker's classic image store (an image with only one of two labels would be a candidate again), so the list is made
			// here and each image is removed on its own.
			// Like Docker's own prune, an image that a container (running or not) uses is not touched at all: Docker refuses only
			// the last name of such an image, so the others would go.
			const keep = new Set(opts.keep ?? []);
			const only = opts.only ? new Set(opts.only) : null;
			const used = new Set(
				(
					await inspectContainers(
						lines(
							await cli.run(["ps", "--no-trunc", "--quiet", "--all"], {
								timeoutMs: DOCKER_TIMEOUTS.read,
							}),
						),
					)
				).map((c) => c.imageId),
			);
			const tried: ImageRecord[] = [];
			for (const image of parseImages(await listAndInspect("image", []))) {
				if (
					(only !== null && !only.has(image.id)) ||
					keep.has(image.id) ||
					used.has(image.id) ||
					NEO_WORKER_IMAGE_LABELS.some(
						(label) => image.labels?.[label] !== undefined,
					)
				)
					continue;
				if (!opts.all && image.repoTags.length > 0) continue;
				tried.push(image);
				try {
					for (const ref of image.repoTags.length > 0
						? image.repoTags
						: [image.id])
						await cli.run(["image", "rm", "--", ref], {
							timeoutMs: DOCKER_TIMEOUTS.action,
						});
				} catch {
					// the next image; what is left of this one shows below
				}
			}
			// Only an image that is gone counts (one that a child image builds on, or that lost a name only, is still there).
			const left = new Set(
				parseImages(await listAndInspect("image", [])).map((i) => i.id),
			);
			const gone = tried.filter((i) => !left.has(i.id));
			return {
				reclaimedBytes: gone.reduce((sum, i) => sum + i.sizeBytes, 0),
				removed: gone.map((i) => i.id),
			};
		},

		async volumes() {
			return parseVolumes(await listAndInspect("volume", []));
		},

		async volumeSizes() {
			const out = await cli.run(
				["system", "df", "-v", "--format", "{{json .}}"],
				{
					timeoutMs: DOCKER_TIMEOUTS.df,
				},
			);
			return parseVolumeSizes(out);
		},

		async createVolume(spec) {
			assertDockerName(spec.name, "volume name");
			if (spec.driver !== "local")
				throw new NeoError("INVALID", "only the local volume driver is used");
			await cli.run(
				[
					"volume",
					"create",
					"--driver",
					"local",
					...pairs("--opt", spec.options),
					...pairs("--label", spec.labels),
					"--",
					spec.name,
				],
				{ timeoutMs: DOCKER_TIMEOUTS.action },
			);
		},

		async removeVolume(name) {
			assertDockerName(name, "volume name");
			await cli.run(["volume", "rm", "--", name], {
				timeoutMs: DOCKER_TIMEOUTS.action,
			});
		},

		async networks() {
			return parseNetworks(await listAndInspect("network", ["--no-trunc"]));
		},

		async createNetwork(spec) {
			assertDockerName(spec.name, "network name");
			if (
				spec.subnet !== undefined &&
				!/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(spec.subnet)
			)
				throw new NeoError("INVALID", "not a valid subnet");
			if (
				spec.gateway !== undefined &&
				!/^\d{1,3}(\.\d{1,3}){3}$/.test(spec.gateway)
			)
				throw new NeoError("INVALID", "not a valid gateway");
			if (
				spec.bridgeName !== undefined &&
				!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/.test(spec.bridgeName)
			)
				throw new NeoError("INVALID", "not a valid bridge name");
			await cli.run(
				[
					"network",
					"create",
					"--driver",
					"bridge",
					...(spec.internal ? ["--internal"] : []),
					...(spec.subnet ? ["--subnet", spec.subnet] : []),
					...(spec.gateway ? ["--gateway", spec.gateway] : []),
					...(spec.bridgeName
						? ["--opt", `com.docker.network.bridge.name=${spec.bridgeName}`]
						: []),
					...pairs("--label", spec.labels),
					"--",
					spec.name,
				],
				{ timeoutMs: DOCKER_TIMEOUTS.action },
			);
		},

		async removeNetwork(name) {
			assertDockerName(name, "network name");
			await cli.run(["network", "rm", "--", name], {
				timeoutMs: DOCKER_TIMEOUTS.action,
			});
		},

		async containerEvents(project, since) {
			const seconds = (ms: number) => (ms / 1000).toFixed(3);
			const out = await cli.run([
				"events",
				"--since",
				seconds(since),
				// with an end it answers and does not follow
				"--until",
				seconds(Date.now()),
				"--filter",
				"type=container",
				"--filter",
				`label=com.docker.compose.project=${project}`,
				"--format",
				"{{json .}}",
			]);
			return out.split("\n").flatMap((line) => {
				if (line.trim() === "") return [];
				const e = parseDockerEvent(JSON.parse(line));
				return e && e.type !== "resync" ? [{ action: e.action, id: e.id }] : [];
			});
		},

		follow: () =>
			followDocker({
				run: (args) => cli.run(args),
				open: (args) => cli.open(args),
			}),

		watch(listener) {
			listeners.add(listener);
			events ??= createDockerEvents({
				open: (args) => cli.open(args),
				onEvent: (e) => {
					for (const l of [...listeners]) l(e);
				},
			});
			return () => {
				if (!listeners.delete(listener) || listeners.size > 0) return;
				events?.stop();
				events = null;
			};
		},

		logs(ids, opts, onLine) {
			return readLogs(cli, ids, opts, onLine);
		},

		async runOnce(spec: RunOnceSpec) {
			// every field is checked here, before anything runs (the same checks as `runOnceStream`); values travel in the child's
			// environment (`--env KEY`), never on the argv (D4)
			const { argv, envValues } = runOnceArgv(spec);
			const name = spec.name;
			const graceSec = Math.min(
				600,
				Math.max(1, Math.floor(spec.stopGraceSec ?? 15)),
			);
			// A `docker run` client that is aborted or timed out is killed, not the container; and a program that ignores SIGTERM (or a
			// share it is stuck on) keeps the client, and so the caller, waiting for ever. `reap` stops the container itself: `docker stop
			// -t 15` first (SIGTERM, so restic can drop its repository lock, then SIGKILL), then `rm -f`. It runs when the client has
			// returned after an abort or timeout (below), and by a timer when it has not returned `reapAfterMs` after the abort or after
			// its own deadline. The container's death makes the client return, so the caller still hears of the error only after it.
			// Worst case: 15 s + 30 s (stop) + 30 s (rm) + 2 s + 30 s (rm) = 107 s, below the 180 s a job unit has to stop (vm.backup);
			// a run that asks for a longer grace (`stopGraceSec`) adds the difference to the stop.
			let reaping: Promise<void> | undefined;
			const reap = (): Promise<void> => {
				if (!name) return Promise.resolve();
				reaping ??= (async () => {
					const call = { timeoutMs: REAP_CALL_MS };
					const stopped = await cli
						.raw(["stop", "-t", String(graceSec), name], {
							timeoutMs: REAP_CALL_MS + graceSec * 1000,
						})
						.catch(() => null);
					const removed = await cli
						.raw(["rm", "-f", name], call)
						.catch(() => null);
					// No container at all: it was gone already (--rm), or the daemon is still creating it for a client that was killed
					// while it started. One more try after a pause, awaited: a job process exits right after, a timer would not run.
					const gone = (r: { stderr: string } | null) =>
						r !== null && /No such container/i.test(r.stderr);
					if (gone(stopped) && gone(removed)) {
						await new Promise((r) => setTimeout(r, removeRetryMs));
						await cli.raw(["rm", "-f", name], call).catch(() => null);
					}
				})();
				return reaping;
			};
			const timers: ReturnType<typeof setTimeout>[] = [];
			const arm = (ms: number) => {
				const t = setTimeout(() => void reap(), ms);
				t.unref?.();
				timers.push(t);
			};
			const onAbort = () => arm(reapAfterMs);
			if (name) {
				if (DOCKER_TIMEOUTS.run > 0) arm(DOCKER_TIMEOUTS.run + reapAfterMs);
				if (spec.signal?.aborted) onAbort();
				else spec.signal?.addEventListener("abort", onAbort, { once: true });
			}
			const code = await cli
				.stream(argv, {
					onLine: spec.onLine,
					...(spec.signal ? { signal: spec.signal } : {}),
					env: cli.env(envValues),
					timeoutMs: DOCKER_TIMEOUTS.run,
				})
				.catch(async (e: unknown) => {
					// The caller gets the error when the container is gone (a job removes the folder the container reads right after).
					await reap();
					throw e;
				})
				.finally(() => {
					for (const t of timers) clearTimeout(t);
					spec.signal?.removeEventListener("abort", onAbort);
				});
			// 125 is docker itself failing (no such image, bad flag); other codes are the program's
			if (code.code === 125) throw dockerError(code.tail, { ref: spec.image });
			return { code: code.code };
		},

		runOnceStream(spec) {
			if (spec.name === undefined)
				throw new NeoError("INVALID", "a streamed container needs a name");
			const { argv, envValues } = runOnceArgv(spec);
			const name = spec.name;
			const child = cli.open(argv, {
				env: cli.env(envValues),
				...(spec.stdin ? { stdin: true } : {}),
			});
			// A `docker run` client that is killed leaves its container running, so the container is removed by name; a second try
			// covers a kill that came while it was still starting (the same as `readVolume`).
			const remove = () => {
				void cli
					.raw(["rm", "-f", name], { timeoutMs: DOCKER_TIMEOUTS.action })
					.catch(() => undefined);
			};
			const end = () => {
				child.kill();
				remove();
				setTimeout(() => {
					remove();
					closeOutput(child);
				}, 2000).unref();
			};
			let stopping = false;
			return {
				...child,
				kill() {
					// a reader holds nothing that must be given back
					if (!spec.stdin) return end();
					// a writer holds restic's lock on the repository (another container's lock counts as stale only after 30 minutes):
					// SIGTERM and time to drop it first, as `reap` does. The client is ended only then, one that goes closes the input.
					if (stopping) return;
					stopping = true;
					void cli
						.raw(["stop", "-t", "15", name], {
							timeoutMs: REAP_CALL_MS + 15_000,
						})
						.catch(() => undefined)
						.then(end);
				},
			};
		},

		exec(spec) {
			return dockerExec(cli, spec);
		},

		execStream(spec) {
			return dockerExecStream(cli, spec);
		},

		readVolume(spec) {
			const name = `neo-volread-${randomBytes(6).toString("hex")}`;
			const child = cli.open(volumeReadArgs(spec, name));
			// A `docker run` client that is killed leaves its container running (the container's first process ignores
			// SIGTERM), so the container is removed by name; a second try covers a kill that came while it was still starting.
			const remove = () => {
				void cli
					.raw(["rm", "-f", name], { timeoutMs: DOCKER_TIMEOUTS.action })
					.catch(() => undefined);
			};
			return {
				...child,
				kill() {
					child.kill();
					remove();
					setTimeout(() => {
						remove();
						closeOutput(child);
					}, 2000).unref();
				},
			};
		},

		async removeVolumeReaders() {
			const out = await cli.run(
				[
					"ps",
					"-aq",
					"--no-trunc",
					"--filter",
					`label=${VOLUME_BROWSER_LABEL}=1`,
				],
				{ timeoutMs: DOCKER_TIMEOUTS.read },
			);
			const ids = lines(out).map(assertDockerId);
			if (ids.length === 0) return 0;
			await cli.run(["rm", "-f", ...ids], {
				timeoutMs: DOCKER_TIMEOUTS.action,
			});
			return ids.length;
		},

		async removeLabelled(label, jobId) {
			if (label !== MEDIA_LABEL_FILTER)
				throw new NeoError("INVALID", "not a label neod removes");
			if (jobId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(jobId))
				throw new NeoError("INVALID", "not a valid job id");
			// two --filter flags are an AND: the media label and, for a Stop, the one job that ran the containers
			const out = await cli.run(
				[
					"ps",
					"-aq",
					"--no-trunc",
					"--filter",
					`label=${label}`,
					...(jobId !== undefined
						? ["--filter", `label=dev.neo.job=${jobId}`]
						: []),
				],
				{ timeoutMs: DOCKER_TIMEOUTS.read },
			);
			const ids = lines(out).map(assertDockerId);
			if (ids.length === 0) return 0;
			await cli.run(["rm", "-f", ...ids], {
				timeoutMs: DOCKER_TIMEOUTS.action,
			});
			return ids.length;
		},

		async diskUsage() {
			const out = await cli.run(["system", "df", "--format", "{{json .}}"], {
				timeoutMs: DOCKER_TIMEOUTS.df,
			});
			return parseSystemDf(out);
		},

		compose,
	};
}
