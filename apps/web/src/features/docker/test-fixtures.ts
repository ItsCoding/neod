import type {
	ComposeCheck,
	ComposeService,
	Container,
	Deployment,
	EnvSummary,
	EnvVar,
	Exposure,
	InternalName,
	LogLine,
	MountView,
	PublicHostname,
	Revision,
	Stack,
	StackDetail,
	StackStorage,
} from "@neo/shared";

const GIB = 1e9;

export const NOW = Date.now();

export function stack(overrides: Partial<Stack> & { name: string }): Stack {
	return {
		id: overrides.name
			.padEnd(12, "0")
			.slice(0, 12)
			.replace(/[^a-z0-9]/g, "0"),
		source: "inline",
		gitBranch: null,
		gitCommit: null,
		tags: [],
		description: "",
		state: "running",
		busy: null,
		containers: { up: 1, total: 1 },
		restarts10m: 0,
		cpuPercent: 0.4,
		memoryBytes: 0.3 * GIB,
		lastDeploy: {
			rev: 1,
			at: NOW - 4 * 86_400_000,
			trigger: "manual",
			result: "succeeded",
		},
		internalUrl: null,
		publicHostnames: [],
		directPort: null,
		images: [],
		hasNas: false,
		pendingApproval: false,
		createdAt: NOW - 30 * 86_400_000,
		...overrides,
	};
}

/** The click dummy's stacks as the contract describes them. */
export const JELLYFIN = stack({
	name: "jellyfin",
	tags: ["media", "public"],
	description: "Media server",
	containers: { up: 1, total: 1 },
	internalUrl: "https://jellyfin.lab.example.org",
	publicHostnames: ["jellyfin.example.org"],
	images: ["jellyfin/jellyfin:10.9"],
	hasNas: true,
});

export const NEXTCLOUD = stack({
	name: "nextcloud",
	tags: ["cloud", "files", "public"],
	description: "Files and calendar",
	containers: { up: 3, total: 3 },
	internalUrl: "https://nextcloud.lab.example.org",
	publicHostnames: ["cloud.example.org"],
	images: ["nextcloud:29", "mariadb:11", "redis:7"],
});

export const VAULTWARDEN = stack({
	name: "vaultwarden",
	tags: ["security"],
	internalUrl: "https://vaultwarden.lab.example.org",
	images: ["vaultwarden/server:1.32"],
});

export const IMMICH = stack({
	name: "immich",
	tags: ["photos"],
	state: "stopped",
	containers: { up: 0, total: 4 },
	cpuPercent: null,
	memoryBytes: null,
	images: ["ghcr.io/immich-app/immich-server:v1.118"],
});

export const TRACKER = stack({
	name: "tracker",
	source: "git",
	gitBranch: "main",
	gitCommit: "a1b2c3d",
	tags: ["dev", "bot"],
	state: "crashloop",
	containers: { up: 1, total: 3 },
	restarts10m: 6,
	cpuPercent: null,
	memoryBytes: null,
	images: ["tracker-api", "postgres:16"],
});

export const SEED_STACKS: Stack[] = [
	JELLYFIN,
	NEXTCLOUD,
	VAULTWARDEN,
	IMMICH,
	TRACKER,
];

export function composeService(
	overrides: Partial<ComposeService> & { name: string },
): ComposeService {
	return {
		image: "busybox:1.36",
		build: false,
		ports: [],
		exposes: [],
		networkMode: null,
		mounts: [],
		...overrides,
	};
}

/** What `stacks.compose.validate` answers for the wizard's starter file. */
export function composeCheck(
	overrides: Partial<ComposeCheck> = {},
): ComposeCheck {
	return {
		ok: true,
		issues: [],
		services: [
			composeService({
				name: "web",
				ports: [{ container: 8080, protocol: "tcp" }],
			}),
		],
		variables: [],
		risks: [],
		...overrides,
	};
}

export function container(
	overrides: Partial<Container> & { name: string },
): Container {
	return {
		id: overrides.name
			.padEnd(12, "0")
			.slice(0, 12)
			.replace(/[^a-f0-9]/g, "a"),
		stack: null,
		project: null,
		service: null,
		image: "busybox:1.36",
		state: "running",
		health: null,
		exitCode: null,
		startedAt: NOW - 3 * 3_600_000,
		restartCount: 0,
		ports: [],
		networks: [],
		cpuPercent: 0.4,
		memoryBytes: 40 * 1e6,
		...overrides,
	};
}

export function detail(
	base: Stack,
	overrides: Partial<StackDetail> = {},
): StackDetail {
	return {
		...base,
		sourceSpec:
			base.source === "git"
				? {
						kind: "git",
						url: "https://github.com/example/tracker.git",
						branch: "main",
						composePath: "compose.yaml",
						auth: "deployKey",
						allowLan: false,
					}
				: { kind: "inline" },
		autoDeploy: { mode: "poll", pollMinutes: 5 },
		restartPolicy: "compose",
		hooks: { pre: "", post: "" },
		limits: {},
		lanAccess: false,
		projectDir: `/srv/stacks/${base.name}`,
		composeFile: `/srv/stacks/${base.name}/compose.yaml`,
		neoDir: `/srv/stacks/${base.name}/.neo`,
		commandLine: `docker compose -p ${base.name} up -d`,
		deployedRev: 3,
		composeDirty: false,
		envDirty: false,
		approval: null,
		services: [],
		containerList: [
			container({
				name: `${base.name}-web-1`,
				stack: base.name,
				service: "web",
				image: base.images[0] ?? "busybox:1.36",
			}),
		],
		webhook: null,
		poll: null,
		deployKey: null,
		...overrides,
	};
}

export const TRACKER_DETAIL = detail(TRACKER, {
	containerList: [
		container({
			name: "tracker-app-1",
			stack: "tracker",
			service: "app",
			image: "tracker-api",
			state: "restarting",
			exitCode: 1,
			restartCount: 6,
			cpuPercent: null,
			memoryBytes: null,
		}),
		container({
			name: "tracker-db-1",
			stack: "tracker",
			service: "db",
			image: "postgres:16",
			state: "exited",
			exitCode: 137,
			startedAt: null,
			cpuPercent: null,
			memoryBytes: null,
		}),
		container({
			name: "tracker-cache-1",
			stack: "tracker",
			service: "cache",
			image: "redis:7",
			health: "healthy",
		}),
	],
});

export const JELLYFIN_DETAIL = detail(JELLYFIN);

export function revision(
	overrides: Partial<Revision> & { rev: number },
): Revision {
	return {
		at: NOW - overrides.rev * 86_400_000,
		trigger: "manual",
		message: `Deploy r${overrides.rev}`,
		commit: null,
		composeSha256: "a".repeat(64),
		result: "succeeded",
		durationMs: 38_000,
		note: null,
		jobId: null,
		images: [],
		filesVersioned: false,
		filesChanged: null,
		filesNote: null,
		...overrides,
	};
}

export const REVISIONS: Revision[] = [
	revision({ rev: 3, message: "Put Caddy in front" }),
	revision({ rev: 2, message: "Bump to 1.32" }),
	revision({ rev: 1, trigger: "create", message: "Initial deploy" }),
];

export function envVar(overrides: Partial<EnvVar> & { key: string }): EnvVar {
	return {
		kind: "plain",
		value: "x",
		origin: "neo",
		usedBy: ["web"],
		updatedAt: NOW - 86_400_000,
		...overrides,
	};
}

export const ENV_SUMMARY: EnvSummary = {
	vars: [
		envVar({ key: "TZ", value: "Europe/Berlin" }),
		envVar({ key: "DB_PASSWORD", kind: "secret", value: null }),
		envVar({ key: "OLD_FLAG", value: "1", usedBy: [] }),
	],
	missing: [],
	unused: ["OLD_FLAG"],
	dirty: false,
};

export const COMPOSE_TEXT = `services:
  web:
    image: nginx:1.27
    ports:
      - "8080:80"
volumes:
  data: {}
`;

export function mount(
	overrides: Partial<MountView> & { target: string },
): MountView {
	return {
		kind: "bind",
		source: null,
		readOnly: false,
		origin: "compose",
		exists: true,
		nas: null,
		service: "web",
		...overrides,
	};
}

/** A stack detail with the services a storage or publishing tab needs. */
export const WEB_DETAIL = detail(
	stack({ name: "webapp", images: ["nginx:1.27"], publicHostnames: [] }),
	{
		services: [
			composeService({
				name: "web",
				image: "nginx:1.27",
				ports: [{ container: 8080, protocol: "tcp" }],
				mounts: [
					mount({ kind: "volume", source: "webapp_data", target: "/data" }),
					mount({
						kind: "bind",
						source: "/srv/stacks/webapp/html",
						target: "/usr/share/nginx/html",
					}),
				],
			}),
		],
	},
);

export const STORAGE: StackStorage = {
	volumes: [
		{
			name: "webapp_data",
			driver: "local",
			nfs: null,
			stack: "webapp",
			mountpoint: "/var/lib/docker/volumes/webapp_data/_data",
			sizeBytes: 340 * 1e6,
			createdAt: NOW - 86_400_000,
			inUse: true,
			backup: { enabled: false, lastAt: null, lastResult: null },
		},
	],
	mounts: [
		mount({ kind: "volume", source: "webapp_data", target: "/data" }),
		mount({
			kind: "bind",
			source: "/srv/stacks/webapp/html",
			target: "/usr/share/nginx/html",
		}),
		mount({
			kind: "nas",
			source: "/mnt/neo/media/movies",
			target: "/media",
			readOnly: true,
			origin: "neo",
			exists: true,
			nas: { mount: "media", mounted: true },
		}),
		mount({
			kind: "bind",
			source: "/srv/missing",
			target: "/missing",
			exists: false,
		}),
	],
};

export function publicHostname(
	overrides: Partial<PublicHostname> & { hostname: string },
): PublicHostname {
	const [label = "app", ...zone] = overrides.hostname.split(".");
	return {
		id: `h-${label}`,
		label,
		zone: zone.join(".") || "example.org",
		service: "web",
		port: 8080,
		access: { mode: "access", emails: ["me@example.org"] },
		stack: "webapp",
		machine: null,
		target: null,
		enabled: true,
		dns: "ok",
		lastCheck: null,
		...overrides,
	};
}

/** One internal name of a stack. The id is the row id (and the route's slot); the URL follows the label. */
export function internalName(
	overrides: Partial<InternalName> & { label: string },
): InternalName {
	return {
		id: "r1",
		enabled: true,
		service: "web",
		port: 8080,
		url: `https://${overrides.label}.lab.example.org`,
		ip: "172.29.0.5",
		access: { kind: "any" },
		auth: "none",
		routeId: "aaaaaaaaaaaa",
		check: null,
		...overrides,
	};
}

export const EXPOSURE: Exposure = {
	gateway: true,
	internal: [internalName({ label: "webapp" })],
	direct: null,
	lanAccess: false,
	hostnames: [publicHostname({ hostname: "web.example.org" })],
	pendingDeploy: null,
};

export function logLine(
	overrides: Partial<LogLine> & { seq: number },
): LogLine {
	return {
		at: NOW - 60_000 + overrides.seq * 1000,
		container: "webapp-web-1",
		name: "webapp-web-1",
		service: "web",
		stream: "stdout",
		text: `line ${overrides.seq}`,
		level: "info",
		...overrides,
	};
}

export function deployment(
	overrides: Partial<Deployment> & { jobId: string },
): Deployment {
	return {
		kind: "deploy",
		rev: 1,
		trigger: "manual",
		action: null,
		commit: null,
		state: "succeeded",
		startedAt: NOW - 3_600_000,
		finishedAt: NOW - 3_600_000 + 38_000,
		durationMs: 38_000,
		message: "",
		...overrides,
	};
}
