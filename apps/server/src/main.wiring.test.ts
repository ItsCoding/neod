import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

// The real entry point, started as a process. createApp tests pass `desktop.svcAuth` by hand, which is how main.ts once
// forgot to pass it at all (review R1 C1, again in R2 N2): deleting that line from main.ts must fail a test.
// Runs against `dist/main.js`; `pnpm check` builds it (`tsc -b`) before the tests.
const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));

let child: ChildProcess | undefined;
let dir: string | undefined;
afterEach(() => {
	child?.kill("SIGKILL");
	child = undefined;
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.once("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const { port } = s.address() as { port: number };
			s.close(() => resolve(port));
		});
	});
}

function check(socketPath: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const req = request(
			{ socketPath, path: "/check", headers: { "x-neo-listener": "svc-auth" } },
			(res) => {
				res.resume();
				resolve(res.statusCode ?? 0);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

async function until(fn: () => Promise<boolean>, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await fn().catch(() => false)) return true;
		await new Promise((r) => setTimeout(r, 100));
	}
	return false;
}

async function start(
	features: string,
): Promise<{ socket: string; logs: string[] }> {
	dir = mkdtempSync(join(tmpdir(), "neo-mw-"));
	const socket = join(dir, "svc.sock");
	const logs: string[] = [];
	child = spawn(process.execPath, [MAIN], {
		env: {
			...process.env,
			NEO_HOST: "mock",
			NEO_DB: join(dir, "neo.db"),
			NEO_SECRET_KEY: join(dir, "secret.key"),
			NEO_JOBS_DIR: join(dir, "jobs"),
			NEO_UPLOADS_DIR: join(dir, "uploads"),
			NEO_STAGING_DIR: join(dir, "staging"),
			NEO_STACKS_ROOT: join(dir, "stacks"),
			NEO_STACKS_STATE: join(dir, "stacks-state"),
			NEO_RESTIC_CACHE: join(dir, "restic-cache"),
			NEO_MOCK_NAS_DIR: join(dir, "nas"),
			NEO_DNS_DIR: join(dir, "dns"),
			NEO_GATEWAY_TOKEN_FILE: join(dir, "gateway", "cf-dns-token"),
			NEO_CLOUDFLARED_TOKEN_FILE: join(dir, "cloudflared", "tunnel.token"),
			NEO_CLOUDFLARED_LOG: join(dir, "cloudflared", "cloudflared.log"),
			NEO_PORT: String(await freePort()),
			NEO_TUNNEL_INGRESS_PORT: String(await freePort()),
			NEO_BIND: "127.0.0.1",
			NEO_FEATURES: features,
			NEO_SVC_AUTH_SOCKET: socket,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	for (const stream of [child.stdout, child.stderr])
		stream?.on("data", (c: Buffer) => logs.push(c.toString()));
	return { socket, logs };
}

describe.skipIf(!existsSync(MAIN))(
	"main.ts wires the service-auth listener",
	() => {
		test("with the desktop features on, the process answers GET /check on NEO_SVC_AUTH_SOCKET", async () => {
			const { socket, logs } = await start(
				"home,gateway,desktop,desktop.services",
			);
			let status = 0;
			const up = await until(async () => {
				status = await check(socket);
				return true;
			}, 20_000);
			expect(up, logs.join("")).toBe(true);
			expect(status).toBe(403);
		}, 40_000);

		test("with the desktop features off there is no listener", async () => {
			const { socket, logs } = await start("home,gateway");
			// the process is up once it answers on its panel port; give it the time the other test needs, then look
			await new Promise((r) => setTimeout(r, 4000));
			expect(existsSync(socket), logs.join("")).toBe(false);
		}, 20_000);
	},
);
