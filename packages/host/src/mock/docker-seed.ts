import { createHash } from "node:crypto";

// The mock Docker host, seeded from the click dummy (docs/design/click-dummy/js/data.js: STACKS, IMAGES, VOLUMES,
// NETWORKS, TRACKER_LOG). Five projects with 17 containers, 23 images, 11 volumes, 6 networks and `neo-proxy`.

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const fakeId = (seed: string, length = 64): string =>
	createHash("sha256").update(seed).digest("hex").slice(0, length);

export interface SeedContainer {
	project: string;
	service: string;
	name: string;
	image: string;
	state: "running" | "restarting" | "exited";
	health: "healthy" | "unhealthy" | null;
	ports: string[];
	cpuPercent: number | null;
	memoryBytes: number | null;
	/** Milliseconds before "now" the container started; null when it never ran. */
	upMs: number | null;
	exitCode?: number;
	restartCount?: number;
	/** The binds and named volumes `docker inspect` would list; none when absent. */
	mounts?: {
		type: "bind" | "volume";
		source: string;
		target: string;
		rw: boolean;
		volume: string | null;
	}[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const SEED_CONTAINERS: SeedContainer[] = [
	// jellyfin (inline)
	{
		project: "jellyfin",
		service: "jellyfin",
		name: "jellyfin",
		image: "jellyfin/jellyfin:10.10.3",
		state: "running",
		health: "healthy",
		ports: ["8096/tcp"],
		cpuPercent: 3.4,
		memoryBytes: 1250 * MB,
		upMs: 4 * DAY,
		mounts: [
			{
				type: "bind",
				source: "/srv/stacks/jellyfin/config",
				target: "/config",
				rw: true,
				volume: null,
			},
			{
				type: "volume",
				source: "/var/lib/docker/volumes/jellyfin_cache/_data",
				target: "/cache",
				rw: true,
				volume: "jellyfin_cache",
			},
		],
	},
	{
		project: "jellyfin",
		service: "vaapi-helper",
		name: "vaapi-helper",
		image: "ghcr.io/jellyfin/jellyfin-vaapi-helper:1.2",
		state: "running",
		health: null,
		ports: [],
		cpuPercent: 0.2,
		memoryBytes: 180 * MB,
		upMs: 4 * DAY,
	},
	// nextcloud (directory)
	{
		project: "nextcloud",
		service: "app",
		name: "nextcloud-app-1",
		image: "nextcloud:30-apache",
		state: "running",
		health: "healthy",
		ports: ["8080->80/tcp"],
		cpuPercent: 1.2,
		memoryBytes: 640 * MB,
		upMs: DAY,
	},
	{
		project: "nextcloud",
		service: "db",
		name: "nextcloud-db-1",
		image: "postgres:16-alpine",
		state: "running",
		health: "healthy",
		ports: ["5432/tcp"],
		cpuPercent: 0.5,
		memoryBytes: 310 * MB,
		upMs: DAY,
	},
	{
		project: "nextcloud",
		service: "redis",
		name: "nextcloud-redis-1",
		image: "redis:7-alpine",
		state: "running",
		health: "healthy",
		ports: ["6379/tcp"],
		cpuPercent: 0.1,
		memoryBytes: 40 * MB,
		upMs: DAY,
	},
	{
		project: "nextcloud",
		service: "office",
		name: "nextcloud-office-1",
		image: "collabora/code:24.04",
		state: "running",
		health: null,
		ports: ["9980/tcp"],
		cpuPercent: 0.2,
		memoryBytes: 310 * MB,
		upMs: DAY,
	},
	// vaultwarden (inline)
	{
		project: "vaultwarden",
		service: "vaultwarden",
		name: "vaultwarden-vaultwarden-1",
		image: "vaultwarden/server:1.32.5",
		state: "running",
		health: "healthy",
		ports: ["80/tcp"],
		cpuPercent: 0,
		memoryBytes: 60 * MB,
		upMs: 9 * DAY,
	},
	{
		project: "vaultwarden",
		service: "caddy",
		name: "vaultwarden-caddy-1",
		image: "caddy:2-alpine",
		state: "running",
		health: null,
		ports: ["8222->443/tcp"],
		cpuPercent: 0,
		memoryBytes: 40 * MB,
		upMs: 9 * DAY,
	},
	// immich (directory)
	{
		project: "immich",
		service: "immich-server",
		name: "immich_server",
		image: "ghcr.io/immich-app/immich-server:v1.118.2",
		state: "running",
		health: "healthy",
		ports: ["2283->2283/tcp"],
		cpuPercent: 1.4,
		memoryBytes: 520 * MB,
		upMs: 3 * DAY,
	},
	{
		project: "immich",
		service: "immich-machine-learning",
		name: "immich_machine_learning",
		image: "ghcr.io/immich-app/immich-machine-learning:v1.118.2",
		state: "running",
		health: "healthy",
		ports: ["3003/tcp"],
		cpuPercent: 1.1,
		memoryBytes: 780 * MB,
		upMs: 3 * DAY,
	},
	{
		project: "immich",
		service: "redis",
		name: "immich_redis",
		image: "redis:7-alpine",
		state: "running",
		health: "healthy",
		ports: ["6379/tcp"],
		cpuPercent: 0.1,
		memoryBytes: 30 * MB,
		upMs: 3 * DAY,
	},
	{
		project: "immich",
		service: "database",
		name: "immich_postgres",
		image: "tensorchord/pgvecto-rs:pg14-v0.2.0",
		state: "running",
		health: "healthy",
		ports: ["5432/tcp"],
		cpuPercent: 0.4,
		memoryBytes: 340 * MB,
		upMs: 3 * DAY,
	},
	{
		project: "immich",
		service: "microservices",
		name: "immich_microservices",
		image: "ghcr.io/immich-app/immich-server:v1.118.2",
		state: "running",
		health: null,
		ports: [],
		cpuPercent: 0,
		memoryBytes: 20 * MB,
		upMs: 3 * DAY,
	},
	{
		project: "immich",
		service: "backup",
		name: "immich_backup",
		image: "prodrigestivill/postgres-backup-local:14",
		state: "running",
		health: null,
		ports: [],
		cpuPercent: 0,
		memoryBytes: 10 * MB,
		upMs: 3 * DAY,
	},
	// tracker (git): crash loop
	{
		project: "tracker",
		service: "app",
		name: "tracker-app-1",
		image: "tracker-app:0.8.2",
		state: "restarting",
		health: "unhealthy",
		ports: ["3100->3000/tcp"],
		cpuPercent: null,
		memoryBytes: null,
		upMs: 8_000,
		exitCode: 1,
		restartCount: 7,
	},
	{
		project: "tracker",
		service: "db",
		name: "tracker-db-1",
		image: "postgres:16-alpine",
		state: "exited",
		health: null,
		ports: ["5432/tcp"],
		cpuPercent: null,
		memoryBytes: null,
		upMs: null,
		exitCode: 1,
		restartCount: 0,
	},
	{
		project: "tracker",
		service: "cache",
		name: "tracker-cache-1",
		image: "redis:7-alpine",
		state: "running",
		health: "healthy",
		ports: ["6379/tcp"],
		cpuPercent: 0.1,
		memoryBytes: 12 * MB,
		upMs: HOUR,
	},
];

/** repo, tag, size in MB, used-by stacks (informational), whether an update exists */
export const SEED_IMAGES: [string, string, number][] = [
	["jellyfin/jellyfin", "10.10.3", 812],
	["ghcr.io/jellyfin/jellyfin-vaapi-helper", "1.2", 96],
	["nextcloud", "30-apache", 1210],
	["postgres", "16-alpine", 274],
	["redis", "7-alpine", 41],
	["collabora/code", "24.04", 1840],
	["vaultwarden/server", "1.32.5", 118],
	["caddy", "2-alpine", 49],
	["ghcr.io/immich-app/immich-server", "v1.118.2", 1630],
	["ghcr.io/immich-app/immich-machine-learning", "v1.118.2", 1980],
	["tensorchord/pgvecto-rs", "pg14-v0.2.0", 530],
	["prodrigestivill/postgres-backup-local", "14", 296],
	["tracker-app", "0.8.2", 402],
	["tracker-app", "0.8.1", 401],
	["node", "22-alpine", 158],
	["alpine", "3.20", 8],
	["hello-world", "latest", 0.02],
	["portainer/portainer-ce", "2.21.2", 288],
	["traefik", "v3.1", 189],
	["grafana/grafana", "11.2.0", 465],
	["prom/prometheus", "v2.54.1", 260],
	["nginx", "1.27-alpine", 62],
	["busybox", "1.36", 4],
];

export const MOCK_BUSYBOX = "busybox:1.36";

/** The one image update of the dummy: checked by 3.9's update check against the mock registry. */
export const SEED_IMAGE_UPDATES: Record<string, string> = {
	"jellyfin/jellyfin:10.10.3": "10.10.6",
};

/**
 * The digest the mock registry has for a tag that has an update: pulling the tag makes the local image carry it (the
 * mock driver does that), so the update check finds the image up to date afterwards. `null` for every other tag: the
 * registry has what this host has.
 */
export const mockRemoteDigest = (tag: string): string | null =>
	SEED_IMAGE_UPDATES[tag] ? `sha256:${fakeId(`remote:${tag}`)}` : null;

export const sizeOf = (megabytes: number): number => Math.round(megabytes * MB);

/** name, stack, size in GB */
export const SEED_VOLUMES: [string, string | null, number][] = [
	["jellyfin_config", "jellyfin", 1.1],
	["jellyfin_cache", "jellyfin", 6.4],
	["nextcloud_data", "nextcloud", 3.2],
	["nextcloud_db", "nextcloud", 1.9],
	["vw_data", "vaultwarden", 0.02],
	["caddy_data", "vaultwarden", 0.01],
	["immich_model-cache", "immich", 4.6],
	["immich_pgdata", "immich", 8.8],
	["tracker_pg", "tracker", 0.4],
	["portainer_data", null, 0.1],
	["grafana_data", null, 0.7],
];

export const volumeBytes = (gigabytes: number): number =>
	Math.round(gigabytes * GB);

/** name, subnet, stack (the dummy's NETWORKS) */
export const SEED_NETWORKS: [string, string, string | null][] = [
	["jellyfin_default", "172.18.0.0/16", "jellyfin"],
	["nextcloud_default", "172.19.0.0/16", "nextcloud"],
	["vaultwarden_default", "172.20.0.0/16", "vaultwarden"],
	["immich_default", "172.21.0.0/16", "immich"],
	["tracker_default", "172.22.0.0/16", "tracker"],
];

export const PROXY_SUBNET = "172.30.0.0/16";

/**
 * The dummy of a second box (`seed: "box-2"`): a small set of its own. The names differ from box 1's, so the container ids
 * (hashes of the names) differ too, as on two real hosts.
 */
export const BOX2_SEED: {
	images: [string, string, number][];
	networks: [string, string, string | null][];
	volumes: [string, string | null, number][];
	containers: SeedContainer[];
} = {
	images: [
		["louislam/uptime-kuma", "2", 430],
		["traefik/whoami", "latest", 7],
	],
	networks: [["uptime_default", "172.24.0.0/16", "uptime"]],
	volumes: [["uptime_data", "uptime", 0.3]],
	containers: [
		{
			project: "uptime",
			service: "web",
			name: "uptime-web-1",
			image: "louislam/uptime-kuma:2",
			state: "running",
			health: "healthy",
			upMs: 3 * 86_400_000,
			ports: ["3001->3001/tcp"],
			cpuPercent: 0.6,
			memoryBytes: 140 * 1024 ** 2,
		},
		{
			project: "uptime",
			service: "whoami",
			name: "uptime-whoami-1",
			image: "traefik/whoami:latest",
			state: "exited",
			health: null,
			upMs: null,
			exitCode: 0,
			ports: [],
			cpuPercent: null,
			memoryBytes: null,
		},
	],
};

/** The dummy's TRACKER_LOG, as the container prints it. */
export const TRACKER_LOG_LINES: string[] = [
	"INFO tracker 0.8.2 starting",
	"ERROR ECONNREFUSED db:5432",
	"FATAL exit code 1",
	"INFO tracker 0.8.2 starting",
	"ERROR ECONNREFUSED db:5432",
	"FATAL exit code 1",
	"INFO tracker 0.8.2 starting",
	"ERROR ECONNREFUSED db:5432",
	"FATAL exit code 1",
];
