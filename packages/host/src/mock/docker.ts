import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
	isDockerImageRef,
	isLocalImageRef,
	NEO_WORKER_IMAGE_LABELS,
	NeoError,
} from "@neo/shared";
import { stringify as toYaml } from "yaml";
import { composeArgv } from "../docker/compose.js";
import {
	assertBuildSpec,
	assertDockerId,
	assertDockerName,
	assertImageId,
	assertLocalImageTag,
} from "../docker/ids.js";
import { runOnceArgv } from "../docker/run-args.js";
import { runOnceHostFlags } from "../docker/run-once-options.js";
import { type VolumeReadSpec, volumeReadArgs } from "../docker/volume-read.js";
import type {
	ComposeModel,
	ComposeProject,
	ComposeRunner,
	ContainerMount,
	ContainerRecord,
	ContainerSecurity,
	ContainerStats,
	DockerDriver,
	DockerEvent,
	DockerInfo,
	ExecSpec,
	ImageRecord,
	NetworkRecord,
	NetworkSpec,
	RunOnceSpec,
	VolumeRecord,
	VolumeSpec,
} from "../ports.js";
import { shellQuote } from "../quote.js";
import { buildModel } from "./compose-model.js";
import { MOCK_DATA_LABEL, MockDataTrees } from "./data-copy.js";
import {
	BOX2_SEED,
	fakeId,
	MOCK_BUSYBOX,
	mockRemoteDigest,
	PROXY_SUBNET,
	SEED_CONTAINERS,
	SEED_IMAGE_UPDATES,
	SEED_IMAGES,
	SEED_NETWORKS,
	SEED_VOLUMES,
	sizeOf,
	TRACKER_LOG_LINES,
	volumeBytes,
} from "./docker-seed.js";
import { mockExec } from "./exec.js";
import { demoMedia } from "./volume-demo.js";
import { type MockVolumeFiles, mockVolumeRead } from "./volume-read.js";

export interface MockDockerOptions {
	clock?: () => number;
	/** Milliseconds a container stays `created` before it runs (0: at once). */
	transitionMs?: number;
	/**
	 * Tags (`repo:tag`) whose updated digest (`mockRemoteDigest`) is a bad release: a container made from it reports health
	 * `unhealthy`. Default: the comma-separated `NEO_MOCK_UNHEALTHY_IMAGES`, read once when the mock is made.
	 */
	unhealthyImages?: string[];
	/** The dummy of a second box: a small set of containers of its own, instead of the click dummy's. */
	seed?: "box-2";
	/**
	 * More to look at in Files > Volumes (the dev server and its spec): a single container with a named and an unnamed
	 * volume, a NAS volume of the share `media`, mounts and files for a database. Not part of the seed, which tests count.
	 */
	demoVolumes?: boolean;
}

export type MockDocker = DockerDriver & {
	/** Restores the seed. */
	reset(): void;
	/** A bind source below `path` does not exist while `down` is true (the NAS is away): `up` fails like Docker. */
	setNasDown(path: string, down: boolean): void;
	/** Makes `ref` pullable (the fixture registry of the contract suite). */
	addRegistryImage(ref: string): void;
	/** The `runOnce` calls so far (4.4's tests inspect them). */
	runOnceCalls: RunOnceSpec[];
	/** The `exec` calls that reached a running container so far. */
	execCalls: ExecSpec[];
	/** The `execStream` calls that reached a running container so far (container and argv). */
	execStreamCalls: { container: string; argv: string[] }[];
	/** What a volume holds for `readVolume` (paths from the volume's top; see `MockVolumeFiles`). */
	setVolumeFiles(volume: string, files: MockVolumeFiles): void;
	/** The `readVolume` calls so far. */
	readVolumeCalls: VolumeReadSpec[];
	/** What the program that copies apps' data finds and leaves behind (`runOnce` with its label). */
	dataTrees: MockDataTrees;
	/** How many `readVolume` processes were killed before they ended. */
	volumeReadKills: { count: number };
	/**
	 * Docker's daemon starts anew, after a power cut or by hand. As the real one it starts by itself what has run before and has
	 * `restart: always`, also when it was stopped, and `unless-stopped` or `on-failure` where they say so. One that never ran stays off.
	 */
	restartDaemon(): void;
	/** Told after each step by which `up` replaces a container: a test that never answers cuts Compose off there. */
	replacing: {
		at:
			| ((
					step: "create" | "remove" | "rename",
					service: string,
			  ) => Promise<void>)
			| null;
	};
};

interface Ctr {
	id: string;
	name: string;
	project: string | null;
	service: string | null;
	image: string;
	/** The id of the image the container was created from; a later move of the tag does not change it. */
	imageId: string;
	state: ContainerRecord["state"];
	health: ContainerRecord["health"];
	exitCode: number | null;
	startedAt: number | null;
	restartCount: number;
	ports: string[];
	networks: Map<string, string | null>;
	labels: Record<string, string>;
	volumes: Set<string>;
	/** What `docker inspect` would list under `Mounts`. */
	mounts: ContainerMount[];
	/** What `docker inspect` would list of its privileges. */
	security: ContainerSecurity;
	cpuPercent: number | null;
	memoryBytes: number | null;
	configHash: string;
	/** The `restart` of the compose file, and whether it was stopped by a call. */
	restart?: string;
	stopped?: boolean;
	lines: { at: number; stream: "stdout" | "stderr"; text: string }[];
	/** The text a followed container prints once a second. */
	loop: string;
}

/** A container with Docker's defaults (no privileges added); `network` is the name of its first network. */
function plainSecurity(network: string): ContainerSecurity {
	return {
		privileged: false,
		capAdd: [],
		networkMode: network,
		pidMode: "",
		ipcMode: "private",
		utsMode: "",
		usernsMode: "",
		devices: [],
		securityOpt: [],
		user: "",
	};
}

/** What `docker inspect` would say of a container made from this compose service (the keys that widen what it may do). */
function securityOfService(
	svc: Record<string, unknown>,
	firstNetwork: string,
): ContainerSecurity {
	const text = (v: unknown) => (typeof v === "string" ? v : "");
	const list = (v: unknown) =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
	return {
		privileged: svc.privileged === true,
		capAdd: list(svc.cap_add),
		networkMode: text(svc.network_mode) || firstNetwork,
		pidMode: text(svc.pid),
		ipcMode: text(svc.ipc) || "private",
		utsMode: text(svc.uts),
		usernsMode: text(svc.userns_mode),
		devices: list(svc.devices).map((d) => d.split(":")[0] ?? d),
		securityOpt: list(svc.security_opt),
		user: text(svc.user),
	};
}

interface Net {
	id: string;
	name: string;
	driver: string;
	internal: boolean;
	subnet: string | null;
	gateway: string | null;
	labels: Record<string, string>;
	system: boolean;
	nextHost: number;
}

interface Img {
	id: string;
	repoTags: string[];
	repoDigests: string[];
	sizeBytes: number;
	createdAt: number;
	labels?: Record<string, string>;
}

interface Vol {
	name: string;
	driver: string;
	labels: Record<string, string>;
	options: Record<string, string>;
	createdAt: number;
	sizeBytes: number;
}

/** What the app templates and the App Store's one-shot start from; the mock registry has them without a seeded image. */
const APP_BASE_IMAGES = ["node:26-alpine", "nginx:alpine", "busybox:1.37.0"];

const withTag = (ref: string): string => {
	const noDigest = ref.split("@")[0] ?? ref;
	const lastSlash = noDigest.lastIndexOf("/");
	return noDigest.indexOf(":", lastSlash + 1) === -1
		? `${noDigest}:latest`
		: noDigest;
};

const cidrBase = (cidr: string): [number, number] => {
	const [ip = "", bits = "16"] = cidr.split("/");
	const n = ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
	const size = 2 ** (32 - Number(bits));
	return [n, n + size - 1];
};
const overlaps = (a: string, b: string): boolean => {
	const [a0, a1] = cidrBase(a);
	const [b0, b1] = cidrBase(b);
	return a0 <= b1 && b0 <= a1;
};
const intToIp = (n: number): string =>
	[n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

/** The echo lines of `sh -c "echo a; echo b; sleep 3600"` and the text of a `while true; do echo x; ...` loop. */
function scriptOutput(command: unknown): {
	lines: string[];
	loop: string | null;
} {
	const script =
		Array.isArray(command) && command[1] === "-c"
			? String(command[2] ?? "")
			: "";
	const loop = /while true; do echo ([^;]+);/.exec(script)?.[1] ?? null;
	const lines = loop
		? []
		: [...script.matchAll(/echo ([^;]+)(?:;|$)/g)].map((m) =>
				(m[1] as string).trim(),
			);
	return { lines, loop };
}

const VOLUME_HASH = "com.docker.compose.config-hash";

export function createMockDocker(options: MockDockerOptions = {}): MockDocker {
	const clock = options.clock ?? Date.now;
	const transitionMs = options.transitionMs ?? 0;
	const unhealthyTags = new Set(
		(
			options.unhealthyImages ??
			(process.env.NEO_MOCK_UNHEALTHY_IMAGES ?? "").split(",")
		)
			.map((t) => t.trim())
			.filter(Boolean)
			.map(withTag),
	);

	const containers = new Map<string, Ctr>();
	const images = new Map<string, Img>();
	const volumes = new Map<string, Vol>();
	const networks = new Map<string, Net>();
	const registry = new Set<string>();
	const nasDown = new Set<string>();
	const listeners = new Set<(e: DockerEvent) => void>();
	const timers = new Set<ReturnType<typeof setTimeout>>();
	const followers = new Set<ReturnType<typeof setInterval>>();
	const runOnceCalls: RunOnceSpec[] = [];
	const execCalls: ExecSpec[] = [];
	const execStreamCalls: { container: string; argv: string[] }[] = [];
	const readVolumeCalls: VolumeReadSpec[] = [];
	const volumeFiles = new Map<string, MockVolumeFiles>();
	const killed = { count: 0 };
	const replacing: MockDocker["replacing"] = { at: null };
	const dataTrees = new MockDataTrees((name) => {
		const vol = volumes.get(name);
		return vol
			? { bytes: vol.sizeBytes, device: vol.options.device ?? null }
			: null;
	});
	let counter = 0;

	/** Who listens with `follow`. The daemon's own start ends what they are told live. */
	const liveFollowers = new Set<{
		onEvent(e: DockerEvent): void;
		end(): void;
	}>();
	const emit = (event: DockerEvent) => {
		for (const f of liveFollowers) f.onEvent(event);
		for (const listener of [...listeners])
			queueMicrotask(() => listener(event));
	};
	const emitContainer = (action: string, c: Ctr) =>
		emit({
			type: "container",
			action,
			id: c.id,
			name: c.name,
			project: c.project,
			at: clock(),
		});

	function addImage(ref: string, megabytes: number, digestSeed = ref): Img {
		const tag = withTag(ref);
		const existing = [...images.values()].find((i) => i.repoTags.includes(tag));
		if (existing) return existing;
		const repo = tag.slice(0, tag.lastIndexOf(":"));
		const image: Img = {
			id: `sha256:${fakeId(`image:${digestSeed}`)}`,
			repoTags: [tag],
			repoDigests: [`${repo}@sha256:${fakeId(`digest:${digestSeed}`)}`],
			sizeBytes: sizeOf(megabytes),
			createdAt: clock() - 14 * 86_400_000,
		};
		images.set(image.id, image);
		return image;
	}

	/** Puts `tag` on `image` and takes it off any other image, as `docker tag` and `docker build -t` do. */
	function moveTag(image: Img, tag: string): void {
		for (const other of images.values())
			if (other !== image && other.repoTags.includes(tag))
				other.repoTags = other.repoTags.filter((t) => t !== tag);
		if (!image.repoTags.includes(tag)) image.repoTags.push(tag);
		emit({
			type: "image",
			action: "tag",
			id: image.id,
			name: tag,
			project: null,
			at: clock(),
		});
	}

	/** The next /24 of the mock's pool that no network uses. */
	function freeSubnet(): string | null {
		for (let i = 0; i < 256; i++) {
			const candidate = `172.23.${i}.0/24`;
			if (
				![...networks.values()].some(
					(x) => x.subnet && overlaps(x.subnet, candidate),
				)
			)
				return candidate;
		}
		return null;
	}

	function addNetwork(spec: {
		name: string;
		subnet: string | null;
		gateway?: string | null;
		internal?: boolean;
		labels?: Record<string, string>;
		system?: boolean;
		driver?: string;
	}): Net {
		const net: Net = {
			id: fakeId(`network:${spec.name}`, 64),
			name: spec.name,
			driver: spec.driver ?? "bridge",
			internal: spec.internal ?? false,
			subnet: spec.subnet,
			gateway: spec.gateway ?? null,
			labels: spec.labels ?? {},
			system: spec.system ?? false,
			nextHost: 2,
		};
		if (spec.subnet && !net.gateway) {
			const [first] = cidrBase(spec.subnet);
			net.gateway = intToIp(first + 1);
		}
		networks.set(net.name, net);
		return net;
	}

	function addVolume(
		name: string,
		labels: Record<string, string>,
		sizeBytes = 0,
	): Vol {
		const existing = volumes.get(name);
		if (existing) return existing;
		const vol: Vol = {
			name,
			driver: "local",
			labels,
			options: {},
			createdAt: clock(),
			sizeBytes,
		};
		volumes.set(name, vol);
		emit({
			type: "volume",
			action: "create",
			id: name,
			name,
			project: labels["com.docker.compose.project"] ?? null,
			at: clock(),
		});
		return vol;
	}

	function addressIn(net: Net, wanted: string | null): string | null {
		if (!net.subnet) return null;
		if (wanted) return wanted;
		const [first] = cidrBase(net.subnet);
		return intToIp(first + net.nextHost++);
	}

	function seed() {
		for (const t of timers) clearTimeout(t);
		timers.clear();
		for (const f of followers) clearInterval(f);
		followers.clear();
		containers.clear();
		images.clear();
		volumes.clear();
		networks.clear();
		registry.clear();
		// the base images of the app templates (apps/server/templates): a dev stack and a release of the mock host pull them
		for (const ref of APP_BASE_IMAGES) registry.add(withTag(ref));
		nasDown.clear();
		runOnceCalls.length = 0;
		execCalls.length = 0;
		execStreamCalls.length = 0;
		readVolumeCalls.length = 0;
		volumeFiles.clear();
		dataTrees.clear();
		killed.count = 0;
		counter = 0;
		const now = clock();

		const second = options.seed === "box-2" ? BOX2_SEED : null;
		// the image of the new-stack starter file: the second box has no copy of it and pulls it
		if (second) registry.add(MOCK_BUSYBOX);
		for (const [repo, tag, mb] of second?.images ?? SEED_IMAGES)
			addImage(`${repo}:${tag}`, mb);

		addNetwork({
			name: "bridge",
			subnet: "172.17.0.0/16",
			gateway: "172.17.0.1",
			system: true,
		});
		addNetwork({ name: "host", subnet: null, system: true, driver: "host" });
		addNetwork({ name: "none", subnet: null, system: true, driver: "null" });
		for (const [name, subnet, stack] of second?.networks ?? SEED_NETWORKS)
			addNetwork({
				name,
				subnet,
				labels: stack ? { "com.docker.compose.project": stack } : {},
			});
		addNetwork({
			name: "neo-proxy",
			subnet: PROXY_SUBNET,
			gateway: "172.30.0.1",
			internal: true,
			labels: { "dev.neo.managed": "1" },
		});

		for (const [name, stack, gb] of second?.volumes ?? SEED_VOLUMES) {
			volumes.set(name, {
				name,
				driver: "local",
				labels: stack ? { "com.docker.compose.project": stack } : {},
				options: {},
				createdAt: now - 20 * 86_400_000,
				sizeBytes: volumeBytes(gb),
			});
		}

		// something to look at in the volume browser (demos and e2e)
		if (!second)
			volumeFiles.set("jellyfin_config", {
				"/config/system.xml": "<system/>\n",
				"/config/secrets.env": "JELLYFIN_TOKEN=demo\n",
				"/cache/readme.txt": "cache folder\n",
				"/latest": { type: "link" },
			});

		for (const s of second?.containers ?? SEED_CONTAINERS) {
			const net = networks.get(`${s.project}_default`);
			const id = fakeId(`container:${s.name}`, 64);
			const startedAt = s.upMs === null ? null : now - s.upMs;
			const lines =
				s.project === "tracker" && s.service === "app"
					? TRACKER_LOG_LINES.map((text, i) => ({
							at: now - (TRACKER_LOG_LINES.length - i) * 20_000,
							stream: "stdout" as const,
							text,
						}))
					: [
							{
								at: (startedAt ?? now) + 1,
								stream: "stdout" as const,
								text: `${s.service} starting`,
							},
							{
								at: (startedAt ?? now) + 2,
								stream: "stdout" as const,
								text: `${s.service} ready`,
							},
						];
			containers.set(id, {
				id,
				name: s.name,
				project: s.project,
				service: s.service,
				image: s.image,
				imageId:
					localImage(s.image)?.id ?? `sha256:${fakeId(`image:${s.image}`)}`,
				state: s.state,
				health: s.health,
				exitCode: s.exitCode ?? null,
				startedAt,
				restartCount: s.restartCount ?? 0,
				ports: s.ports,
				networks: new Map([
					[`${s.project}_default`, net ? addressIn(net, null) : null],
				]),
				labels: {
					"com.docker.compose.project": s.project,
					"com.docker.compose.service": s.service,
					"com.docker.compose.container-number": "1",
				},
				volumes: new Set(),
				mounts: (s.mounts ?? []).map((m) => ({ ...m })),
				security: plainSecurity(`${s.project}_default`),
				cpuPercent: s.cpuPercent,
				memoryBytes: s.memoryBytes,
				configHash: "seed",
				lines,
				loop: "still running",
			});
		}

		if (options.demoVolumes) demoVolumes(now);
	}

	function demoVolumes(now: number) {
		const unnamed = fakeId("volume:syncthing-data");
		const add = (
			name: string,
			labels: Record<string, string>,
			bytes: number,
			driverOpts: Record<string, string> = {},
		) =>
			volumes.set(name, {
				name,
				driver: "local",
				labels,
				options: driverOpts,
				createdAt: now - 20 * 86_400_000,
				sizeBytes: bytes,
			});
		add("syncthing-config", {}, 48_000_000);
		add(unnamed, { "com.docker.volume.anonymous": "" }, 2_100_000_000);
		add(
			"jellyfin_media",
			{ "com.docker.compose.project": "jellyfin", "dev.neo.nas": "media" },
			0,
			{
				type: "nfs",
				o: "addr=192.168.1.10",
				device: ":/volume1/media/Films",
			},
		);
		const volumeMount = (volume: string, target: string): ContainerMount => ({
			type: "volume",
			source: `/var/lib/docker/volumes/${volume}/_data`,
			target,
			rw: true,
			volume,
		});
		const mounted: Record<string, ContainerMount> = {
			jellyfin: volumeMount("jellyfin_media", "/media"),
			immich_postgres: volumeMount("immich_pgdata", "/var/lib/postgresql/data"),
			immich_machine_learning: volumeMount("immich_model-cache", "/cache"),
		};
		for (const c of containers.values()) {
			const more = mounted[c.name];
			if (more) c.mounts.push(more);
		}
		const id = fakeId("container:syncthing");
		containers.set(id, {
			id,
			name: "syncthing",
			project: null,
			service: null,
			image: "syncthing/syncthing:1.29",
			imageId: `sha256:${fakeId("image:syncthing/syncthing:1.29")}`,
			state: "running",
			health: null,
			exitCode: null,
			startedAt: now - 3 * 86_400_000,
			restartCount: 0,
			ports: [],
			networks: new Map([["bridge", null]]),
			labels: {},
			volumes: new Set(),
			mounts: [
				volumeMount("syncthing-config", "/config"),
				volumeMount(unnamed, "/var/syncthing/data"),
			],
			security: plainSecurity("bridge"),
			cpuPercent: 0.2,
			memoryBytes: 61_000_000,
			configHash: "seed",
			lines: [],
			loop: "still running",
		});
		volumeFiles.set("immich_pgdata", {
			"/base": { type: "dir" },
			"/global": { type: "dir" },
			"/pg_wal": { type: "dir" },
			"/PG_VERSION": "16\n",
			"/pg_hba.conf": "local all all trust\n",
			"/postgresql.conf": "max_connections = 100\n",
		});
		volumeFiles.set("syncthing-config", {
			"/index-v0.14.0.db/CURRENT": "MANIFEST-000000\n",
			"/config.xml": "<configuration/>\n",
			"/secrets.env": "API_KEY=demo\n",
			"/latest": { type: "link" },
			...demoMedia("/media"),
		});
	}
	seed();

	// ---- records ----

	const record = (c: Ctr): ContainerRecord => ({
		id: c.id,
		name: c.name,
		stack: null,
		project: c.project,
		service: c.service,
		image: c.image,
		state: c.state,
		health: c.health,
		exitCode: c.exitCode,
		startedAt: c.startedAt,
		restartCount: c.restartCount,
		ports: [...c.ports],
		networks: [...c.networks].map(([name, ip]) => ({ name, ip })),
		labels: { ...c.labels },
		imageId: c.imageId,
		mounts: c.mounts.map((m) => ({ ...m })),
		security: {
			...c.security,
			capAdd: [...c.security.capAdd],
			devices: [...c.security.devices],
			securityOpt: [...c.security.securityOpt],
		},
	});

	/** A container uses the image it was created from, whatever the tag points to now. */
	const imageUsed = (img: Img): Ctr | undefined =>
		[...containers.values()].find((c) => c.imageId === img.id);

	// ---- compose ----

	function readProject(p: ComposeProject, interpolate: boolean) {
		const read = (file: string) => {
			const path = isAbsolute(file) ? file : join(p.directory, file);
			try {
				return {
					name: file.split("/").pop() ?? file,
					text: readFileSync(path, "utf8"),
				};
			} catch {
				throw new NeoError(
					"INVALID",
					`open ${path}: no such file or directory`,
				);
			}
		};
		const envFiles = p.envFiles.flatMap((file) => {
			try {
				return [
					readFileSync(
						isAbsolute(file) ? file : join(p.directory, file),
						"utf8",
					),
				];
			} catch {
				return [];
			}
		});
		return buildModel({
			name: p.name,
			directory: p.directory,
			files: p.files.map(read),
			envFiles,
			interpolate,
		});
	}

	const objectOf = (value: unknown): Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};

	function networkName(
		model: ComposeModel,
		project: string,
		key: string,
	): string {
		const def = objectOf(model.networks?.[key]);
		if (typeof def.name === "string" && def.name) return def.name;
		return def.external ? key : `${project}_${key}`;
	}

	function volumeName(
		model: ComposeModel,
		project: string,
		key: string,
	): string {
		const def = objectOf(model.volumes?.[key]);
		if (typeof def.name === "string" && def.name) return def.name;
		return def.external ? key : `${project}_${key}`;
	}

	/**
	 * What Compose 5 does about the volumes before it makes containers (`pkg/compose/reconcile.go`, `reconcileVolumes`). It finds a volume by
	 * the labels for project and key, the one with the wanted name before any other. One without the hash of its definition is taken as it is,
	 * also when its name is another one: the wanted volume is not made then.
	 */
	function reconcileVolumes(
		model: ComposeModel,
		project: string,
		keys: Iterable<string>,
	): void {
		for (const key of [...new Set(keys)].sort()) {
			const def = objectOf(model.volumes?.[key]);
			if (def.external) continue;
			const name = volumeName(model, project, key);
			const texts = (of: unknown) =>
				Object.fromEntries(
					Object.entries(objectOf(of)).map(([k, x]) => [k, String(x ?? "")]),
				);
			const options = texts(def.driver_opts);
			const hash = createHash("sha256")
				.update(JSON.stringify([name, options, texts(def.labels)]))
				.digest("hex");
			const known = [...volumes.values()]
				.filter(
					(v) =>
						v.labels["com.docker.compose.project"] === project &&
						v.labels["com.docker.compose.volume"] === key,
				)
				.sort((a, b) => (a.name < b.name ? -1 : 1));
			const seen =
				known.find((v) => v.name === name) ?? known[0] ?? volumes.get(name);
			const has = seen?.labels[VOLUME_HASH] ?? "";
			if (seen && (has === "" || has === hash)) continue;
			// the same name with another definition: Compose asks whether to delete it, and nobody says yes
			if (seen?.name === name) continue;
			// by a name it knows Docker answers with the volume that is there, as it is
			const taken = volumes.has(name);
			const made = addVolume(name, {
				...texts(def.labels),
				"com.docker.compose.project": project,
				"com.docker.compose.volume": key,
				[VOLUME_HASH]: hash,
			});
			if (!taken) made.options = options;
		}
	}

	/** A local image by tag, or (`repo@sha256:...`) by the digest it was pulled with, as Docker resolves a pin. */
	function localImage(ref: string): Img | undefined {
		const digest = /@(sha256:[a-f0-9]{64})$/.exec(ref)?.[1];
		if (digest)
			return [...images.values()].find((i) =>
				i.repoDigests.some((d) => d.endsWith(`@${digest}`)),
			);
		const tag = withTag(ref);
		return [...images.values()].find((i) => i.repoTags.includes(tag));
	}

	function ensureImage(
		ref: string,
		pull: "missing" | "always" | "never",
	): void {
		const tag = withTag(ref);
		const local = localImage(ref);
		if (isLocalImageRef(ref)) {
			// `local/` is Docker Hub's namespace as far as Docker knows: it can be used from the store, never pulled
			if (local && pull !== "always") return;
			throw new NeoError(
				"NOT_FOUND",
				local
					? `image ${ref} not found or private: pull access denied, repository does not exist`
					: `image ${ref} not found or private: no such image`,
			);
		}
		if (local && pull !== "always") return;
		if (registry.has(tag) || registry.has(ref)) {
			addImage(ref, 5);
			return;
		}
		if (local) return;
		throw new NeoError("NOT_FOUND", `image ${ref} not found or private`);
	}

	function publishedPorts(service: Record<string, unknown>): string[] {
		const out: string[] = [];
		for (const raw of Array.isArray(service.ports) ? service.ports : []) {
			const port = objectOf(raw);
			const proto = String(port.protocol ?? "tcp");
			if (port.published !== undefined && port.published !== "")
				out.push(
					`${String(port.host_ip ?? "0.0.0.0")}:${String(port.published)}->${String(port.target)}/${proto}`,
				);
			else out.push(`${String(port.target)}/${proto}`);
		}
		for (const e of Array.isArray(service.expose) ? service.expose : [])
			out.push(`${String(e)}/tcp`);
		return out;
	}

	function removeContainer(c: Ctr) {
		containers.delete(c.id);
		emitContainer("die", c);
		emitContainer("destroy", c);
	}

	function startContainer(c: Ctr) {
		c.state = "running";
		c.stopped = false;
		c.exitCode = null;
		c.startedAt = Math.max(clock(), (c.startedAt ?? 0) + 1);
		c.cpuPercent = c.cpuPercent ?? 0.1;
		c.memoryBytes = c.memoryBytes ?? 8 * 1024 * 1024;
		emitContainer("start", c);
	}

	function configHashOf(
		service: Record<string, unknown>,
		envKey: string,
	): string {
		return fakeId(JSON.stringify(service) + envKey, 16);
	}

	const compose: ComposeRunner = {
		// nothing here is limited
		async closedBuildInput() {
			return null;
		},

		async config(p, opts) {
			return readProject(p, opts.interpolate);
		},

		async mergedText(p) {
			return toYaml(readProject(p, false).model, { lineWidth: 0 });
		},

		async up(p, opts) {
			const { model } = readProject(p, true);
			const wanted = Object.keys(model.services).filter(
				(n) => !opts.services || opts.services.includes(n),
			);
			// External networks and volumes must exist; the others are created.
			for (const key of Object.keys(model.networks ?? {})) {
				const def = objectOf(model.networks?.[key]);
				const name = networkName(model, p.name, key);
				if (def.external) {
					if (!networks.has(name))
						throw new NeoError(
							"NOT_FOUND",
							`network ${name} declared as external, but could not be found`,
						);
				}
			}
			reconcileVolumes(
				model,
				p.name,
				wanted.flatMap((n) => {
					const of = model.services[n]?.volumes;
					return (Array.isArray(of) ? of : []).flatMap((raw) => {
						const { type, source } = objectOf(raw);
						return type === "volume" && typeof source === "string" && source
							? [source]
							: [];
					});
				}),
			);
			const usedKeys = new Set<string>();
			for (const n of wanted) {
				const svc = model.services[n] ?? {};
				const keys = Object.keys(objectOf(svc.networks));
				for (const k of keys.length ? keys : ["default"]) usedKeys.add(k);
			}
			for (const key of usedKeys) {
				const def = objectOf(model.networks?.[key]);
				const name = networkName(model, p.name, key);
				if (!networks.has(name)) {
					if (def.external)
						throw new NeoError(
							"NOT_FOUND",
							`network ${name} declared as external, but could not be found`,
						);
					let subnet: string | null = null;
					for (let i = 0; i < 256 && !subnet; i++) {
						const candidate = `172.23.${i}.0/24`;
						if (
							![...networks.values()].some(
								(x) => x.subnet && overlaps(x.subnet, candidate),
							)
						)
							subnet = candidate;
					}
					const labels = {
						...Object.fromEntries(
							Object.entries(objectOf(def.labels)).map(([k, v]) => [
								k,
								String(v),
							]),
						),
						"com.docker.compose.project": p.name,
						"com.docker.compose.network": key,
					};
					addNetwork({ name, subnet, internal: Boolean(def.internal), labels });
					emit({
						type: "network",
						action: "create",
						id: name,
						name,
						project: p.name,
						at: clock(),
					});
				}
			}
			for (const n of wanted) {
				const svc = model.services[n] ?? {};
				const image = String(svc.image ?? `${p.name}-${n}`);
				// a service's own `pull_policy: never` holds whatever the command asks for
				const pull = svc.pull_policy === "never" ? "never" : opts.pull;
				if (svc.build === undefined || svc.image !== undefined)
					ensureImage(image, pull);
				else addImage(image, 50);
				const imageId =
					localImage(image)?.id ?? `sha256:${fakeId(`image:${image}`)}`;
				opts.onLine(` Container ${p.name}-${n}-1  Creating`);

				const volumeNames = new Set<string>();
				const mounts: ContainerMount[] = [];
				// Compose hands the unnamed volume of the container it replaces to the new one
				const previous = [...containers.values()].find(
					(c) => c.project === p.name && c.service === n,
				);
				const unnamedAt = (target: string): string => {
					const kept = previous?.mounts.find(
						(m) =>
							m.target === target &&
							m.volume !== null &&
							volumes.get(m.volume)?.labels["com.docker.volume.anonymous"] ===
								"",
					)?.volume;
					if (kept) return kept;
					const base = `anon:${p.name}${n}${target}`;
					let name = fakeId(base);
					for (let i = 1; volumes.has(name); i += 1)
						name = fakeId(`${base}:${i}`);
					return name;
				};
				for (const raw of Array.isArray(svc.volumes) ? svc.volumes : []) {
					const v = objectOf(raw);
					if (v.type === "bind" && typeof v.source === "string") {
						const missing = [...nasDown].find(
							(d) => v.source === d || String(v.source).startsWith(`${d}/`),
						);
						if (missing)
							throw new NeoError(
								"CONFLICT",
								`invalid mount config for type "bind": bind source path does not exist: ${String(v.source)}`,
							);
						mounts.push({
							type: "bind",
							source: v.source,
							target: String(v.target ?? ""),
							rw: v.read_only !== true,
							volume: null,
						});
					} else if (v.type === "volume") {
						const key =
							typeof v.source === "string" && v.source ? v.source : null;
						// a volume without a name is 64 hex digits and carries no project label, as Docker makes it
						const name = key
							? volumeName(model, p.name, key)
							: unnamedAt(String(v.target ?? ""));
						const def = key ? objectOf(model.volumes?.[key]) : {};
						const device = objectOf(def.driver_opts).device;
						if (
							typeof device === "string" &&
							[...nasDown].some(
								(d) => device === d || device.startsWith(`${d}/`),
							)
						)
							throw new NeoError(
								"CONFLICT",
								`failed to mount local volume: mount ${device}: no such file or directory`,
							);
						if (!volumes.has(name)) {
							if (def.external)
								throw new NeoError(
									"NOT_FOUND",
									`external volume "${name}" not found`,
								);
							// Compose made the ones it knows to be missing (`reconcileVolumes`). Any other is made by Docker with the container:
							// plain and empty, without what the compose file says of it
							addVolume(name, key ? {} : { "com.docker.volume.anonymous": "" });
						}
						volumeNames.add(name);
						mounts.push({
							type: "volume",
							source: `/var/lib/docker/volumes/${name}/_data`,
							target: String(v.target ?? ""),
							rw: v.read_only !== true,
							volume: name,
						});
					}
				}

				// `volumes_from: container:x` mounts what that container mounts
				for (const ref of Array.isArray(svc.volumes_from)
					? svc.volumes_from
					: []) {
					const from = /^container:([^:]+)/.exec(String(ref))?.[1];
					for (const other of containers.values())
						if (other.name === from)
							for (const m of other.mounts)
								if (m.type === "volume" && m.volume) {
									volumeNames.add(m.volume);
									mounts.push({ ...m });
								}
				}

				const nets = objectOf(svc.networks);
				const keys = Object.keys(nets);
				const attached = new Map<string, string | null>();
				for (const key of keys.length ? keys : ["default"]) {
					const name = networkName(model, p.name, key);
					const net = networks.get(name);
					const wantedIp = objectOf(nets[key]).ipv4_address;
					attached.set(
						name,
						net
							? addressIn(net, typeof wantedIp === "string" ? wantedIp : null)
							: null,
					);
				}

				const labels: Record<string, string> = {
					...Object.fromEntries(
						Object.entries(objectOf(svc.labels)).map(([k, v]) => [
							k,
							String(v ?? ""),
						]),
					),
					"com.docker.compose.project": p.name,
					"com.docker.compose.service": n,
					"com.docker.compose.container-number": "1",
				};
				// The digest the tag has now (a pull of an update changes it, not the image id of the mock): a container made from
				// it is a new one, and a listed tag's updated digest is a bad release.
				const digest =
					/@(sha256:[a-f0-9]{64})$/.exec(image)?.[1] ??
					localImage(image)?.repoDigests[0]?.split("@")[1] ??
					"";
				const bad =
					digest !== "" &&
					unhealthyTags.has(withTag(image)) &&
					digest === mockRemoteDigest(withTag(image));
				// the image id is part of the hash, as in Compose: a moved tag recreates the container
				const hash = configHashOf(
					svc,
					[...attached.keys()].join() + imageId + digest,
				);
				const upToDate = (c: Ctr) =>
					c.configHash === hash &&
					!opts.noStart &&
					!opts.recreate &&
					// `hasVolumeMismatch`: the hash does not tell what a volume is called now
					mounts.every(
						({ volume }) =>
							!volume ||
							volumes.get(volume)?.labels["com.docker.volume.anonymous"] ===
								"" ||
							c.volumes.has(volume),
					);
				// Two of one service are what a cut left while one replaced the other. Compose keeps the one that is up to date, else the
				// newest, and removes the other one as too many. Both have the number 1, so its start phase takes the one that is left for
				// the removed one and does not start it (`reconcile.go`, `sortContainers` and `removedByPlan`).
				const [found, ...more] = [...containers.values()]
					.filter((c) => c.project === p.name && c.service === n)
					.reverse()
					.sort((a, b) => Number(upToDate(b)) - Number(upToDate(a)));
				const taken = more.some((c) => c.name === `${p.name}-${n}-1`);
				for (const c of more) removeContainer(c);
				const skipped = more.length > 0;
				if (found && upToDate(found)) {
					// Compose asks Docker to start such a one, also with `--no-start`, and Docker refuses: the `up` ends there
					if (found.state === "paused")
						throw new NeoError(
							"CONFLICT",
							"cannot start a paused container, try unpause instead",
						);
					if (found.state !== "running" && !skipped && !opts.createOnly)
						startContainer(found);
					opts.onLine(` Container ${found.name}  Running`);
					continue;
				}
				const name = `${p.name}-${n}-1`;
				const out = scriptOutput(svc.command);
				const c: Ctr = {
					id: fakeId(`container:${p.name}:${n}:${++counter}:${clock()}`, 64),
					// the new one is made beside the old one, which is removed then, and gets its name last
					name: found ? `${found.id.slice(0, 12)}_${name}` : name,
					project: p.name,
					service: n,
					image,
					imageId,
					state: "created",
					health: bad ? "unhealthy" : null,
					exitCode: null,
					startedAt: null,
					restartCount: 0,
					ports: publishedPorts(svc),
					networks: attached,
					labels,
					volumes: volumeNames,
					mounts,
					security: securityOfService(
						svc,
						[...attached.keys()][0] ?? "default",
					),
					cpuPercent: 0.1,
					memoryBytes: 8 * 1024 * 1024,
					configHash: hash,
					restart: String(svc.restart ?? "no"),
					lines: [],
					loop: out.loop ?? "still running",
				};
				containers.set(c.id, c);
				emitContainer("create", c);
				if (found) {
					await replacing.at?.("create", n);
					removeContainer(found);
					await replacing.at?.("remove", n);
					// nothing orders the new name after the removal of the one that is too many: here it comes first
					if (taken)
						throw new NeoError(
							"CONFLICT",
							`Conflict. The container name "/${name}" is already in use`,
						);
					c.name = name;
					await replacing.at?.("rename", n);
				}
				const at = clock();
				for (const [i, text] of out.lines.entries())
					c.lines.push({ at: at + i, stream: "stdout", text });
				if (opts.noStart || opts.createOnly || skipped) {
					opts.onLine(` Container ${c.name}  Created`);
					continue;
				}
				if (transitionMs > 0) {
					const timer = setTimeout(() => {
						timers.delete(timer);
						if (containers.has(c.id)) startContainer(c);
					}, transitionMs);
					timers.add(timer);
				} else startContainer(c);
				opts.onLine(` Container ${c.name}  Started`);
			}
			// --remove-orphans
			for (const c of [...containers.values()]) {
				if (c.project === p.name && c.service && !(c.service in model.services))
					removeContainer(c);
			}
		},

		async down(p, opts) {
			const { model } = readProject(p, false);
			// `down --volumes` also takes the unnamed volumes of the containers it removes
			const unnamed = new Set<string>();
			for (const c of [...containers.values()]) {
				if (c.project !== p.name) continue;
				for (const name of c.volumes)
					if (volumes.get(name)?.labels["com.docker.volume.anonymous"] === "")
						unnamed.add(name);
				opts.onLine(` Container ${c.name}  Removed`);
				removeContainer(c);
			}
			for (const key of ["default", ...Object.keys(model.networks ?? {})]) {
				const def = objectOf(model.networks?.[key]);
				if (def.external) continue;
				const net = networks.get(networkName(model, p.name, key));
				if (net && !net.system && !inUseNetwork(net.name))
					networks.delete(net.name);
			}
			if (opts.volumes) {
				// the volumes the files name now, as Compose does it: one an earlier file named stays
				const named = new Set(
					Object.entries(objectOf(model.volumes)).flatMap(([key, def]) =>
						objectOf(def).external ? [] : [volumeName(model, p.name, key)],
					),
				);
				// one without the label of the project is somebody else's (`down.go`, `removeVolume`)
				const own = (vol: Vol) =>
					named.has(vol.name) &&
					vol.labels["com.docker.compose.project"] === p.name;
				for (const vol of [...volumes.values()])
					if ((own(vol) || unnamed.has(vol.name)) && !inUseVolume(vol.name))
						volumes.delete(vol.name);
			}
		},

		async action(p, verb, opts) {
			for (const c of containers.values()) {
				if (c.project !== p.name) continue;
				if (opts.services && !opts.services.includes(c.service ?? "")) continue;
				if (verb === "stop") {
					if (c.state === "running" || c.state === "paused") {
						c.state = "exited";
						c.stopped = true;
						c.exitCode = 0;
						emitContainer("die", c);
					}
				} else if (verb === "pause") {
					if (c.state === "running") {
						c.state = "paused";
						emitContainer("pause", c);
					}
				} else if (verb === "unpause") {
					if (c.state === "paused") {
						c.state = "running";
						emitContainer("unpause", c);
					}
				} else if (verb === "start") {
					// as Docker: a paused container cannot be started, only unpaused
					if (c.state === "paused")
						throw new NeoError(
							"CONFLICT",
							`cannot start a paused container, try unpause instead: ${c.name}`,
						);
					if (c.state !== "running") startContainer(c);
				} else {
					startContainer(c);
					emitContainer("restart", c);
				}
				opts.onLine(` Container ${c.name}  ${verb}`);
			}
		},

		async pull(p, opts) {
			const { model } = readProject(p, true);
			for (const [name, svc] of Object.entries(model.services)) {
				if (opts.services && !opts.services.includes(name)) continue;
				if (typeof svc.image !== "string") continue;
				if (svc.pull_policy === "never") {
					opts.onLine(` ${svc.image} Skipped`);
					continue;
				}
				ensureImage(svc.image, "always");
				opts.onLine(` ${svc.image} Pulled`);
			}
		},

		async ps(p) {
			return [...containers.values()]
				.filter((c) => c.project === p.name)
				.map(record);
		},

		async images(p) {
			const { model } = readProject(p, true);
			return Object.entries(model.services).flatMap(([service, svc]) => {
				if (typeof svc.image !== "string") return [];
				const img = localImage(svc.image);
				return [
					{
						service,
						image: svc.image,
						digest: img?.repoDigests[0]?.split("@")[1] ?? null,
					},
				];
			});
		},

		commandLine(p, verb) {
			return composeArgv(p, verb).map(shellQuote).join(" ");
		},
	};

	function inUseNetwork(name: string): boolean {
		return [...containers.values()].some((c) => c.networks.has(name));
	}
	function inUseVolume(name: string): boolean {
		return [...containers.values()].some((c) => c.volumes.has(name));
	}

	// ---- the driver ----

	const driver: MockDocker = {
		async info(): Promise<DockerInfo> {
			return {
				serverVersion: "29.4.0",
				composeVersion: "2.40.1",
				firewallBackend: "iptables",
				rootDir: "/var/lib/docker",
				storageDriver: "overlayfs",
				available: true,
			};
		},

		async containers(filter) {
			return [...containers.values()]
				.filter((c) =>
					filter?.all
						? true
						: // as `docker ps`: a paused container is listed
							["running", "restarting", "paused"].includes(c.state),
				)
				.filter((c) => (filter?.project ? c.project === filter.project : true))
				.map(record);
		},

		async container(id) {
			assertDockerId(id);
			const c = [...containers.values()].find((x) => x.id.startsWith(id));
			return c ? record(c) : null;
		},

		async containerAction(id, action) {
			assertDockerId(id);
			const c = [...containers.values()].find((x) => x.id.startsWith(id));
			if (!c) throw new NeoError("NOT_FOUND", "No such container");
			if (action === "start") {
				if (c.state !== "running") startContainer(c);
			} else if (action === "stop" || action === "kill") {
				if (c.state === "running" || c.state === "restarting") {
					c.state = "exited";
					c.stopped = true;
					c.exitCode = action === "kill" ? 137 : 0;
					emitContainer("die", c);
				}
			} else if (action === "restart") {
				startContainer(c);
				emitContainer("restart", c);
			} else {
				removeContainer(c);
			}
		},

		async stats(): Promise<ContainerStats[]> {
			return [...containers.values()]
				.filter((c) => c.state === "running" && c.cpuPercent !== null)
				.map((c) => ({
					id: c.id,
					cpuPercent: c.cpuPercent ?? 0,
					memoryBytes: c.memoryBytes ?? 0,
					memoryLimitBytes: 8 * 1024 ** 3,
					// cumulative counters that rise steadily, so a rate taken from two readings is believable
					netRxBytes: Math.round((clock() / 1000) * 1200),
					netTxBytes: Math.round((clock() / 1000) * 300),
					blockReadBytes: Math.round((clock() / 1000) * 100),
					blockWriteBytes: Math.round((clock() / 1000) * 50),
					at: clock(),
				}));
		},

		async images(): Promise<ImageRecord[]> {
			return [...images.values()].map((i) => ({
				id: i.id,
				repoTags: [...i.repoTags],
				repoDigests: [...i.repoDigests],
				sizeBytes: i.sizeBytes,
				createdAt: i.createdAt,
				labels: { ...(i.labels ?? {}) },
			}));
		},

		async pullImage(ref, opts) {
			if (!isDockerImageRef(ref))
				throw new NeoError("INVALID", "not a valid image reference");
			if (isLocalImageRef(ref))
				throw new NeoError("INVALID", "local images are built, not pulled");
			const tag = withTag(ref);
			const local = [...images.values()].find((i) => i.repoTags.includes(tag));
			if (!local && !registry.has(tag) && !registry.has(ref))
				throw new NeoError("NOT_FOUND", `image ${ref} not found or private`);
			const img = local ?? addImage(ref, 5);
			// the dummy's one image update: pulling the tag fetches what the mock registry has now
			const remote = mockRemoteDigest(tag);
			// The new digest comes first. Docker keeps the image the tag had: its digest still resolves (a rollback pins it).
			if (remote && SEED_IMAGE_UPDATES[tag]) {
				const latest = `${tag.slice(0, tag.lastIndexOf(":"))}@${remote}`;
				img.repoDigests = [
					latest,
					...img.repoDigests.filter((d) => d !== latest),
				];
			}
			const digest = img.repoDigests[0]?.split("@")[1] ?? null;
			opts.onLine?.(
				`${tag.split(":")[1] ?? "latest"}: Pulling from ${tag.split(":")[0]}`,
			);
			opts.onLine?.(`Digest: ${digest}`);
			opts.onLine?.(`Status: Image is up to date for ${ref}`);
			return { digest };
		},

		async removeImage(id) {
			assertImageId(id);
			const bare = id.replace(/^sha256:/, "");
			const img = [...images.values()].find((i) =>
				i.id.replace(/^sha256:/, "").startsWith(bare),
			);
			if (!img) throw new NeoError("NOT_FOUND", "No such image");
			const user = imageUsed(img);
			if (user)
				throw new NeoError(
					"CONFLICT",
					`conflict: unable to delete ${bare.slice(0, 12)} (cannot be forced) - image is being used by running container ${user.id.slice(0, 12)}`,
				);
			// as Docker does: an id stands for one name at most
			if (img.repoTags.length > 1)
				throw new NeoError(
					"CONFLICT",
					`conflict: unable to delete ${bare.slice(0, 12)} (must be forced) - image is referenced in multiple repositories`,
				);
			images.delete(img.id);
		},

		async buildImage(spec, opts) {
			assertBuildSpec(spec);
			if (opts.signal?.aborted)
				throw new NeoError("INTERNAL", "the build was cancelled");
			const dockerfile = join(spec.context, spec.dockerfile);
			let isFile = false;
			try {
				isFile = statSync(dockerfile).isFile();
			} catch {
				// reported below
			}
			if (!isFile)
				throw new NeoError(
					"INVALID",
					`failed to read dockerfile: open ${spec.dockerfile}: no such file or directory`,
				);
			// the id is a hash of what a build reads: the names and bytes of the context's files and the build args
			const hash = createHash("sha256");
			let bytes = 0;
			const walk = (dir: string, prefix: string) => {
				const entries = readdirSync(dir, { withFileTypes: true }).sort(
					(a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
				);
				for (const entry of entries) {
					const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
					if (entry.isDirectory()) walk(join(dir, entry.name), rel);
					else if (entry.isFile()) {
						const data = readFileSync(join(dir, entry.name));
						bytes += data.length;
						hash.update(`file:${rel}:${data.length}\0`);
						hash.update(data);
					}
				}
			};
			walk(spec.context, "");
			hash.update(`dockerfile:${spec.dockerfile}\0`);
			for (const [key, value] of Object.entries(spec.buildArgs).sort())
				hash.update(`arg:${key}=${value}\0`);
			// a label is part of the image's config, so of its ID
			for (const [key, value] of Object.entries(spec.labels ?? {}).sort())
				hash.update(`label:${key}=${value}\0`);
			const id = `sha256:${hash.digest("hex")}`;
			opts.onLine?.("#1 [internal] load build definition from Dockerfile");
			opts.onLine?.(`#2 [internal] load build context (${bytes} bytes)`);
			opts.onLine?.("#3 building the image");
			const image: Img = images.get(id) ?? {
				id,
				repoTags: [],
				repoDigests: [],
				sizeBytes: sizeOf(80) + bytes,
				createdAt: clock(),
				...(spec.labels ? { labels: { ...spec.labels } } : {}),
			};
			images.set(id, image);
			for (const tag of spec.tags) moveTag(image, tag);
			opts.onLine?.(`#4 naming to ${spec.tags.join(", ")} done`);
			return { imageId: id };
		},

		async tagImage(source, target) {
			assertLocalImageTag(source);
			assertLocalImageTag(target);
			const image = [...images.values()].find((i) =>
				i.repoTags.includes(source),
			);
			if (!image) throw new NeoError("NOT_FOUND", `No such image: ${source}`);
			moveTag(image, target);
		},

		async removeImageTag(ref) {
			assertLocalImageTag(ref);
			const image = [...images.values()].find((i) => i.repoTags.includes(ref));
			if (!image) throw new NeoError("NOT_FOUND", `No such image: ${ref}`);
			if (image.repoTags.length === 1) {
				const user = imageUsed(image);
				if (user)
					throw new NeoError(
						"CONFLICT",
						`conflict: unable to remove repository reference "${ref}" (must force) - container ${user.id.slice(0, 12)} is using its referenced image`,
					);
				images.delete(image.id);
			} else image.repoTags = image.repoTags.filter((t) => t !== ref);
			emit({
				type: "image",
				action: "untag",
				id: image.id,
				name: ref,
				project: null,
				at: clock(),
			});
		},

		async pruneImages(opts) {
			const removed: string[] = [];
			let reclaimedBytes = 0;
			for (const img of [...images.values()]) {
				if (imageUsed(img)) continue;
				// the iCloud worker's images, and the ones a kept release names, stay (the real driver does the same)
				if (NEO_WORKER_IMAGE_LABELS.some((l) => img.labels?.[l] !== undefined))
					continue;
				if (opts.keep?.includes(img.id)) continue;
				if (opts.only && !opts.only.includes(img.id)) continue;
				if (!opts.all && img.repoTags.length > 0) continue;
				images.delete(img.id);
				removed.push(img.id);
				reclaimedBytes += img.sizeBytes;
			}
			return { reclaimedBytes, removed };
		},

		async volumes(): Promise<VolumeRecord[]> {
			return [...volumes.values()].map((v) => ({
				name: v.name,
				driver: v.driver,
				labels: { ...v.labels },
				mountpoint: `/var/lib/docker/volumes/${v.name}/_data`,
				options: { ...v.options },
				createdAt: v.createdAt,
			}));
		},

		async volumeSizes() {
			return Object.fromEntries(
				[...volumes.values()].map((v) => [v.name, v.sizeBytes]),
			);
		},

		async createVolume(spec: VolumeSpec) {
			assertDockerName(spec.name, "volume name");
			// one of that name is left as it is, whatever is asked of it: Docker answers as if it had made it
			if (volumes.has(spec.name)) return;
			const vol = addVolume(spec.name, spec.labels);
			vol.options = { ...spec.options };
		},

		async removeVolume(name) {
			assertDockerName(name, "volume name");
			if (!volumes.has(name))
				throw new NeoError("NOT_FOUND", `No such volume: ${name}`);
			if (inUseVolume(name))
				throw new NeoError("CONFLICT", `volume ${name} is in use`);
			volumes.delete(name);
			dataTrees.volumeGone(name);
		},

		async networks(): Promise<NetworkRecord[]> {
			return [...networks.values()].map((n) => ({
				id: n.id,
				name: n.name,
				driver: n.driver,
				internal: n.internal,
				subnets: n.subnet ? [{ subnet: n.subnet, gateway: n.gateway }] : [],
				labels: { ...n.labels },
				containers: [...containers.values()]
					.filter((c) => c.networks.has(n.name))
					.map((c) => ({ id: c.id, ipv4: c.networks.get(n.name) ?? null })),
			}));
		},

		async createNetwork(spec: NetworkSpec) {
			assertDockerName(spec.name, "network name");
			if (networks.has(spec.name))
				throw new NeoError(
					"CONFLICT",
					`network with name ${spec.name} already exists`,
				);
			if (spec.subnet) {
				for (const n of networks.values())
					if (n.subnet && overlaps(n.subnet, spec.subnet))
						throw new NeoError(
							"CONFLICT",
							"the subnet overlaps another network",
						);
			}
			addNetwork({
				name: spec.name,
				// Docker picks a subnet of its pool when none is asked for
				subnet: spec.subnet ?? freeSubnet(),
				gateway: spec.gateway ?? null,
				internal: spec.internal,
				labels: spec.labels,
			});
			emit({
				type: "network",
				action: "create",
				id: spec.name,
				name: spec.name,
				project: null,
				at: clock(),
			});
		},

		async removeNetwork(name) {
			assertDockerName(name, "network name");
			const net = networks.get(name);
			if (!net) throw new NeoError("NOT_FOUND", `network ${name} not found`);
			if (net.system)
				throw new NeoError(
					"CONFLICT",
					`${name} is a pre-defined network and cannot be removed`,
				);
			if (inUseNetwork(name))
				throw new NeoError("CONFLICT", `network ${name} has active endpoints`);
			networks.delete(name);
		},

		watch(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},

		logs(ids, opts, onLine) {
			const found = ids.map((id) => {
				assertDockerId(id);
				const c = [...containers.values()].find((x) => x.id.startsWith(id));
				if (!c) throw new NeoError("NOT_FOUND", `No such container: ${id}`);
				return c;
			});
			let stopped = false;
			let resolveDone: () => void = () => {};
			const done = new Promise<void>((resolve) => {
				resolveDone = resolve;
			});
			const timers2: ReturnType<typeof setInterval>[] = [];
			const finish = () => {
				if (stopped) return;
				stopped = true;
				for (const t of timers2) {
					clearInterval(t);
					followers.delete(t);
				}
				resolveDone();
			};
			queueMicrotask(() => {
				if (stopped) return;
				for (const c of found) {
					const lines = c.lines
						.filter((l) =>
							opts.since === undefined ? true : l.at >= opts.since,
						)
						.slice(-opts.tail);
					for (const l of lines)
						onLine({
							container: c.name,
							stream: l.stream,
							at: l.at,
							text: l.text,
						});
				}
				if (!opts.follow) return finish();
				for (const c of found) {
					const timer = setInterval(() => {
						if (c.state !== "running") return;
						const line = {
							at: clock(),
							stream: "stdout" as const,
							text: c.loop,
						};
						c.lines.push(line);
						if (!stopped) onLine({ container: c.name, ...line });
					}, 1000);
					timer.unref?.();
					timers2.push(timer);
					followers.add(timer);
				}
			});
			return {
				stop: finish,
				done,
			};
		},

		async runOnce(spec) {
			runOnceHostFlags(spec);
			runOnceCalls.push(spec);
			if (spec.labels?.[MOCK_DATA_LABEL] === "1") return dataTrees.run(spec);
			return { code: 0 };
		},

		// The mock host's restic (`FakeRestic` in the server) replaces this; a plain mock has nothing to stream.
		runOnceStream(spec) {
			runOnceArgv(spec);
			let exited: ((code: number | null) => void)[] = [];
			const out = Readable.from([]);
			out.on("end", () => {
				for (const cb of exited) cb(0);
				exited = [];
			});
			return {
				stdout: out,
				stderr: Readable.from([]),
				// with `stdin` the caller writes to a pipe that goes nowhere
				...(spec.stdin
					? {
							stdin: new Writable({
								write(_chunk, _encoding, callback) {
									callback();
								},
							}),
						}
					: {}),
				kill: () => out.destroy(),
				onExit: (cb) => {
					exited.push(cb);
				},
			};
		},

		async exec(spec) {
			assertDockerId(spec.container);
			const c = [...containers.values()].find((x) =>
				x.id.startsWith(spec.container),
			);
			if (!c) throw new NeoError("NOT_FOUND", "No such container");
			if (c.state !== "running")
				throw new NeoError("CONFLICT", "the container is not running");
			execCalls.push(spec);
			return mockExec(spec);
		},

		async execStream(spec) {
			assertDockerId(spec.container);
			if (spec.argv.length === 0)
				throw new NeoError("INVALID", "a command is required");
			const c = [...containers.values()].find((x) =>
				x.id.startsWith(spec.container),
			);
			if (!c) throw new NeoError("NOT_FOUND", "No such container");
			if (c.state !== "running")
				throw new NeoError("CONFLICT", "the container is not running");
			execStreamCalls.push({ container: spec.container, argv: [...spec.argv] });
			// the plain mock runs nothing: its output is empty and what is piped in is read and dropped
			spec.stdin?.resume();
			return { code: 0, stderr: "" };
		},

		async diskUsage() {
			return {
				imagesBytes: [...images.values()].reduce(
					(sum, i) => sum + i.sizeBytes,
					0,
				),
				containersBytes: containers.size * 1024 * 1024,
				volumesBytes: [...volumes.values()].reduce(
					(sum, v) => sum + v.sizeBytes,
					0,
				),
				buildCacheBytes: 0,
			};
		},

		async removeVolumeReaders() {
			return 0;
		},

		async removeLabelled() {
			return 0;
		},

		readVolume(spec) {
			// The same checks as the real driver's argv, so a bad value fails here as it would there.
			volumeReadArgs(spec, "neo-volread-mock");
			readVolumeCalls.push(spec);
			return mockVolumeRead(spec, volumeFiles.get(spec.volume), killed);
		},

		compose,

		reset: seed,
		setVolumeFiles(volume, files) {
			volumeFiles.set(volume, files);
		},
		readVolumeCalls,
		dataTrees,
		volumeReadKills: killed,
		async follow() {
			const starts = new Set<string>();
			const removed = new Set<string>();
			let over = false;
			const f = {
				onEvent(e: DockerEvent) {
					if (e.type !== "container") return;
					if (e.action === "start") starts.add(e.id);
					if (e.action === "destroy") removed.add(e.id);
				},
				// it still hears of starts: the real one asks for those again
				end() {
					over = true;
				},
			};
			liveFollowers.add(f);
			return {
				started: (id: string) => starts.has(id),
				toldRemoved: async (ids: string[]) =>
					!over && ids.every((id) => removed.has(id)),
				stop() {
					over = true;
					liveFollowers.delete(f);
				},
			};
		},
		restartDaemon() {
			for (const f of liveFollowers) f.end();
			for (const c of containers.values())
				if (["running", "paused", "restarting"].includes(c.state)) {
					c.state = "exited";
					c.exitCode = 137;
					emitContainer("die", c);
				}
			for (const c of containers.values()) {
				if (c.state !== "exited" || c.startedAt === null) continue;
				const [policy] = (c.restart ?? "no").split(":");
				if (
					policy === "always" ||
					(policy === "unless-stopped" && !c.stopped) ||
					(policy === "on-failure" && c.exitCode !== 0)
				)
					startContainer(c);
			}
		},
		replacing,
		setNasDown(path, down) {
			if (down) nasDown.add(path);
			else nasDown.delete(path);
		},
		addRegistryImage(ref) {
			registry.add(withTag(ref));
		},
		runOnceCalls,
		execCalls,
		execStreamCalls,
	};

	return driver;
}
