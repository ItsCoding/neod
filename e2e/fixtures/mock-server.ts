import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, test as base } from "@playwright/test";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../tests/fakes/fake-cloudflare.ts";
import { writeTestGeoip } from "./geoip.ts";

export { expect } from "@playwright/test";

/** The Cloudflare token the fake API accepts (zone `example.test`), for the gateway specs. */
export const FAKE_CLOUDFLARE_TOKEN =
	"cfut_E2eFakeTokenAbcdefghijklmnopqrstuvwxyz0123";
/** A token the fake API knows but which cannot edit DNS records. */
export const FAKE_CLOUDFLARE_READONLY_TOKEN =
	"cfut_E2eReadOnlyTokenabcdefghijklmnopqrstuvwxyz01";

let fakeCloudflare: Promise<FakeCloudflare> | undefined;
/** One fake Cloudflare API per test worker, started on first use. */
function cloudflare(): Promise<FakeCloudflare> {
	fakeCloudflare ??= startFakeCloudflare({
		zones: ["example.test"],
		// Microsoft Entra ID and an Authentik (OpenID Connect) next to the One-time PIN, for the login methods of Settings > Cloudflare.
		idps: "full",
		tokens: {
			[FAKE_CLOUDFLARE_TOKEN]: {},
			[FAKE_CLOUDFLARE_READONLY_TOKEN]: { dnsEdit: false },
		},
	}).then((fake) => {
		fake.server.unref();
		return fake;
	});
	return fakeCloudflare;
}

/** The fake Cloudflare of this worker: `fake.provoke({ kind: "dns-foreign", name })` puts Cloudflare out of line for the Health card. */
export const fakeCloudflareOfWorker = cloudflare;

export interface MockServer {
	/** Origin of the running server, for example http://127.0.0.1:53123. */
	baseURL: string;
	/** A one-time setup token from `neo setup-token`; valid while no owner exists. */
	setupToken: string;
	/** The setup link, `<origin>/setup?token=<token>`. */
	setupUrl: string;
	/** The folder the file browser shows as its root on the mock host. */
	filesDir: string;
	/** Where Notes keeps attachments (`files/`) and the Markdown copy when no NAS share is chosen (the local fallback). */
	notesDir: string;
	/** The server's data folder and its SQLite file (a spec may age a session there). */
	dir: string;
	dbPath: string;
	/** What the fake host shell of the Assistant specs was asked to run, one JSON line per command (`NEO_E2E_ASSISTANT=1`). */
	shellLog: string;
	/** neo Drop's public service (`E2E_DROP_PUBLIC=1`): its loopback port, and the hostname it answers for once a spec publishes it. */
	dropPublic?: { port: number; hostname: string };
	stop(): Promise<void>;
}

// Needs `tsc -b apps/server` first (the `pnpm e2e` script does it).
const SERVER_ENTRY = fileURLToPath(
	new URL("../../apps/server/dist/main.js", import.meta.url),
);
// The server prints no token; the CLI issues one against the same database, as `sudo neo setup-token` does.
const CLI_ENTRY = fileURLToPath(
	new URL("../../apps/server/dist/cli/neo.js", import.meta.url),
);
// neo Drop's public service, started beside the server by the specs that ask for it (`E2E_DROP_PUBLIC=1`).
const DROP_PUBLIC_ENTRY = fileURLToPath(
	new URL("../../apps/server/dist/drop/public/main.js", import.meta.url),
);
const START_TIMEOUT_MS = 30_000;

async function freePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const { port } = probe.address() as AddressInfo;
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	return port;
}

// The data key seals the SSH vault and the TOTP secret. Without it, two-factor set-up is refused, as on a host without `neo secrets init`.
function initSecretKey(dbPath: string, keyPath: string): void {
	execFileSync(process.execPath, [CLI_ENTRY, "secrets", "init"], {
		env: { ...process.env, NEO_DB: dbPath, NEO_SECRET_KEY: keyPath },
		encoding: "utf8",
	});
}

function issueSetupToken(dbPath: string): string {
	const token = execFileSync(process.execPath, [CLI_ENTRY, "setup-token"], {
		env: { ...process.env, NEO_DB: dbPath },
		encoding: "utf8",
	}).trim();
	if (!token) throw new Error("neo setup-token printed no token");
	return token;
}

async function waitForHealth(baseURL: string): Promise<void> {
	const deadline = Date.now() + START_TIMEOUT_MS;
	for (;;) {
		try {
			if ((await fetch(`${baseURL}/healthz`)).ok) return;
		} catch {
			// Not listening yet.
		}
		if (Date.now() > deadline)
			throw new Error(`${baseURL} never became healthy`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

/** Starts the server with `NEO_HOST=mock`, a fresh SQLite file and the `home,machines,terminal,settings,docker` features. */
export async function startMockServer(
	extraEnv: Record<string, string> = {},
): Promise<MockServer> {
	const port = await freePort();
	// E2E_BASE_HOST=localhost: the browser opens the panel as http://localhost:<port>. A passkey's RP ID must be a domain name, and an
	// IP address is none (the passkey specs). The server still listens on 127.0.0.1, which `localhost` reaches.
	const baseHost =
		extraEnv.E2E_BASE_HOST === "localhost" ? "localhost" : "127.0.0.1";
	const baseURL = `http://${baseHost}:${port}`;
	const healthURL = `http://127.0.0.1:${port}`;
	const dir = await mkdtemp(join(tmpdir(), "neo-e2e-"));
	// E2E_STACKS_OUTSIDE: the stacks folder is not below the server's data folder. A bind mount of a folder that holds neo's own files is refused,
	// so a stack that mounts another folder of its own (the dev stack of an app mounts the app folder) needs the stacks apart.
	const stacksOutside =
		extraEnv.E2E_STACKS_OUTSIDE === "1"
			? await mkdtemp(join(tmpdir(), "neo-e2e-stacks-"))
			: undefined;
	const logs: string[] = [];
	// iCloud archives on "this host" (/srv/icloud on a real one).
	await mkdir(join(dir, "icloud"));
	await mkdir(join(dir, "takeout"));
	const secretKey = join(dir, "secret.key");
	const features =
		extraEnv.NEO_FEATURES ??
		process.env.NEO_FEATURES ??
		"home,machines,terminal,settings";
	const gateway = features.split(",").includes("gateway");
	initSecretKey(join(dir, "neo.db"), secretKey);
	// The scripted flows of the Network tab come with a small GeoIP database of their public addresses (the globe needs places).
	const geoip =
		extraEnv.NEO_MOCK_FLOWS === "e2e"
			? await writeTestGeoip(join(dir, "geoip"))
			: undefined;
	// E2E_DROP_PUBLIC=1: neo Drop's public service (neo-drop-public) runs beside the server, on a loopback port of its own, talking
	// to the server over a unix socket in the test directory. The hostname it answers for is the one the spec publishes in the
	// settings (127.0.0.1: the browser's Host header), and its chunks are small so that a short file takes several.
	const dropPublic =
		extraEnv.E2E_DROP_PUBLIC === "1"
			? { port: await freePort(), socket: join(dir, "drop-api.sock") }
			: undefined;
	// E2E_NODE_ARGS: node options of the server process (the Assistant specs preload a hook that decorates the mock host).
	const nodeArgs = (extraEnv.E2E_NODE_ARGS ?? "").split(" ").filter(Boolean);
	const child = spawn(process.execPath, [...nodeArgs, SERVER_ENTRY], {
		env: {
			...process.env,
			NEO_E2E_SHELL_LOG: join(dir, "host-shell.log"),
			NEO_HOST: "mock",
			NEO_DB: join(dir, "neo.db"),
			NEO_JOBS_DIR: join(dir, "jobs"),
			NEO_UPLOADS_DIR: join(dir, "uploads"),
			NEO_DROP_DIR: join(dir, "drop"),
			NEO_ICLOUD_ROOT: join(dir, "icloud"),
			NEO_TAKEOUT_ROOT: join(dir, "takeout"),
			// A restore keeps the copy of a disk it checks here (the default is under /var/lib/neo).
			NEO_STAGING_DIR: join(dir, "staging"),
			// Restored copies of folders and what an in-place restore moves aside (the default is /var/lib/neo/restored).
			NEO_RESTORED_DIR: join(dir, "restored"),
			// The local mirror of other servers (B6; the default is /var/lib/neo/backups/mirror).
			NEO_MIRROR_DIR: join(dir, "mirror"),
			NEO_JOB_STEP_DELAY_MS: "600",
			NEO_PORT: String(port),
			NEO_BIND: "127.0.0.1",
			// E2E_EXTRA_HOSTS: names (all resolving to this machine in the browser) the panel may also be opened under.
			NEO_ORIGINS: [
				baseURL,
				...(extraEnv.E2E_EXTRA_HOSTS ?? "")
					.split(",")
					.filter(Boolean)
					.map((host) => `http://${host}:${port}`),
			].join(","),
			// The stacks engine runs for real on the mock host (mock Docker driver); its folders live in the test directory.
			// E2E_STACKS_IN_FILES: the stacks folder is the mock Files place /srv/stacks, so the Files app sees each stack's folder.
			NEO_STACKS_ROOT:
				stacksOutside ??
				(extraEnv.E2E_STACKS_IN_FILES
					? join(dir, "files", "srv", "stacks")
					: join(dir, "stacks")),
			NEO_STACKS_STATE: join(dir, "stacks-state"),
			// Sleep when idle: the waker's and the log's sockets; a file `not-ready` in it holds a waking app back.
			NEO_SLEEP_DIR: join(dir, "sleep"),
			NEO_RESTIC_CACHE: join(dir, "restic-cache"),
			NEO_CLOUDFLARED_TOKEN_FILE: join(dir, "cloudflared", "tunnel.token"),
			NEO_CLOUDFLARED_LOG: join(dir, "cloudflared", "cloudflared.log"),
			NEO_MOCK_NAS_DIR: join(dir, "nas"),
			NEO_MOCK_FILES_DIR: join(dir, "files"),
			NEO_NOTES_DIR: join(dir, "notes"),
			// The Assistant's screenshots and attached files (default /var/lib/neo/assistant).
			NEO_ASSISTANT_DIR: join(dir, "assistant"),
			// Memory's stored sessions, should a spec switch the feature on (default /var/lib/neo/memory).
			NEO_MEMORY_DIR: join(dir, "memory"),
			NEO_FEATURES:
				process.env.NEO_FEATURES ?? "home,machines,terminal,settings",
			NEO_SECRET_KEY: secretKey,
			// The gateway writes its token and the DNS configuration under the test directory; the Cloudflare API is the fake.
			NEO_GATEWAY_TOKEN_FILE: join(dir, "gateway", "cf-dns-token"),
			NEO_DNS_DIR: join(dir, "dns"),
			// The tunnel ingress listener (3.4) binds a loopback port; servers of parallel workers must not share 8091.
			NEO_TUNNEL_INGRESS_PORT: String(await freePort()),
			// The Desktop view's service-auth socket (it only starts with the desktop features and the gateway), per worker.
			NEO_SVC_AUTH_SOCKET: join(dir, "svc.sock"),
			NEO_APP_LOGIN_SOCKET: join(dir, "login.sock"),
			NEO_WALLPAPER_DIR: join(dir, "wallpaper"),
			NEO_ICONS_DIR: join(dir, "icons"),
			...(geoip ? { NEO_GEOIP_DIR: geoip } : {}),
			...(gateway
				? {
						NEO_CLOUDFLARE_API: (await cloudflare()).api,
						NEO_CLOUDFLARE_ACCESS_CERTS: (await cloudflare()).certs,
					}
				: {}),
			...(dropPublic
				? {
						NEO_DROP_API_SOCKET: dropPublic.socket,
					}
				: {}),
			...extraEnv,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	for (const stream of [child.stdout, child.stderr]) {
		stream?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
	}
	let publicChild: ReturnType<typeof spawn> | undefined;
	const stopPublic = async () => {
		if (
			publicChild &&
			publicChild.exitCode === null &&
			publicChild.signalCode === null
		) {
			const exited = once(publicChild, "exit");
			publicChild.kill("SIGTERM");
			await exited;
		}
	};

	try {
		await waitForHealth(healthURL);
		if (dropPublic) {
			publicChild = spawn(process.execPath, [DROP_PUBLIC_ENTRY], {
				env: {
					...process.env,
					NEO_DROP_PUBLIC_PORT: String(dropPublic.port),
					NEO_DROP_API_SOCKET: dropPublic.socket,
					NEO_DROP_PUBLIC_CHUNK_BYTES: "65536",
					NEO_DROP_ORIGIN_HTTP: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			for (const stream of [publicChild.stdout, publicChild.stderr]) {
				stream?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
			}
		}
		const setupToken = issueSetupToken(join(dir, "neo.db"));
		const setupUrl = `${baseURL}/setup?token=${setupToken}`;
		return {
			baseURL,
			setupToken,
			setupUrl,
			filesDir: join(dir, "files"),
			notesDir: join(dir, "notes"),
			dir,
			dbPath: join(dir, "neo.db"),
			shellLog: join(dir, "host-shell.log"),
			...(dropPublic
				? { dropPublic: { port: dropPublic.port, hostname: "127.0.0.1" } }
				: {}),
			async stop() {
				await stopPublic();
				if (child.exitCode === null && child.signalCode === null) {
					const exited = once(child, "exit");
					child.kill("SIGTERM");
					await exited;
				}
				await rm(dir, { recursive: true, force: true });
				if (stacksOutside)
					await rm(stacksOutside, { recursive: true, force: true });
			},
		};
	} catch (error) {
		publicChild?.kill("SIGKILL");
		child.kill("SIGKILL");
		await rm(dir, { recursive: true, force: true });
		if (stacksOutside)
			await rm(stacksOutside, { recursive: true, force: true });
		throw new Error(`${error}\n${logs.join("")}`);
	}
}

/**
 * Playwright test with a fresh server per test, so every test starts before the owner exists
 * (or chooses to create one). `baseURL` follows the server, so `page.goto("/setup")` just works.
 */
export const test = base.extend<{
	server: MockServer;
	baseURL: string;
	/** Extra environment of the server (`test.use({ serverEnv: { NEO_MOCK_POOL_BYTES: "..." } })`). */
	serverEnv: Record<string, string>;
}>({
	serverEnv: [{}, { option: true }],
	server: async ({ serverEnv }, use) => {
		const server = await startMockServer(serverEnv);
		await use(server);
		await server.stop();
	},
	baseURL: async ({ server }, use) => use(server.baseURL),
	context: async ({ context }, use) => {
		await pinDomTerminalRenderer(context);
		await use(context);
	},
});

/**
 * The terminal draws with WebGL by default, and the specs read the DOM renderer's rows (`.xterm-rows`). A browser that never
 * chose gets the DOM renderer; a test that picks a renderer itself keeps its pick. A spec that opens its own contexts
 * (`browser.newContext`) calls this on each.
 */
export async function pinDomTerminalRenderer(context: BrowserContext) {
	await context.addInitScript(() => {
		try {
			if (localStorage.getItem("neo.terminal.renderer") === null)
				localStorage.setItem("neo.terminal.renderer", "standard");
		} catch {
			// no storage on this document (about:blank)
		}
	});
}

/** Every Docker feature plus the pages they hang off (Settings > Names & DNS, Storage, Backups, Cloudflare): for the Docker specs that need the gateway, the tunnel, the NAS or backups. */
export const DOCKER_FEATURES = [
	"home",
	"machines",
	"terminal",
	"settings",
	"settings.network",
	"settings.storage",
	"settings.backups",
	"gateway",
	"gateway.lan-dns",
	"docker",
	"docker.git",
	"docker.tunnel",
	"docker.nas",
	"docker.backups",
	"desktop",
].join(",");

/** The stacks and Docker pages alone, in the native shell (no gateway, so no setup names step). The default list has no Docker: the seeded crash-looping stack would put an attention item on Home. */
export const DOCKER_ONLY = "home,machines,terminal,settings,docker,desktop";
