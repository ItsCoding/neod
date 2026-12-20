import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { container, removeGateway, root, run, sh } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import { setEnv } from "./vm-api.js";

// The gateway on the dev target: neo installed with Caddy in front (issuer "internal": Caddy's own CA instead of Let's
// Encrypt), the dummy interface ts0 as the "Tailscale address", a fake Cloudflare API and the fake tailscale CLI inside
// the container, and a second container (c2) as the LAN client and as an upstream. See install/dev-target/README.md.

export const C2 = process.env.NEO_DEV_TARGET_NAME2 || "neo-dev-c2";
export const C2_SSH_PORT = process.env.NEO_DEV_TARGET_SSH_PORT2 || "2252";

export const NAMES = { base: "example.test", sub: "lab" } as const;
export const ZONE = "lab.example.test";
export const PANEL_HOST = "neo.lab.example.test";
export const CF_TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
export const TS_IP = "100.64.0.7";
export const FAKES = "/usr/local/lib/neo-test-fakes";
export const ROOT_CRT =
	"/var/lib/neo-caddy/data/pki/authorities/local/root.crt";
export const CF_PORT = 8788;
export const ECHO_PORT = 9100;
const NODE = "/opt/neo/node/bin/node";

const fakesDir = join(root, "tests", "fakes");

/** The IPv4 address of a container on the default Docker bridge. */
export function addressOf(name: string): string {
	return execFileSync(
		"docker",
		[
			"inspect",
			"--format",
			"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
			name,
		],
		{ encoding: "utf8" },
	).trim();
}

export const c1Address = () => addressOf(container);
export const c2Address = () => addressOf(C2);

// ---- the second container --------------------------------------------------------------------------------------

export function startC2(): void {
	execFileSync("bash", [join(root, "install/dev-target/up.sh")], {
		env: {
			...process.env,
			NEO_DEV_TARGET_NAME: C2,
			NEO_DEV_TARGET_SSH_PORT: C2_SSH_PORT,
		},
		stdio: "inherit",
		timeout: 600_000,
	});
}

export function stopC2(): void {
	spawnSync("bash", [join(root, "install/dev-target/down.sh")], {
		env: {
			...process.env,
			NEO_DEV_TARGET_NAME: C2,
			NEO_DEV_TARGET_SSH_PORT: C2_SSH_PORT,
		},
		stdio: "inherit",
		timeout: 120_000,
	});
}

export interface Result {
	status: number;
	out: string;
	err: string;
}

/** A command in the second container (root). */
export function runC2(args: string[], timeoutMs = 120_000): Result {
	const r = spawnSync("docker", ["exec", "-i", C2, ...args], {
		encoding: "utf8",
		timeout: timeoutMs,
	});
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** Copies a file or directory from the host into a container. */
export function copyInto(name: string, from: string, to: string): void {
	execFileSync("docker", ["cp", from, `${name}:${to}`]);
}

/** Copies a file from one container to another through a temporary directory on the host. */
export function copyBetween(
	from: string,
	fromPath: string,
	to: string,
	toPath: string,
): void {
	const dir = mkdtempSync(join(tmpdir(), "neo-copy-"));
	try {
		execFileSync("docker", ["cp", "-L", `${from}:${fromPath}`, join(dir, "f")]);
		execFileSync("docker", ["cp", join(dir, "f"), `${to}:${toPath}`]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The release's own Node in c2 (it has none), the echo server and the fakes. */
export function prepareC2(): void {
	copyBetween(container, NODE, C2, "/usr/local/bin/node");
	runC2(["chmod", "755", "/usr/local/bin/node"]);
	runC2(["mkdir", "-p", FAKES]);
	copyInto(C2, `${fakesDir}/.`, FAKES);
}

/** Starts the echo upstream in c2 as a transient unit on ECHO_PORT. */
export function startEchoInC2(): void {
	runC2(["systemctl", "stop", "ct-echo.service"]);
	runC2(["systemctl", "reset-failed", "ct-echo.service"]);
	const r = runC2([
		"systemd-run",
		"--quiet",
		"--collect",
		"--unit=ct-echo",
		"/usr/local/bin/node",
		`${FAKES}/echo-server.mjs`,
		String(ECHO_PORT),
	]);
	if (r.status !== 0) throw new Error(`echo upstream did not start: ${r.err}`);
}

// ---- c1 ---------------------------------------------------------------------------------------------------------

/** The dummy interface that stands for the Tailscale address (idempotent). */
export function setupTs0(): void {
	sh(
		`ip link show ts0 >/dev/null 2>&1 || ip link add ts0 type dummy; ip addr show dev ts0 | grep -q ${TS_IP} || ip addr add ${TS_IP}/32 dev ts0; ip link set ts0 up`,
	);
}

export function removeTs0(): void {
	run(["bash", "-c", "ip link del ts0 2>/dev/null; true"]);
}

/** Starts the fake Cloudflare API in c1 on 127.0.0.1:CF_PORT (it knows the zone example.test and CF_TOKEN). */
export function startFakeCloudflare(): void {
	sh(
		"systemctl stop ct-cloudflare.service 2>/dev/null; systemctl reset-failed ct-cloudflare.service 2>/dev/null; true",
	);
	sh(
		`systemd-run --quiet --collect --unit=ct-cloudflare ${NODE} ${FAKES}/fake-cloudflare.ts --port ${CF_PORT} --zone example.test --token ${CF_TOKEN}`,
	);
	sh(
		`for i in $(seq 1 40); do curl -fsS -o /dev/null -H 'authorization: Bearer ${CF_TOKEN}' http://127.0.0.1:${CF_PORT}/client/v4/user/tokens/verify && exit 0; sleep 0.5; done; exit 1`,
	);
}

export interface GatewayHost extends NeoHost {
	/** c1's address on the Docker bridge: the "LAN address" of the gateway. */
	lanIp: string;
}

/**
 * Installs the release with Caddy, signs the owner in, and sets the environment of the gateway tests (internal CA,
 * fake Cloudflare, fake Tailscale on ts0). `features` replaces NEO_FEATURES; "gateway" is always added.
 */
export async function installGatewayHost(
	remote: string,
	features: string[],
	extraEnv: Record<string, string> = {},
): Promise<GatewayHost> {
	removeGateway();
	setupTs0();
	const host = await installNeo(remote, [...new Set([...features, "gateway"])]);
	sh(`mkdir -p ${FAKES}`);
	copyInto(container, `${fakesDir}/.`, FAKES);
	sh(`chmod -R a+rX ${FAKES}`);
	startFakeCloudflare();
	setEnv("NEO_GATEWAY_ISSUER", "internal");
	setEnv("NEO_CLOUDFLARE_API", `http://127.0.0.1:${CF_PORT}/client/v4`);
	setEnv("NEO_TAILSCALE_BIN", `${FAKES}/fake-tailscale.sh`);
	for (const [key, value] of Object.entries(extraEnv)) setEnv(key, value);
	sh("systemctl restart neo.service");
	await host.api.waitHealthy();
	return { ...host, lanIp: c1Address() };
}

/** Uninstalls neo and everything the gateway tests put on c1. */
export function removeGatewayHost(
	host: Pick<NeoHost, "remote" | "work">,
): void {
	removeNeoHost(host);
	sh(
		"systemctl stop ct-cloudflare.service ct-echo.service 2>/dev/null; rm -rf /usr/local/lib/neo-test-fakes; true",
	);
	removeGateway();
	removeTs0();
}

// ---- requests through the gateway -----------------------------------------------------------------------------

export interface GatewayRequest {
	host: string;
	path?: string;
	/** The address the name is resolved to (`--resolve host:443:ip`). Default c1's LAN address. */
	ip: string;
	/** Which container the request comes from. */
	from?: "c1" | "c2";
	headers?: Record<string, string>;
	/** Skip certificate verification (a name outside the zone has no certificate to verify). */
	insecure?: boolean;
	method?: string;
	extra?: string[];
}

/** curl against the gateway with the Caddy root as the only trust anchor (c2 gets a copy of the root first). */
export function viaGateway(
	req: GatewayRequest,
): Result & { body: string; code: number } {
	const from = req.from ?? "c1";
	const args = [
		"curl",
		"-sS",
		"--max-time",
		"20",
		"-w",
		"\n%{http_code}",
		"--resolve",
		`${req.host}:443:${req.ip}`,
		...(req.insecure
			? ["-k"]
			: ["--cacert", from === "c1" ? ROOT_CRT : "/var/tmp/neo-root.crt"]),
		...(req.method ? ["-X", req.method] : []),
		...Object.entries(req.headers ?? {}).flatMap(([k, v]) => [
			"-H",
			`${k}: ${v}`,
		]),
		...(req.extra ?? []),
		`https://${req.host}${req.path ?? "/"}`,
	];
	const r = from === "c1" ? run(args) : runC2(args);
	const lines = r.out.split("\n");
	const code = Number(lines.pop());
	return { ...r, body: lines.join("\n"), code };
}

/** Puts Caddy's current root certificate into c2 (it changes with every new installation). */
export function shareRootWithC2(): void {
	copyBetween(container, ROOT_CRT, C2, "/var/tmp/neo-root.crt");
}

export function ensureLocalDir(path: string): void {
	mkdirSync(path, { recursive: true });
}
