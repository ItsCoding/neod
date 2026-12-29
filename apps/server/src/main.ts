import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createHost,
	E2E_FLOWS,
	type HostSshIdentity,
	loginGates,
	mockDriveScenario,
	mockEncryptionMode,
} from "@neo/host";
import { FeatureId, FILES } from "@neo/shared";
import { z } from "zod";
import { seedMockHistory } from "./activity/procs/mock-seed.js";
import { createApp } from "./app.js";
import { featuresWithAppLogin, nameOwnerPerson } from "./app-login/ground.js";
import { mockPasskeyRpId } from "./auth/passkeys.js";
import { createAuth } from "./auth/sessions.js";
import { createCatchUpGate } from "./catchup.js";
import { isHttps } from "./context.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { owner } from "./db/schema.js";
import { seedMockDrives } from "./diskuse/mock-seed.js";
import { seedMockDiskApps } from "./diskuse/mock-seed-apps.js";
import { DROP_PUBLIC_SOCKET } from "./drop/internal-protocol.js";
import { parseFeatureList } from "./feature-list.js";
import {
	createLocalExecutor,
	createRoutingExecutor,
	createSocketExecutor,
} from "./files/executor.js";
import {
	enrolMockMachines,
	mockMachineFiles,
	seedMockFiles,
} from "./files/mock.js";
import { withImageProjects } from "./files/ops.js";
import { FilesService } from "./files/service.js";
import { readGatewaySettings } from "./gateway/service.js";
import { SYSTEM_MOVE_RECORD } from "./helper/paths.js";
import { ChildRunner } from "./jobs/child-runner.js";
import { offlineInaccessiblePaths } from "./jobs/offline-paths.js";
import { SystemdRunner } from "./jobs/systemd-runner.js";
import { mockGatewayNet, mockIconGet, mockQueryA } from "./mock-net.js";
import { NetflowsTestEnv } from "./netflows/test-env.js";
import { hasPowerButton } from "./power/button.js";
import { isEncryptedHost, prebootConfPresent } from "./preboot-host/config.js";
import { PrebootHost } from "./preboot-host/service.js";
import { loadKeyFile } from "./secrets/keyfile.js";
import { mockEnvFilePath, writeMockEnvFile } from "./settings/mock-env-file.js";
import { wallJobEnv, wallOptions } from "./stacks/wall-options.js";
import { folderFailureText } from "./startup-error.js";
import { UNLOCK_CERT_PREPARE_MARKER } from "./statelock/config.js";
import { UnlockLog } from "./statelock/log.js";
import { startPasteSweep } from "./terminal/paste.js";
import { createSshIdentity } from "./vault/identity.js";

// A start that fails on a folder says which one, before Node prints its own report (the monitor only observes: the process
// still ends the way it did). Once the server listens, an error at run time gets no folder hint.
let listening = false;
process.on("uncaughtExceptionMonitor", (error) => {
	const text = folderFailureText(error, listening);
	if (text) console.error(text);
});

const list = (value: string) =>
	value
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);

const Env = z.object({
	NEO_HOST: z.enum(["mock", "real"]).default("mock"),
	NEO_DB: z.string().default("/var/lib/neo/neo.db"),
	NEO_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
	NEO_BIND: z.string().default("127.0.0.1"),
	NEO_ORIGINS: z.string().optional(),
	// The account terminal sessions run as (the real host logs in to it over ssh). Required for NEO_HOST=real.
	NEO_LOGIN_USER: z.string().min(1).optional(),
	NEO_FEATURES: z.string().default("home"),
	NEO_WEB_DIST: z.string().optional(),
	// auto: Secure `__Host-` cookie for https origins, plain `neo_session` for http ones (per request when the list is mixed).
	NEO_COOKIE_SECURE: z.enum(["auto", "true", "false"]).default("auto"),
	// The AES key of the ssh key vault (`neo secrets init` makes it). Must be 0600.
	NEO_SECRET_KEY: z.string().default("/var/lib/neo/secret.key"),
	// Where background jobs keep their files (params, progress, status, log). Must be 0700, owned by the service user.
	NEO_JOBS_DIR: z.string().default("/var/lib/neo/jobs"),
	// Where chunked ISO uploads are staged before the upload job copies them into the library. Must be 0700, owned by the service user.
	NEO_UPLOADS_DIR: z.string().default("/var/lib/neo/uploads"),
	// Where disk exports are made and kept (the download route serves from here), and where their copies are staged.
	NEO_EXPORTS_DIR: z.string().default("/var/lib/neo/exports"),
	NEO_STAGING_DIR: z.string().default("/var/lib/neo/staging"),
	// Where neo Drop keeps its files when the owner has not chosen a NAS share. Must be 0700, owned by the service user.
	NEO_DROP_DIR: z.string().default("/var/lib/neo/drop"),
	// neo's runtime folder for Drop: the links, id files and socket of the confined file process (neo-drop-files.service).
	NEO_DROP_RUN_DIR: z.string().default("/run/neo-drop"),
	// auto: the real host uses the confined unit, the mock host runs the file server inside neo. "in-process" on a real host is for
	// a VM without the unit and gives up the confinement.
	NEO_DROP_FILES: z.enum(["auto", "confined", "in-process"]).default("auto"),
	// The unix socket neo-drop-public talks to (mode 0660, group neo-drop). On the real host it is /run/neo-drop/api.sock; elsewhere
	// nothing listens unless this is set (a development setup that runs the public service).
	NEO_DROP_API_SOCKET: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]{1,200}\.sock$/)
		.optional(),
	// The unix socket neo-signin-public talks to (mode 0660; its group comes from the folder). On the real host it is
	// /run/neo-signin/api.sock; elsewhere nothing listens unless this is set. Only with the feature `app-login.provider`.
	NEO_SIGNIN_API_SOCKET: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]{1,200}\.sock$/)
		.optional(),
	// The unix socket of neo-drop-public (neo-drop-public.socket makes it): Caddy's tunnel server sends the Drop hostname there.
	NEO_DROP_PUBLIC_SOCKET: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]{1,200}\.sock$/)
		.default(DROP_PUBLIC_SOCKET),
	// Docker stacks: inline and git projects live in NEO_STACKS_ROOT (group neo writable); the generated override and env files in NEO_STACKS_STATE (0700).
	NEO_STACKS_ROOT: z.string().default("/srv/stacks"),
	NEO_STACKS_STATE: z.string().default("/var/lib/neo/stacks"),
	// The App Store: neo's checkout of the catalog templates.
	NEO_CATALOG_DIR: z.string().default("/var/lib/neo/catalog/coolify"),
	// Docker backups (4.4): the restic image (`repo@sha256:...`, written by the installer) and restic's cache folder.
	NEO_RESTIC_IMAGE: z.string().optional(),
	NEO_RESTIC_CACHE: z.string().default("/var/lib/neo/restic-cache"),
	// The tunnel ingress listener (webhooks, later the Access-gated panel): loopback only, reached through Caddy's `tunnel` server.
	NEO_TUNNEL_INGRESS_PORT: z.coerce
		.number()
		.int()
		.min(1)
		.max(65535)
		.default(8091),
	// The Desktop view's service-auth listener (forward-auth for desktop-only apps): a Unix socket in neo's runtime directory
	// (RuntimeDirectory=neo), dialled by Caddy. Not a TCP port: any local process could bind a loopback port.
	NEO_SVC_AUTH_SOCKET: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]{1,200}\.sock$/)
		.default("/run/neo/svc-auth.sock"),
	// The sign-in host of `app-login` (`login.<zone>`): a Unix socket of its own, for the same reason.
	NEO_APP_LOGIN_SOCKET: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]{1,200}\.sock$/)
		.default("/run/neo/app-login.sock"),
	// The Desktop view's custom wallpaper (one WebP named by its SHA-256). Created 0700 by the service user on first upload.
	NEO_WALLPAPER_DIR: z.string().default("/var/lib/neo/desktop/wallpaper"),
	// The apps' own icons found at their upstreams (milestone AI): a cache, so it may be emptied at any time.
	NEO_ICONS_DIR: z.string().default("/var/lib/neo/desktop/icons"),
	// The Notes app's attachments and JSON backup when no NAS share is chosen (the owner is warned in the app). Created 0700.
	NEO_NOTES_DIR: z.string().default("/var/lib/neo/notes"),
	// The Assistant's screenshots (shots/) and attached files (attachments/). Created 0700 on first use.
	NEO_ASSISTANT_DIR: z.string().default("/var/lib/neo/assistant"),
	// Memory's stored sessions (feature `memory`); its other folders are beside it (`memoryDirs`). Made on first use.
	NEO_MEMORY_DIR: z.string().default("/var/lib/neo/memory"),
	NEO_MEMORY_SOCKET: z.string().default("/run/neo-memory/index.sock"),
	// Tests only: every git poll interval is this many seconds.
	NEO_GIT_POLL_SECONDS: z.coerce.number().int().min(1).max(3600).optional(),
	// The address plan of stage 72 (D6) and the host's LAN address, written to neo.env by the installer.
	NEO_DOCKER_PROXY_SUBNET: z.string().optional(),
	NEO_DOCKER_LAN_SUBNET: z.string().optional(),
	NEO_DOCKER_POOL: z.string().optional(),
	NEO_LAN_IP: z.string().optional(),
	// systemd: jobs are transient units neo-job-<id> (survive a restart of neo, sandboxed). child: detached child processes (development).
	NEO_JOB_RUNNER: z.enum(["systemd", "child"]).default("systemd"),
	// "1" lets a running machine with a TPM be snapshotted (provisional, L8).
	NEO_TPM_LIVE_SNAPSHOTS: z.string().optional(),
	// Mock host only: capacity of the VM pool in bytes (the e2e tests make it small to see the disk guard).
	NEO_MOCK_POOL_BYTES: z.coerce.number().int().positive().optional(),
	// The Tailscale CLI neo reads the status from (tests point it at a fake script).
	NEO_TAILSCALE_BIN: z.string().min(1).default("/usr/bin/tailscale"),
	// neo-helper's socket (root helper for the QEMU log, image headers and NFS mount units).
	NEO_HELPER_SOCKET: z.string().min(1).default("/run/neo-helper/helper.sock"),
	// Caddy's admin socket and binary (the gateway). The socket is the only way neo talks to Caddy.
	NEO_CADDY_SOCKET: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]+$/)
		.default("/run/neo-caddy/admin.sock"),
	NEO_CADDY_BIN: z.string().min(1).default("/opt/neo/caddy/caddy"),
	// acme: Let's Encrypt through the Cloudflare DNS challenge. internal: Caddy's own CA (tests, and hosts without a domain).
	NEO_GATEWAY_ISSUER: z.enum(["acme", "internal"]).default("acme"),
	// staging for the first real issuance (rate limits), production afterwards.
	NEO_GATEWAY_ACME_CA: z.enum(["production", "staging"]).default("production"),
	// The Cloudflare API; tests point it at a fake. https, or http on a loopback address.
	NEO_CLOUDFLARE_API: z
		.string()
		.regex(
			/^(https:\/\/[A-Za-z0-9.-]+(:\d+)?|http:\/\/127\.0\.0\.1(:\d+)?)(\/[A-Za-z0-9._/-]*)?$/,
		)
		.default("https://api.cloudflare.com/client/v4"),
	// The Access signing keys (JWKS) of the Zero Trust team. Tests only: honoured when NEO_CLOUDFLARE_API is not Cloudflare's own,
	// so a production panel can never be pointed at keys somebody else serves.
	// cloudflared (3.12): the token file neo writes (0600, systemd reads it as the unit's credential), its log, its metrics address.
	NEO_CLOUDFLARED_TOKEN_FILE: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]+$/)
		.default("/var/lib/neo/cloudflared/tunnel.token"),
	NEO_CLOUDFLARED_LOG: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]+$/)
		.default("/var/log/neo-cloudflared/cloudflared.log"),
	NEO_CLOUDFLARED_METRICS: z
		.string()
		.regex(/^http:\/\/127\.0\.0\.1:\d+$/)
		.default("http://127.0.0.1:20241"),
	NEO_CLOUDFLARE_ACCESS_CERTS: z
		.string()
		.regex(/^http:\/\/127\.0\.0\.1(:\d+)?(\/[A-Za-z0-9._/-]*)?$/)
		.optional(),
	// Where the Cloudflare token and the DNS configuration are written (the e2e tests use temporary directories).
	NEO_GATEWAY_TOKEN_FILE: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]+$/)
		.default("/var/lib/neo-gateway/caddy/cf-dns-token"),
	// The directory of the VS Code sockets (neo, group of the gateway account, mode 2750; install stage 75). The mock host uses a folder of its own.
	NEO_VSCODE_SOCKET_DIR: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]+$/)
		.optional(),
	NEO_DNS_DIR: z
		.string()
		.regex(/^\/[A-Za-z0-9._/-]+$/)
		.default("/var/lib/neo-gateway/dns"),
	// The file browser: the largest upload in bytes (default 4 GiB).
	NEO_FILES_MAX_UPLOAD_BYTES: z.coerce
		.number()
		.int()
		.positive()
		.max(Number.MAX_SAFE_INTEGER)
		.default(FILES.DEFAULT_MAX_UPLOAD_BYTES),
	// Mock host only: the folder the file browser shows as its root (default: a temporary folder, seeded).
	NEO_MOCK_FILES_DIR: z.string().min(1).optional(),
	// The sockets of neo-files-host.socket and neo-files-roots.socket (install stage 73).
	NEO_FILES_SOCKET_DIR: z.string().default("/run/neo-files"),
	// Mock host only: "1" gives two machines of the mock seed terminal access, so their files can be looked at.
	NEO_MOCK_MACHINES: z.enum(["1"]).optional().catch(undefined),
	// Mock host only: the folder the mock NFS shares are made in (default: a temporary folder).
	NEO_MOCK_NAS_DIR: z.string().min(1).optional(),
	// Mock host only, for the e2e specs: "1" lets the request header `x-neo-mock-network` set the network of a request. A real host
	// ignores it.
	NEO_MOCK_NETWORK_HEADER: z.enum(["1"]).optional().catch(undefined),
	// Mock host only, for the e2e specs: "localhost" makes the passkeys' RP ID `localhost` (the panel is opened as
	// `http://localhost:<port>`). A real host ignores it, and anything but "localhost" reads as not set.
	NEO_MOCK_PASSKEY_RP_ID: z.literal("localhost").optional().catch(undefined),
	// Mock host only: "1" gives Settings > Updates a pretend GitHub with one signed build per channel and a pretend install
	// (updates/mock-update.ts); NEO_MOCK_UPDATE_FAIL makes one step fail, NEO_MOCK_UPDATE_MS sets how long the install takes. A real
	// host ignores all of them. NEO_MOCK_UPDATE_FIXTURES names a folder that gets the three files of a signed `local` build (for the e2e
	// specs of the build file upload).
	NEO_MOCK_RELEASE_FEED: z.enum(["1"]).optional().catch(undefined),
	// Mock host only: more Docker volumes to look at in Files (scripts/dev.mjs and the volumes spec).
	NEO_MOCK_VOLUMES: z.enum(["1"]).optional().catch(undefined),
	// "0": the mock host asks an Anthropic client (a fake one, in a spec) instead of its stand-in for facts
	NEO_MOCK_DRAW: z.enum(["0"]).optional().catch(undefined),
	NEO_MOCK_UPDATE_FAIL: z
		.enum(["install", "health", "signature"])
		.optional()
		.catch(undefined),
	NEO_MOCK_UPDATE_FIXTURES: z.string().min(1).optional().catch(undefined),
	NEO_MOCK_UPDATE_MS: z.coerce
		.number()
		.int()
		.min(0)
		.max(60000)
		.optional()
		.catch(undefined),
	// Mock host only, for the e2e specs: NEO_MOCK_FLOWS (the scripted flows of the Network tab, only "e2e"), NEO_GEOIP_DIR and
	// NEO_NETFLOWS_LEARNING_MS. A malformed value is read as not set, so it never stops neo.
	...NetflowsTestEnv,
});

/** Without the secret key file the vault is off: the real terminal driver gets this error and never logs in with another key. */
class NoVaultIdentity implements HostSshIdentity {
	async open(): Promise<never> {
		throw new Error(
			'the ssh key vault is disabled (secret key file missing): run "sudo neo secrets init"',
		);
	}
}

const env = Env.parse(process.env);
if (env.NEO_HOST === "real" && !env.NEO_LOGIN_USER) {
	throw new Error(
		"NEO_HOST=real needs NEO_LOGIN_USER (the account terminal sessions run as)",
	);
}
const origins = list(
	env.NEO_ORIGINS ??
		`http://127.0.0.1:${env.NEO_PORT},http://localhost:${env.NEO_PORT}`,
);
// Resolves to apps/web/dist from both src and dist.
const builtWeb = new URL("../../web/dist", import.meta.url);
const webDist =
	env.NEO_WEB_DIST ?? (existsSync(builtWeb) ? builtWeb.pathname : undefined);

const db = openDb(env.NEO_DB);
runMigrations(db);
const now = () => Date.now();
// A key file that exists but is unreadable or has the wrong mode stops the start; a missing one only disables the vault.
const dataKey = existsSync(env.NEO_SECRET_KEY)
	? loadKeyFile(env.NEO_SECRET_KEY)
	: undefined;
// The mock host keeps its NFS shares as folders here, so Disk > NAS shares can browse and write like on a real mount.
const mockNas =
	env.NEO_HOST === "mock"
		? (env.NEO_MOCK_NAS_DIR ?? join(tmpdir(), `neo-mock-nas-${process.pid}`))
		: undefined;
// The folder the mock host's file browser works in (its root); the mock helper puts mounted drives below it.
const mockFilesRoot =
	env.NEO_MOCK_FILES_DIR ?? join(tmpdir(), `neo-mock-files-${process.pid}`);
// The sockets of the VS Code servers (a real host: the directory the installer made; the mock host: a private folder).
// The mock's path is short on purpose: a unix socket path is limited to about 100 bytes.
const vscodeSocketDir =
	env.NEO_VSCODE_SOCKET_DIR ??
	(env.NEO_HOST === "mock" ? `/tmp/neo-vsc-${process.pid}` : undefined);
if (env.NEO_HOST === "mock" && vscodeSocketDir)
	mkdirSync(vscodeSocketDir, { recursive: true, mode: 0o700 });
const host = createHost(
	{ NEO_HOST: env.NEO_HOST },
	{
		mockHelper: mockNas
			? {
					mountRoot: mockNas,
					seed: true,
					// A mounted drive is a folder of the mock file browser's tree, so "Open in Files" has something to open.
					mediaRoot: join(mockFilesRoot, "media", "neo"),
				}
			: undefined,
		// L8: live snapshots of a machine with a TPM are off until the owner sets this in neo.env.
		vm: { tpmLiveSnapshots: env.NEO_TPM_LIVE_SNAPSHOTS === "1" },
		tailscale: { bin: env.NEO_TAILSCALE_BIN },
		helper: { socket: env.NEO_HELPER_SOCKET },
		caddy: { socket: env.NEO_CADDY_SOCKET, bin: env.NEO_CADDY_BIN },
		mockNetflows: env.NEO_MOCK_FLOWS === "e2e" ? E2E_FLOWS : undefined,
		// what Compose may open (docs/stack-files.md): the owner switches it off in neo.env only
		docker: wallOptions(process.env),
		mockDocker: env.NEO_MOCK_VOLUMES ? { demoVolumes: true } : undefined,
		mockVm: env.NEO_MOCK_POOL_BYTES
			? { poolBytes: env.NEO_MOCK_POOL_BYTES }
			: undefined,
		...(env.NEO_LOGIN_USER
			? {
					terminal: {
						loginUser: env.NEO_LOGIN_USER,
						identity: dataKey
							? createSshIdentity({ db, dataKey, now })
							: new NoVaultIdentity(),
					},
				}
			: {}),
	},
);
// The mock host's pretend update path (a pretend GitHub, a pretend root check and a pretend install). It is loaded only here, only on
// the mock host and only when asked for: a real host never imports it.
const mockUpdate =
	env.NEO_HOST === "mock" && env.NEO_MOCK_RELEASE_FEED === "1"
		? await (async () => {
				const { createMockUpdate } = await import("./updates/mock-update.js");
				const { readRunningRelease, releaseRootOfModule } = await import(
					"./updates/releases.js"
				);
				const base = join(tmpdir(), `neo-mock-update-${process.pid}`);
				mkdirSync(join(base, "updates"), { recursive: true, mode: 0o700 });
				const running = readRunningRelease(
					releaseRootOfModule(),
					JSON.parse(
						readFileSync(new URL("../package.json", import.meta.url), "utf8"),
					).version,
					fileURLToPath(
						new URL("../drizzle/meta/_journal.json", import.meta.url),
					),
				);
				const update = createMockUpdate({
					clock: now,
					running,
					dir: join(base, "updates"),
					rootDir: join(base, "root"),
					fail: env.NEO_MOCK_UPDATE_FAIL,
					installMs: env.NEO_MOCK_UPDATE_MS,
					fixturesDir: env.NEO_MOCK_UPDATE_FIXTURES,
				});
				return { update, running, base };
			})()
		: undefined;
const { features: listedFeatures, unknown: unknownFeatures } = parseFeatureList(
	env.NEO_FEATURES,
);
// app-login stays off while an app holds the name of its sign-in host; the warning is logged with the others below
const { features, warning: appLoginWarning } = featuresWithAppLogin(
	db,
	listedFeatures,
);
nameOwnerPerson(db, env.NEO_LOGIN_USER, Date.now());
// Mock host only (the guard is inside): 7 scripted days for Activity > Processes > History.
seedMockHistory(db, { host: env.NEO_HOST, features, now: Date.now() });
// ... and 30 days written per drive for Disk > Drives, in the situation `NEO_MOCK_DRIVE_HEALTH` names.
const driveScenario = mockDriveScenario(process.env.NEO_MOCK_DRIVE_HEALTH);
seedMockDrives(db, {
	host: env.NEO_HOST,
	scenario: driveScenario,
	secondBox: process.env.NEO_MOCK_BOX === "1",
	now: Date.now(),
});
// ... and what the apps read and wrote on those days, for Activity > Disk use (not with `NEO_MOCK_DISK_USE=fresh`).
seedMockDiskApps(db, {
	host: env.NEO_HOST,
	scenario: driveScenario,
	secondBox: process.env.NEO_MOCK_BOX === "1",
	now: Date.now(),
	fresh: process.env.NEO_MOCK_DISK_USE === "fresh",
});
// The file browser. On the real host two systemd socket units serve it, each starting a helper per connection: the
// host one runs as the account the terminal runs as (home, /etc, /var/log ...), the roots one runs as the neo user in
// a sandbox that sees the live NAS mounts (shares, stacks, VM images). No ssh: file bytes go straight between the
// browser's request and the socket. The mock host has no such accounts: a folder is its root, and both helpers run in
// this process.
const filesPlaces = [
	{ id: "shares", label: "Shares", path: "/mnt/neo" },
	// The mock host's files live in its own folder tree, which has /srv/stacks whatever the stacks service uses.
	{
		id: "stacks",
		label: "Stacks",
		path: env.NEO_HOST === "mock" ? "/srv/stacks" : env.NEO_STACKS_ROOT,
	},
	{ id: "images", label: "Images", path: "/var/lib/libvirt/images" },
	// Removable drives that neo mounted (Disk > Drives): one folder per drive below /media/neo; the place shows while one is mounted.
	// (Last on purpose: the mock executor below picks the shares and the stacks by their place in this list.)
	{ id: "drives", label: "Drives", path: "/media/neo" },
] as const;
const rootPaths = filesPlaces.map((place) => place.path);
let files: FilesService | undefined;
if (env.NEO_HOST === "real" && env.NEO_LOGIN_USER) {
	files = new FilesService({
		user: env.NEO_LOGIN_USER,
		maxUploadBytes: env.NEO_FILES_MAX_UPLOAD_BYTES,
		places: [...filesPlaces],
		executor: createRoutingExecutor({
			rootPaths,
			host: createSocketExecutor({
				path: join(env.NEO_FILES_SOCKET_DIR, "host.sock"),
				label: "The file service for the host",
				unit: "neo-files-host.socket",
			}),
			roots: createSocketExecutor({
				path: join(env.NEO_FILES_SOCKET_DIR, "roots.sock"),
				label: "The file service for shares, stacks and images",
				unit: "neo-files-roots.socket",
			}),
		}),
	});
} else if (env.NEO_HOST === "mock") {
	const root = mockFilesRoot;
	await seedMockFiles(root);
	files = new FilesService({
		user: "neo",
		maxUploadBytes: env.NEO_FILES_MAX_UPLOAD_BYTES,
		places: [...filesPlaces],
		executor: createRoutingExecutor({
			rootPaths,
			host: createLocalExecutor({ root, user: "neo" }),
			roots: createLocalExecutor({
				root,
				user: "neo",
				allow: rootPaths,
				split: withImageProjects(
					[rootPaths[0] ?? "", rootPaths[1] ?? "", rootPaths[3] ?? ""],
					[rootPaths[1] ?? ""],
				),
			}),
		}),
	});
}
let stateLockConfigError: string | null = null;
// Preboot encryption: a preboot.conf (valid or not) on the real host; the mock host takes its mode from NEO_MOCK_ENCRYPTION (dev loop, e2e).
const mockEncryption = mockEncryptionMode(process.env.NEO_MOCK_ENCRYPTION);
const realHost = env.NEO_HOST === "real";
const prebootEnabled = realHost
	? prebootConfPresent()
	: mockEncryption !== "none";
// The real host asks about a preboot.conf every time (one lstat): a host that gets it while neod runs (an in-place encryption is armed)
// is encrypted from then on without a restart. It also watches for the steps that come before the conf exists (an armed request, a
// refusal, a split of /boot that is not finished): `watch`. The mock host decides by its mode, once.
const preboot = new PrebootHost({
	helper: host.helper,
	enabled: realHost ? () => prebootConfPresent() : prebootEnabled,
	watch: realHost,
	now,
});
const encryptedAtStart =
	realHost &&
	(await isEncryptedHost({
		onError: (e) => {
			stateLockConfigError = e.message;
		},
	}));
// `configured` means "this host is encrypted": the bind lock, preboot encryption, or a config file of either that is there but broken.
// Every consumer of the unlock log that treats a locked host differently (no reboot by itself, no plain NAS export, ...) reads it.
const unlockLog = new UnlockLog({
	db,
	configured: realHost
		? () => encryptedAtStart || prebootConfPresent()
		: prebootEnabled,
	...(realHost || prebootEnabled
		? { readPrebootAttempts: () => preboot.attempts() }
		: {}),
	certificatePrepared:
		env.NEO_HOST === "real" && existsSync(UNLOCK_CERT_PREPARE_MARKER),
	now,
});
// Whether the NUC has a power button neo-power can read: looked at once at the start (the hardware does not change while neo runs).
// Only the real host reads it: the mock host (dev, e2e) has no button whatever machine it runs on.
const hasButton =
	env.NEO_HOST === "real" &&
	hasPowerButton(
		() => readFileSync("/proc/bus/input/devices", "utf8"),
		// A VM's button belongs to the hypervisor (install stage 61 leaves it to logind there): `systemd-detect-virt --vm` exits 0.
		() => {
			try {
				execFileSync("systemd-detect-virt", ["--vm", "--quiet"], {
					stdio: "ignore",
					timeout: 5000,
				});
				return true;
			} catch {
				return false;
			}
		},
	);
if (env.NEO_HOST === "mock" && env.NEO_MOCK_MACHINES === "1")
	enrolMockMachines(db, now());
const app = await createApp({
	db,
	// The mock host's machines are this computer: their files are folders of their own, never a command run here.
	machineFilesBuild:
		env.NEO_HOST === "mock"
			? mockMachineFiles(`${mockFilesRoot}-machines`, {
					maxUploadBytes: env.NEO_FILES_MAX_UPLOAD_BYTES,
				})
			: undefined,
	powerButton: () => hasButton,
	// the record is written by the move tool; the same one-lstat rule as for preboot.conf
	...(realHost
		? { systemMoveRecord: () => prebootConfPresent(SYSTEM_MOVE_RECORD) }
		: {}),
	services: { statelock: unlockLog, preboot },
	// What neo missed while it was down (and, with the state lock, while it was locked) runs once, two minutes after the start and a
	// minute apart; the mock host (dev, e2e) does not wait.
	catchUp: createCatchUpGate(
		now,
		env.NEO_HOST === "real" ? {} : { delayMs: 0, staggerMs: 0 },
	),
	files,
	// network.gateway.lock exits with 75; systemd starts neo again, bound to loopback (see the bind below).
	exit: (code) => void shutdown(code),
	auth: createAuth(db, {
		now,
		dataKey,
		passkeyRpId: mockPasskeyRpId(env.NEO_HOST, env.NEO_MOCK_PASSKEY_RP_ID),
	}),
	host: mockUpdate
		? { ...host, helper: mockUpdate.update.helper(host.helper) }
		: host,
	// The mock host runs jobs in this process; the real one hands them to a runner that outlives a restart.
	jobs:
		env.NEO_HOST === "real"
			? {
					root: env.NEO_JOBS_DIR,
					mode: "runner",
					// A job process does not see neo.env: what the stack jobs read (the database, the key, the folders, the address plan).
					env: {
						NEO_DB: env.NEO_DB,
						NEO_SECRET_KEY: env.NEO_SECRET_KEY,
						// the address of the panel: the heads-up before an iCloud run is signed with it (the VAPID subject)
						NEO_ORIGINS: origins.join(","),
						NEO_STACKS_ROOT: env.NEO_STACKS_ROOT,
						NEO_STACKS_STATE: env.NEO_STACKS_STATE,
						// the owner's switch for the limit on what Compose may open
						...wallJobEnv(process.env),
						NEO_RESTIC_CACHE: env.NEO_RESTIC_CACHE,
						// G1-8 m-29: neo's folders, so the deploy-time gate refuses them as bind sources where neo.env puts them
						NEO_JOBS_DIR: env.NEO_JOBS_DIR,
						NEO_UPLOADS_DIR: env.NEO_UPLOADS_DIR,
						NEO_STAGING_DIR: env.NEO_STAGING_DIR,
						NEO_EXPORTS_DIR: env.NEO_EXPORTS_DIR,
						NEO_DNS_DIR: env.NEO_DNS_DIR,
						...(env.NEO_DOCKER_PROXY_SUBNET
							? { NEO_DOCKER_PROXY_SUBNET: env.NEO_DOCKER_PROXY_SUBNET }
							: {}),
						...(env.NEO_DOCKER_LAN_SUBNET
							? { NEO_DOCKER_LAN_SUBNET: env.NEO_DOCKER_LAN_SUBNET }
							: {}),
						...(env.NEO_DOCKER_POOL
							? { NEO_DOCKER_POOL: env.NEO_DOCKER_POOL }
							: {}),
						...(env.NEO_LAN_IP ? { NEO_LAN_IP: env.NEO_LAN_IP } : {}),
					},
					runner:
						env.NEO_JOB_RUNNER === "child"
							? new ChildRunner({ root: env.NEO_JOBS_DIR })
							: new SystemdRunner({
									root: env.NEO_JOBS_DIR,
									// Jobs that read images of unknown origin do not see neo's secrets, its database or its settings.
									inaccessiblePaths: offlineInaccessiblePaths(env),
								}),
				}
			: { root: env.NEO_JOBS_DIR, mode: "in-process" },
	storage: mockNas ? { mountRoot: mockNas } : undefined,
	uploads: { dir: env.NEO_UPLOADS_DIR },
	drop: {
		dir: env.NEO_DROP_DIR,
		runDir: env.NEO_DROP_RUN_DIR,
		confined:
			env.NEO_DROP_FILES === "confined" ||
			(env.NEO_DROP_FILES === "auto" && env.NEO_HOST === "real"),
		...(env.NEO_HOST === "mock" ? { mockDisks: mockFilesRoot } : {}),
		publicSocket: env.NEO_DROP_PUBLIC_SOCKET,
		apiSocket:
			env.NEO_DROP_API_SOCKET ??
			(env.NEO_HOST === "real"
				? `${env.NEO_DROP_RUN_DIR}/api.sock`
				: undefined),
	},
	stacks: {
		projects: env.NEO_STACKS_ROOT,
		state: env.NEO_STACKS_STATE,
		proxySubnet: env.NEO_DOCKER_PROXY_SUBNET,
		lanSubnet: env.NEO_DOCKER_LAN_SUBNET,
		dockerPool: env.NEO_DOCKER_POOL,
		lanIp: env.NEO_LAN_IP,
	},
	// Only the real host fetches the catalog; the mock host reads neo's test templates.
	catalog: { dir: env.NEO_CATALOG_DIR, mock: env.NEO_HOST !== "real" },
	notes: { dir: env.NEO_NOTES_DIR },
	assistant: { dir: env.NEO_ASSISTANT_DIR },
	memory: {
		dir: env.NEO_MEMORY_DIR,
		nasBind: env.NEO_HOST === "real",
		socket: env.NEO_HOST === "real" ? env.NEO_MEMORY_SOCKET : undefined,
		fetch: env.NEO_HOST === "real" ? globalThis.fetch : undefined,
		// the mock host draws with a stand-in and writes no pages; a spec with a fake Anthropic turns the stand-in off
		mockDraw: env.NEO_HOST === "mock" && env.NEO_MOCK_DRAW !== "0",
	},
	// Updating neo itself needs the root helper and the installer's folders: real host only.
	neoUpdate: mockUpdate
		? {
				enabled: true,
				dir: join(mockUpdate.base, "updates"),
				backupsDir: join(mockUpdate.base, "backups"),
				rootDir: join(mockUpdate.base, "root"),
				folders: {
					releasesDir: join(mockUpdate.base, "releases"),
					currentLink: join(mockUpdate.base, "current"),
				},
				running: mockUpdate.running,
				freeBytes: async () => 2 ** 40,
				keys: mockUpdate.update.keys,
				keyInfo: mockUpdate.update.keyInfo,
				highest: mockUpdate.update.highest,
				feed: mockUpdate.update.feed,
			}
		: { enabled: env.NEO_HOST === "real" },
	// The mock host sends no packet: its connectivity probes answer from the mock.
	connectivity: { mock: env.NEO_HOST === "mock" },
	// ... and so does its speed test: a fake run of ten seconds.
	// Only the real host measures: every other createApp gets an engine that fetches and spawns nothing.
	speedtest: {
		mock: env.NEO_HOST === "mock",
		real: env.NEO_HOST === "real",
	},
	// Only the real host looks names up at the resolver and pings while it waits for a woken device.
	lan: { real: env.NEO_HOST === "real" },
	netflowsTest:
		env.NEO_HOST === "mock"
			? {
					geoipDir: env.NEO_GEOIP_DIR,
					learningMs: env.NEO_NETFLOWS_LEARNING_MS,
				}
			: undefined,
	appLogin: { socket: env.NEO_APP_LOGIN_SOCKET },
	// no name is published yet, so the public part is told there is nothing to serve
	signIn: {
		apiSocket:
			env.NEO_SIGNIN_API_SOCKET ??
			(env.NEO_HOST === "real" ? "/run/neo-signin/api.sock" : undefined),
	},
	// The listener Caddy asks about every request of a desktop-only app; the gateway's configuration dials the same socket.
	desktop: {
		svcAuth: { socket: env.NEO_SVC_AUTH_SOCKET },
		wallpaperDir: env.NEO_WALLPAPER_DIR,
		iconsDir: env.NEO_ICONS_DIR,
		// No app answers at a mock route's address: sample icons, so the Desktop shows an app with and without one.
		...(env.NEO_HOST === "mock" ? { iconGet: mockIconGet } : {}),
	},
	git: {
		ingress: { port: env.NEO_TUNNEL_INGRESS_PORT },
		pollSeconds: env.NEO_GIT_POLL_SECONDS,
	},
	exports: { dir: env.NEO_EXPORTS_DIR, stagingDir: env.NEO_STAGING_DIR },
	// ponytail: the mock host's NAS is a folder on the machine running it; a backup's space check must not depend on that disk.
	...(env.NEO_HOST === "mock" ? { backupFreeBytes: async () => 2 ** 50 } : {}),
	dataKey,
	clock: now,
	logger: true,
	gateway: {
		issuer: env.NEO_GATEWAY_ISSUER,
		acmeCa: env.NEO_GATEWAY_ACME_CA,
		adminSocket: `unix/${env.NEO_CADDY_SOCKET}|0660`,
		cloudflare: { api: env.NEO_CLOUDFLARE_API },
		tokenFile: env.NEO_GATEWAY_TOKEN_FILE,
		...(vscodeSocketDir ? { vscodeSocketDir } : {}),
		...(env.NEO_HOST === "mock" ? mockGatewayNet(now) : {}),
		// A route may not point at an address of this host (the panel's own port, the admin API, ...).
		ownAddresses: () =>
			Object.values(networkInterfaces())
				.flat()
				.filter((i) => i?.family === "IPv4")
				.map((i) => i?.address ?? ""),
	},
	cloudflare: {
		...(env.NEO_CLOUDFLARE_ACCESS_CERTS &&
		env.NEO_CLOUDFLARE_API !== "https://api.cloudflare.com/client/v4"
			? { accessCerts: env.NEO_CLOUDFLARE_ACCESS_CERTS }
			: {}),
		tunnel: {
			tokenFile: env.NEO_CLOUDFLARED_TOKEN_FILE,
			logFile: env.NEO_CLOUDFLARED_LOG,
			metrics: env.NEO_CLOUDFLARED_METRICS,
		},
	},
	// Boxes: a real host keeps the keys of its ssh transports in neo's own folder (0700); the mock host can add a second box that is
	// a child process of this dev server (`NEO_MOCK_BOX=1`, never read on a real host).
	boxes:
		env.NEO_HOST === "mock"
			? process.env.NEO_MOCK_BOX === "1"
				? {
						mock: {
							entry: new URL("./agent/main.js", import.meta.url).pathname,
							stackProjects: env.NEO_STACKS_ROOT,
							offline: driveScenario === "boxoff",
						},
					}
				: undefined
			: { tmpDir: process.env.NEO_TMP || "/var/lib/neo/tmp" },
	dns: {
		dir: env.NEO_DNS_DIR,
		...(env.NEO_HOST === "mock"
			? { queryA: mockQueryA(() => readGatewaySettings(db).names) }
			: {}),
	},
	config: {
		port: env.NEO_PORT,
		origins,
		features,
		version: JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		).version,
		webDist,
		cookieSecure: env.NEO_COOKIE_SECURE,
		loginUser: env.NEO_LOGIN_USER,
		// The installer's file, at its one place; the mock host has none and gets a made-up one.
		envFile:
			env.NEO_HOST === "mock"
				? writeMockEnvFile(mockEnvFilePath(env.NEO_DB), process.env)
				: "/etc/neo/neo.env",
		mockNetworkHeader:
			env.NEO_HOST === "mock" && env.NEO_MOCK_NETWORK_HEADER === "1",
	},
});

// A `__Host-` cookie needs HTTPS; the plain-HTTP fallback (before the gateway) has no Secure flag.
if (
	env.NEO_COOKIE_SECURE === "false" ||
	(env.NEO_COOKIE_SECURE === "auto" && !origins.some(isHttps))
) {
	app.log.warn(
		"WARNING: the session cookie is sent without Secure over plain HTTP. Use it on a trusted network only, until the HTTPS gateway is up.",
	);
}

if (stateLockConfigError !== null) {
	app.log.error(
		`${stateLockConfigError}. neod starts anyway and treats this host as encrypted (state-lock.conf and preboot.conf must be readable by the neo user)`,
	);
}

if (appLoginWarning) app.log.warn(appLoginWarning);
if (unknownFeatures.length > 0) {
	app.log.warn(
		`NEO_FEATURES names ids this release does not know, ignored: ${unknownFeatures.join(", ")}`,
	);
}

// A value other than "e2e" is read as not set (see NetflowsTestEnv); on the mock host that is worth a line, elsewhere it is ignored.
if (
	env.NEO_HOST === "mock" &&
	process.env.NEO_MOCK_FLOWS !== undefined &&
	env.NEO_MOCK_FLOWS === undefined
) {
	app.log.warn(
		`NEO_MOCK_FLOWS=${JSON.stringify(process.env.NEO_MOCK_FLOWS)} is not a known scenario (only "e2e"): the scripted flows stay off`,
	);
}

if (!dataKey) {
	app.log.warn(
		`${env.NEO_SECRET_KEY} is missing: the ssh key vault is disabled (run "sudo neo secrets init")`,
	);
}

// A setup token is a secret and never goes to the log. `neo setup-token` is the only issuer, and a restart keeps its token.
if (!db.select().from(owner).get()) {
	app.log.info(
		'No owner yet: run "sudo neo setup-token" for a setup link (open <origin>/setup?token=<token>)',
	);
}

// Pasted files older than a day are deleted from the host's private folder (the machines' are cleaned by their next upload).
const stopPasteSweep =
	env.NEO_HOST === "real" && features.includes("terminal")
		? startPasteSweep(host.terminal, (error) =>
				app.log.warn(
					{ name: error instanceof Error ? error.name : "unknown" },
					"paste folder cleanup failed",
				),
			)
		: undefined;

// close() waits for the reconcile in flight; drain() for the ssh programs to end, so no key file outlives the process.
async function shutdown(code: number): Promise<void> {
	try {
		stopPasteSweep?.();
		// whoever waits for another's sign-in to a saved server goes now: closing waits for what is in flight
		loginGates.stop();
		await app.close();
		await host.terminal.drain?.();
	} finally {
		process.exit(code);
	}
}
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.once(signal, () => void shutdown(0));
}

// Once the panel is locked to the gateway it listens on loopback only (Caddy and `ssh -L` reach it); `neo gateway unlock`
// opens the configured address again. The reason goes to the log, so the bind is never a surprise.
const locked = features.includes("gateway") && readGatewaySettings(db).locked;
const bind = locked ? "127.0.0.1" : env.NEO_BIND;
if (locked) {
	app.log.info(
		"The panel is locked to the gateway: listening on 127.0.0.1 only (sudo neo gateway unlock opens the plain address again)",
	);
}
await app.listen({ port: env.NEO_PORT, host: bind });
listening = true;
// the walks over the job folders (what killed jobs left, what failed jobs left on other boxes): once, after the hooks have run
app.runStartup();
