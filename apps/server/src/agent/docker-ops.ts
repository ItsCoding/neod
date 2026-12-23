import type {
	ContainerRecord,
	ContainerShellOptions,
	DockerDriver,
	DockerEvent,
} from "@neo/host";
import { chunkOf, writePty } from "@neo/host";
import {
	dataFrames,
	decodeResize,
	exitFrame,
	FrameDecoder,
} from "@neo/host/box";
import {
	AGENT_MAX_LINE_BYTES,
	BOX_DOCKER_LIMITS,
	type ContainerWire,
	DOCKER_EVENT_TOPIC,
	type DOCKER_OPS,
	isLocalImageRef,
	NeoError,
} from "@neo/shared";
import { redact, ValueRedactor } from "../jobs/redact.js";
import type { AgentEvents, AgentHandlers, StreamIo } from "./session.js";

// The `docker.*` operations of the agent, answered by the box's own Docker. Box 1 is not trusted to have checked anything: the
// arguments were checked against the schemas, and here each operation looks at the box itself before it changes something.
// Everything that leaves is cut to the limits of @neo/shared/box-docker, so that one odd container cannot make a list unreadable.

const L = BOX_DOCKER_LIMITS;

/** Whether an apply of the app a thing belongs to runs on this box right now (the lock of an apply, invariant I2). */
export interface StackLocks {
	busy(of: {
		project: string | null;
		stackId: string | null;
	}): Promise<boolean>;
}

export interface DockerOpsDeps {
	/** The box's Docker. Without it (a box without Docker by choice) every operation says so. */
	docker?: DockerDriver;
	/** Default: nothing is being deployed (no apply exists on a box before the stacks of box 2). */
	stackLocks?: StackLocks;
	/** `docker exec -it` of a container under a pseudo-terminal. */
	shell?: ContainerShellOptions["spawnShell"];
}

const NOTHING_RUNS: StackLocks = { busy: async () => false };

/** Room for one answer: a line, less what surrounds the result. */
const BUDGET = AGENT_MAX_LINE_BYTES - 4096;
/** Waiting for box 1 to take bytes: above this a log line is counted and left out. */
const LOG_BACKLOG_BYTES = 16 * 1024 * 1024;
const PULL_LINES_PER_SEC = 20;

const cut = (text: string, max: number): string =>
	text.length > max ? text.slice(0, max) : text;
const cutList = (values: readonly string[], max = 100, chars = 255): string[] =>
	values.slice(0, max).map((v) => cut(v, chars));

/** The labels that say whose thing it is; they are kept when room is short. */
const owns = (key: string): boolean =>
	key.startsWith("com.docker.compose.") || key.startsWith("dev.neo.");

function labelsOf(
	labels: Record<string, string>,
	only?: (key: string) => boolean,
): Record<string, string> {
	const out: [string, string][] = [];
	const sorted = Object.entries(labels).sort(
		([a], [b]) => Number(owns(b)) - Number(owns(a)),
	);
	for (const [key, value] of sorted) {
		if (out.length >= L.LABELS) break;
		if (key.length > 256 || (only && !only(key))) continue;
		out.push([key, cut(value, L.LABEL_VALUE)]);
	}
	return Object.fromEntries(out);
}

const bytesOf = (value: unknown): number =>
	Buffer.byteLength(JSON.stringify(value));

/** At most `LIST` entries that fit a line: first the entries are made slim, then the last ones are left out. */
function fit<T>(items: T[], slim: (item: T) => T): T[] {
	const listed = items.slice(0, L.LIST);
	if (bytesOf(listed) <= BUDGET) return listed;
	const small = listed.map(slim);
	let total = 2;
	let fits = 0;
	for (; fits < small.length; fits++) {
		total += bytesOf(small[fits]) + 1;
		if (total > BUDGET) break;
	}
	return small.slice(0, fits);
}

function containerWire(c: ContainerRecord): ContainerWire {
	return {
		id: c.id,
		name: cut(c.name, 255),
		project: c.project === null ? null : cut(c.project, 128),
		service: c.service === null ? null : cut(c.service, 255),
		image: cut(c.image, 512),
		imageId: cut(c.imageId, 80),
		state: c.state,
		health: c.health,
		exitCode: c.exitCode,
		startedAt: c.startedAt,
		restartCount: c.restartCount,
		ports: cutList(c.ports, 100, 100),
		networks: c.networks.slice(0, 50).map((n) => ({
			name: cut(n.name, 128),
			ip: n.ip === null ? null : cut(n.ip, 64),
		})),
		labels: labelsOf(c.labels),
		...(c.mounts
			? {
					mounts: c.mounts.slice(0, 100).map((m) => ({
						type: m.type,
						source: cut(m.source, 1024),
						target: cut(m.target, 1024),
						rw: m.rw,
						volume: m.volume === null ? null : cut(m.volume, 255),
					})),
				}
			: {}),
		...(c.unresolvedMounts
			? { unresolvedMounts: cutList(c.unresolvedMounts) }
			: {}),
		...(c.security
			? {
					security: {
						privileged: c.security.privileged,
						capAdd: cutList(c.security.capAdd),
						networkMode: cut(c.security.networkMode, 255),
						pidMode: cut(c.security.pidMode, 255),
						ipcMode: cut(c.security.ipcMode, 255),
						utsMode: cut(c.security.utsMode, 255),
						usernsMode: cut(c.security.usernsMode, 255),
						devices: cutList(c.security.devices),
						securityOpt: cutList(c.security.securityOpt),
						user: cut(c.security.user, 255),
					},
				}
			: {}),
	};
}

/** The start of `text` that takes at most `budget` bytes once it is in a JSON line. */
function fitText(text: string, budget: number): string {
	let out = text;
	for (;;) {
		const size = bytesOf(out);
		if (size <= budget) return out;
		out = out.slice(
			0,
			Math.max(0, Math.floor((out.length * budget) / size) - 1),
		);
	}
}

const stackIdOf = (labels: Record<string, string>): string | null =>
	labels["dev.neo.stack"] ?? null;

const busyRefusal = () =>
	new NeoError(
		"CONFLICT",
		"A deploy of this app is running; try again when it is done",
	);

export function createDockerHandlers(
	deps: DockerOpsDeps,
): AgentHandlers<typeof DOCKER_OPS> {
	const locks = deps.stackLocks ?? NOTHING_RUNS;
	const driver = (): DockerDriver => {
		if (!deps.docker)
			throw new NeoError("UNAVAILABLE", "Docker is not set up on this box");
		return deps.docker;
	};
	/** The container with exactly this id, asked of Docker now. */
	const exact = async (id: string): Promise<ContainerRecord> => {
		const found = await driver().container(id);
		if (!found || found.id !== id)
			throw new NeoError("NOT_FOUND", "There is no such container");
		return found;
	};

	return {
		"docker.info": async () => {
			const info = await driver().info();
			return {
				serverVersion: cut(info.serverVersion, 64),
				composeVersion: cut(info.composeVersion, 64),
				firewallBackend:
					info.firewallBackend === null ? null : cut(info.firewallBackend, 64),
				rootDir: cut(info.rootDir, 1024),
				storageDriver: cut(info.storageDriver, 64),
				available: info.available,
			};
		},
		"docker.containers": async ({ project, all }) =>
			fit(
				(await driver().containers({ project, all })).map(containerWire),
				(c) => ({ ...c, labels: labelsOf(c.labels, owns) }),
			),
		"docker.container": async ({ id }) => {
			const found = await driver().container(id);
			return found && found.id === id ? containerWire(found) : null;
		},
		"docker.stats": async ({ ids }) => {
			const wanted = ids ? new Set(ids) : null;
			const stats = await driver().stats();
			return stats.filter((s) => !wanted || wanted.has(s.id)).slice(0, L.LIST);
		},
		"docker.images": async () =>
			fit(
				(await driver().images()).map((i) => ({
					id: cut(i.id, 80),
					repoTags: cutList(i.repoTags, 50, 512),
					repoDigests: cutList(i.repoDigests, 50, 600),
					sizeBytes: i.sizeBytes,
					createdAt: i.createdAt,
					...(i.labels ? { labels: labelsOf(i.labels) } : {}),
				})),
				({ labels: _labels, ...image }) => image,
			),
		"docker.volumes": async () =>
			fit(
				(await driver().volumes()).map((v) => ({
					name: cut(v.name, 255),
					driver: cut(v.driver, 64),
					labels: labelsOf(v.labels),
					mountpoint: cut(v.mountpoint, 1024),
					options: Object.fromEntries(
						Object.entries(v.options)
							.slice(0, 50)
							.map(([k, value]) => [cut(k, 256), cut(value, 1024)]),
					),
					createdAt: v.createdAt,
				})),
				(v) => ({ ...v, labels: labelsOf(v.labels, owns) }),
			),
		"docker.volume.sizes": async () =>
			Object.fromEntries(
				Object.entries(await driver().volumeSizes())
					.filter(([name]) => name.length <= 255)
					.slice(0, L.LIST),
			),
		"docker.networks": async () =>
			fit(
				(await driver().networks()).map((n) => ({
					id: cut(n.id, 80),
					name: cut(n.name, 255),
					driver: cut(n.driver, 64),
					internal: n.internal,
					subnets: n.subnets.slice(0, 10).map((s) => ({
						subnet: cut(s.subnet, 64),
						gateway: s.gateway === null ? null : cut(s.gateway, 64),
					})),
					labels: labelsOf(n.labels),
					containers: n.containers.slice(0, L.LIST).map((c) => ({
						id: cut(c.id, 80),
						ipv4: c.ipv4 === null ? null : cut(c.ipv4, 64),
					})),
				})),
				(n) => ({
					...n,
					labels: labelsOf(n.labels, owns),
					containers: n.containers.slice(0, 50),
				}),
			),
		"docker.disk": async () => await driver().diskUsage(),

		"docker.container.action": async ({ id, action }) => {
			const c = await exact(id);
			if (
				(action === "kill" || action === "remove") &&
				(await locks.busy({
					project: c.project,
					stackId: stackIdOf(c.labels),
				}))
			)
				throw busyRefusal();
			await driver().containerAction(id, action);
			return null;
		},
		"docker.image.remove": async ({ id }) => {
			await driver().removeImage(id);
			return null;
		},
		"docker.image.prune": async ({ all }) => {
			// no `keep`: the ids box 1 keeps are its own workers'; the labelled ones of this box stay by the driver's own rule
			const result = await driver().pruneImages({ all: all === true });
			return {
				reclaimedBytes: result.reclaimedBytes,
				removed: cutList(result.removed, L.LIST, 80),
			};
		},
		"docker.volume.remove": async ({ name }) => {
			const volume = (await driver().volumes()).find((v) => v.name === name);
			if (!volume) throw new NeoError("NOT_FOUND", "There is no such volume");
			const project = volume.labels["com.docker.compose.project"] ?? null;
			if (await locks.busy({ project, stackId: stackIdOf(volume.labels) }))
				throw busyRefusal();
			const used = (await driver().containers({ all: true })).some(
				(c) =>
					(project !== null && c.project === project) ||
					c.mounts?.some((m) => m.volume === name) === true,
			);
			if (used)
				throw new NeoError(
					"CONFLICT",
					"The volume is used by a container, or belongs to an app that has one",
				);
			await driver().removeVolume(name);
			return null;
		},
		"docker.exec": async ({ id, argv, workdir, timeoutMs, maxBytes }) => {
			await exact(id);
			const result = await driver().exec({
				container: id,
				argv,
				...(workdir === undefined ? {} : { workdir }),
				timeoutMs,
				maxBytes,
			});
			const stdout = fitText(result.stdout, BUDGET / 2);
			const stderr = fitText(result.stderr, BUDGET / 2);
			return {
				code: result.code,
				stdout,
				stderr,
				truncated: {
					stdout: result.truncated.stdout || stdout !== result.stdout,
					stderr: result.truncated.stderr || stderr !== result.stderr,
				},
				timedOut: result.timedOut,
			};
		},
		"docker.image.pull": async ({ ref, auth }, ctx) => {
			if (isLocalImageRef(ref))
				throw new NeoError("INVALID", "local images are built, not pulled");
			const secrets = new ValueRedactor();
			if (auth)
				secrets.learn([
					auth.password,
					Buffer.from(`${auth.username}:${auth.password}`).toString("base64"),
				]);
			const clean = (text: string): string => redact(secrets.apply(text));
			let second = 0;
			let sent = 0;
			try {
				const pulled = await driver().pullImage(ref, {
					...(auth ? { auth } : {}),
					signal: ctx.signal,
					onLine: (line) => {
						const now = Math.floor(Date.now() / 1000);
						if (now !== second) {
							second = now;
							sent = 0;
						}
						if (sent++ < PULL_LINES_PER_SEC)
							ctx.progress({ line: cut(clean(line), 1000) });
					},
				});
				return {
					digest: pulled.digest === null ? null : cut(pulled.digest, 100),
				};
			} catch (error) {
				if (error instanceof NeoError)
					throw new NeoError(error.code, clean(error.message));
				throw error;
			}
		},

		"docker.logs": async ({ ids, tail, since, follow }) => {
			// Docker names a line by what it was asked with; a driver may use the container's name
			const asked = new Map<string, string>();
			for (const id of ids) {
				const c = await exact(id);
				asked.set(id, id);
				asked.set(c.name, id);
			}
			const docker = driver();
			return {
				result: null,
				run: (io: StreamIo) =>
					sendLogs(docker, io, ids, asked, { tail, since, follow }),
			};
		},

		"docker.shell": async ({ id, cols, rows }) => {
			const c = await exact(id);
			if (c.state !== "running")
				throw new NeoError("CONFLICT", "The container is not running");
			const spawn = deps.shell;
			if (!spawn)
				throw new NeoError(
					"UNAVAILABLE",
					"Shells are not available on this box",
				);
			return {
				result: null,
				run: (io: StreamIo) => runShell(spawn(id, { cols, rows }), io),
			};
		},
	};
}

/** The lines of `ids` as JSON lines until the logs end or box 1 goes away; a flood is counted instead of sent. */
function sendLogs(
	docker: DockerDriver,
	io: StreamIo,
	ids: string[],
	asked: ReadonlyMap<string, string>,
	opts: { tail: number; since?: number; follow: boolean },
): Promise<void> {
	return new Promise<void>((resolve) => {
		const started = Date.now();
		let second = 0;
		let live = 0;
		let dropped = 0;
		let droppedOf = ids[0] as string;
		let over = false;
		const write = (record: unknown): void => {
			io.output.write(`${JSON.stringify(record)}\n`);
		};
		const tellDropped = (): void => {
			if (dropped === 0) return;
			write({
				id: droppedOf,
				stream: "stdout",
				at: Date.now(),
				text: `… ${dropped} lines left out`,
			});
			dropped = 0;
		};
		const handle = docker.logs(ids, opts, (line) => {
			const id = asked.get(line.container);
			if (!id || over) return;
			const now = Math.floor(Date.now() / 1000);
			if (now !== second) {
				tellDropped();
				second = now;
				live = 0;
			}
			// the history that was asked for is bounded by `tail`; only what is printed while it runs is rate limited
			if (
				io.output.writableLength > LOG_BACKLOG_BYTES ||
				(line.at > started && live++ >= L.LOG_LINES_PER_SEC)
			) {
				dropped++;
				droppedOf = id;
				return;
			}
			write({
				id,
				stream: line.stream,
				at: Math.floor(line.at),
				text: cut(line.text, L.LOG_LINE_CHARS),
			});
		});
		const ticker = setInterval(tellDropped, 1000);
		const finish = (complete: boolean): void => {
			if (over) return;
			over = true;
			clearInterval(ticker);
			if (complete) {
				tellDropped();
				write({ end: true });
			}
			handle.stop();
			resolve();
		};
		const gone = () => finish(false);
		handle.done.then(() => finish(true), gone);
		io.input.once("end", gone);
		io.input.once("close", gone);
		io.input.on("error", gone);
		io.input.resume();
		io.signal.addEventListener("abort", gone, { once: true });
	});
}

/** A shell under a pty, in frames: data both ways, the size from box 1, the exit code to box 1. It ends with the stream. */
function runShell(
	pty: ReturnType<ContainerShellOptions["spawnShell"]>,
	io: StreamIo,
): Promise<void> {
	return new Promise<void>((resolve) => {
		let over = false;
		const finish = (): void => {
			if (over) return;
			over = true;
			try {
				pty.kill();
			} catch {
				// it is gone already
			}
			resolve();
		};
		const frames = new FrameDecoder();
		pty.onData((data) => {
			if (over) return;
			for (const frame of dataFrames(chunkOf(data)))
				if (!io.output.write(frame)) {
					pty.pause();
					io.output.once("drain", () => pty.resume());
				}
		});
		pty.onExit(({ exitCode }) => {
			if (over) return;
			over = true;
			io.output.write(exitFrame(exitCode));
			resolve();
		});
		io.input.on("data", (chunk: Buffer) => {
			if (over) return;
			try {
				for (const frame of frames.push(chunk)) {
					if (frame.type === "data") writePty(pty, frame.data);
					else if (frame.type === "resize") {
						const size = decodeResize(frame.data);
						if (!size) return finish();
						pty.resize(size.cols, size.rows);
					} else return finish();
				}
			} catch {
				finish();
			}
		});
		io.input.once("end", finish);
		io.input.once("close", finish);
		io.input.on("error", finish);
		io.signal.addEventListener("abort", finish, { once: true });
	});
}

/** Docker's events on the control session, cut to what a line takes. */
export function dockerEvents(
	docker: DockerDriver | undefined,
): AgentEvents | null {
	if (!docker) return null;
	return {
		subscribe: (push) =>
			docker.watch((event: DockerEvent) =>
				push(
					DOCKER_EVENT_TOPIC,
					event.type === "resync"
						? event
						: {
								type: event.type,
								action: cut(event.action, 64),
								id: cut(event.id, 255),
								name: event.name === null ? null : cut(event.name, 255),
								project:
									event.project === null ? null : cut(event.project, 128),
								at: Math.max(0, Math.floor(event.at)),
							},
				),
			),
	};
}
