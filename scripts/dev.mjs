// `pnpm dev`: builds the server with tsc, then runs it on :3000 (mock host, temp database, origin :5173) and the Vite dev server on :5173, which proxies /trpc (HTTP and WebSocket), /ws and /api to :3000.
// Every app that runs on the mock host is on (see DEV_FEATURES) and every folder the server writes to lives in a temporary folder, so nothing needs root and nothing outside it is touched.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const build = spawnSync("pnpm", ["exec", "tsc", "-b", "apps/server"], {
	cwd: root,
	stdio: "inherit",
});
if (build.status !== 0) process.exit(build.status ?? 1);

// All features of the e2e fixtures plus Notes, Memory, Activity, the Desktop view, Docker and Machines with their sub-features, and the
// Settings pages. Left out because they need a real Caddy and Cloudflare account: "gateway", "gateway.lan-dns",
// "machines.web-address", "desktop.services" and "vscode". Set NEO_FEATURES yourself to change the list.
// NEO_MOCK_BOX=1 adds a second box (box-2): the real agent runs as a child process of the dev server with the mock helper behind it (no ssh).
const DEV_FEATURES = [
	"home",
	"machines",
	"machines.backups",
	"machines.export",
	"machines.iso-url",
	"machines.iso-nas",
	"machines.memory-snapshots",
	"machines.qemu-log",
	"terminal",
	"terminal.vms",
	"terminal.servers",
	"docker",
	"docker.git",
	"docker.tunnel",
	"docker.nas",
	"docker.backups",
	"settings",
	"settings.network",
	"settings.storage",
	"settings.backups",
	"desktop",
	"notes",
	"updates",
	"activity",
	"assistant",
	"memory",
].join(",");

const dir = mkdtempSync(join(tmpdir(), "neo-dev-"));
// A second box keeps its ssh key in the secret store, and Memory its project keys: both need the data key, made here as
// `neo secrets init` does on a host.
const secretKey = join(dir, "secret.key");
const needsKey =
	process.env.NEO_MOCK_BOX === "1" ||
	(process.env.NEO_FEATURES ?? DEV_FEATURES).split(",").includes("memory");
if (needsKey) {
	const init = spawnSync(
		process.execPath,
		["apps/server/dist/cli/neo.js", "secrets", "init"],
		{
			cwd: root,
			env: {
				...process.env,
				NEO_DB: join(dir, "neo.db"),
				NEO_SECRET_KEY: secretKey,
			},
			stdio: "inherit",
		},
	);
	if (init.status !== 0) process.exit(init.status ?? 1);
}
const server = spawn(process.execPath, ["apps/server/dist/main.js"], {
	cwd: root,
	env: {
		...process.env,
		NEO_HOST: "mock",
		NEO_PORT: "3000",
		NEO_ORIGINS: "http://localhost:5173",
		NEO_FEATURES: process.env.NEO_FEATURES ?? DEV_FEATURES,
		// Settings > Updates works against a pretend GitHub (signed builds per channel, a pretend install); NEO_MOCK_UPDATE_FAIL
		// (install, health, signature) makes one step fail.
		NEO_MOCK_RELEASE_FEED: process.env.NEO_MOCK_RELEASE_FEED ?? "1",
		NEO_DB: join(dir, "neo.db"),
		...(needsKey ? { NEO_SECRET_KEY: secretKey } : {}),
		// Jobs write here; the default /var/lib/neo/jobs does not exist on a development machine.
		NEO_JOBS_DIR: join(dir, "jobs"),
		NEO_UPLOADS_DIR: join(dir, "uploads"),
		NEO_EXPORTS_DIR: join(dir, "exports"),
		NEO_STAGING_DIR: join(dir, "staging"),
		NEO_DROP_DIR: join(dir, "drop"),
		NEO_MEMORY_DIR: join(dir, "memory"),
		NEO_DROP_RUN_DIR: join(dir, "drop-run"),
		NEO_WALLPAPER_DIR: join(dir, "wallpaper"),
		NEO_ICONS_DIR: join(dir, "icons"),
		// The Docker stacks engine (mock Docker driver): the projects, the generated files and the backup cache.
		NEO_STACKS_ROOT: join(dir, "stacks"),
		NEO_STACKS_STATE: join(dir, "stacks-state"),
		NEO_RESTIC_CACHE: join(dir, "restic-cache"),
		NEO_NOTES_DIR: join(dir, "notes"),
		NEO_ASSISTANT_DIR: join(dir, "assistant"),
		NEO_DNS_DIR: join(dir, "dns"),
		NEO_GATEWAY_TOKEN_FILE: join(dir, "gateway", "cf-dns-token"),
		NEO_CLOUDFLARED_TOKEN_FILE: join(dir, "cloudflared", "tunnel.token"),
		NEO_CLOUDFLARED_LOG: join(dir, "cloudflared", "cloudflared.log"),
		NEO_SVC_AUTH_SOCKET: join(dir, "svc.sock"),
		// The file browser works on this folder as its root (seeded with a few sample files); the mock NFS shares live in another.
		NEO_MOCK_FILES_DIR: join(dir, "files"),
		NEO_MOCK_NAS_DIR: join(dir, "nas"),
		// The mock machine job pauses after each step so the wizard shows its progress.
		NEO_JOB_STEP_DELAY_MS: "600",
	},
	stdio: "inherit",
});
const web = spawn("pnpm", ["--filter", "@neo/web", "dev"], {
	cwd: root,
	stdio: "inherit",
});

let stopping = false;
function stop(code) {
	if (stopping) return;
	stopping = true;
	server.kill("SIGTERM");
	web.kill("SIGTERM");
	rmSync(dir, { recursive: true, force: true });
	process.exit(code);
}

server.on("exit", (code) => stop(code ?? 0));
web.on("exit", (code) => stop(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => stop(0));
}
