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
import type { AgentEvents, AgentHandlers } from "./session.js";
import { NO_STACK_LOCKS, type StackLocks } from "./stack-locks.js";
import {
	createDockerDriverLookup,
	createDockerStreamHandlers,
} from "./stream-ops.js";

// The `docker.*` operations of the agent, answered by the box's own Docker. Box 1 is not trusted to have checked anything: the
// arguments were checked against the schemas, and here each operation looks at the box itself before it changes something.
// Everything that leaves is cut to the limits of @neo/shared/box-docker, so that one odd container cannot make a list unreadable.

const L = BOX_DOCKER_LIMITS;

export interface DockerOpsDeps {
	/** The box's Docker. Without it (a box without Docker by choice) every operation says so. */
	docker?: DockerDriver;
	/** Asked at every call: Docker may be started or installed while a session is open. Default: it is there. */
	dockerHere?: () => boolean;
	/** What keeps an action here and an apply of the same app apart (./stack-locks.ts). Default: no apply exists. */
	stackLocks?: StackLocks;
	/** Removes the folders with a registry login that a killed pull left behind; run before every pull. */
	sweepLogins?: () => Promise<void>;
	/** `docker exec -it` of a container under a pseudo-terminal. */
	shell?: ContainerShellOptions["spawnShell"];
}

/** Room for one answer: a line, less what surrounds the result. */
const BUDGET = AGENT_MAX_LINE_BYTES - 4096;
const PULL_LINES_PER_SEC = 20;

const cut = (text: string, max: number): string =>
	text.length > max ? text.slice(0, max) : text;
/** How many tags of an image `docker.images` sends. */
const IMAGE_TAGS = 50;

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

/**
 * At most `LIST` entries that fit a line: first the entries are made slim, then the last ones are left out, and a last row says
 * how many (`LeftOutRow`; it takes one of the `LIST` places).
 */
function fit<T>(items: T[], slim: (item: T) => T): (T | { leftOut: number })[] {
	const whole = items.length <= L.LIST;
	if (whole && bytesOf(items) <= BUDGET) return items;
	const listed = items.slice(0, whole ? L.LIST : L.LIST - 1);
	if (!whole && bytesOf(listed) <= BUDGET - 64)
		return [...listed, { leftOut: items.length - listed.length }];
	const small = listed.map(slim);
	let total = 2;
	let fits = 0;
	for (; fits < small.length; fits++) {
		total += bytesOf(small[fits]) + 1;
		if (total > BUDGET - 64) break;
	}
	const kept = small.slice(0, fits);
	return items.length === fits
		? kept
		: [...kept, { leftOut: items.length - fits }];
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

export function createDockerHandlers(
	deps: DockerOpsDeps,
): AgentHandlers<typeof DOCKER_OPS> {
	const locks = deps.stackLocks ?? NO_STACK_LOCKS;
	const { driver, exact } = createDockerDriverLookup(
		deps.docker,
		deps.dockerHere,
	);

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
					repoTags: cutList(i.repoTags, IMAGE_TAGS, 512),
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
			const act = () => driver().containerAction(id, action);
			// an apply of the app runs `compose` on these containers: nothing else touches them meanwhile
			await (c.project === null
				? act()
				: locks.app(c.project, act, undefined, "shared"));
			return null;
		},
		"docker.image.remove": async ({ id }) => {
			await locks.images("exclusive", () => driver().removeImage(id));
			return null;
		},
		"docker.image.prune": async ({ all, only }) => {
			// no `keep`: the ids box 1 keeps are its own workers'; the labelled ones of this box stay by the driver's own rule
			const result = await locks.images("exclusive", async () => {
				// `only` names what was shown: an image whose tags the list cut was not shown whole
				const cutOff = new Set(
					only?.length
						? (await driver().images())
								.filter((i) => i.repoTags.length > IMAGE_TAGS)
								.map((i) => i.id)
						: [],
				);
				return driver().pruneImages({
					all: all === true,
					...(only ? { only: only.filter((id) => !cutOff.has(id)) } : {}),
				});
			});
			return {
				reclaimedBytes: result.reclaimedBytes,
				removed: cutList(result.removed, L.LIST, 80),
			};
		},
		"docker.volume.remove": async ({ name }) => {
			const volume = (await driver().volumes()).find((v) => v.name === name);
			if (!volume) throw new NeoError("NOT_FOUND", "There is no such volume");
			const project = volume.labels["com.docker.compose.project"] ?? null;
			// the look and the removal are one step, which no apply of its app splits
			const remove = async (): Promise<void> => {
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
			};
			await (project === null
				? remove()
				: locks.app(project, remove, undefined, "shared"));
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
			await deps.sweepLogins?.();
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

		...createDockerStreamHandlers(deps),
	};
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
