import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import {
	connect,
	createServer,
	type NetConnectOpts,
	type Server as NetServer,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	releaseTarball,
	sh,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import { listenOnSocket } from "../desktop/listener.js";
import { buildCaddyConfig } from "../gateway/caddy-config.js";
import { storedClient } from "./clients.js";
import { APP, APP2, createWorld, HOME_IP } from "./test-harness.js";

// A route lets nobody in unless it was built for what is at its host now, on a real Caddy: Caddy is given a
// configuration, neod's data changes and Caddy is given nothing (a load it refused, or one that is late), then it is
// given the new one. neod's check runs in this process, Caddy and nothing else in the target. Needs `socat` and `ip`
// there. Caddy is taken from the release, or from NEO_TEST_CADDY.

const DIR = "/var/tmp/neo-held-test";
const UNITS = [
	"neo-alh-immich",
	"neo-alh-grafana",
	"neo-alh-check",
	"neo-alh-caddy",
];
const LAN = "192.168.1.20";
const PORTS = { immich: 3001, grafana: 3002 } as const;

const exec = promisify(execFile);
const portOf = (server: NetServer) =>
	(server.address() as { port: number }).port;

/** Carries connections from the container on to what listens on this side. */
function relay(address: string, to: () => NetConnectOpts): Promise<NetServer> {
	const server = createServer((from) => {
		const onward = connect(to());
		from.on("error", () => onward.destroy());
		onward.on("error", () => from.destroy());
		from.pipe(onward).pipe(from);
	});
	return new Promise((resolve) =>
		server.listen(0, address, () => resolve(server)),
	);
}

const unit = (name: string, command: string) =>
	sh(
		`systemctl stop ${name}.service 2>/dev/null; systemctl reset-failed ${name}.service 2>/dev/null; systemd-run --unit=${name} --setenv=XDG_CONFIG_HOME=${DIR}/config --setenv=HOME=${DIR} ${command}`,
	);

describe.skipIf(skipRealHost)("a changed address, on a real Caddy", () => {
	const cleanup: Array<() => unknown> = [];
	let work: string;
	let world: Awaited<ReturnType<typeof createWorld>>;
	let socket: string;
	const reached: string[] = [];

	/** Gives Caddy the configuration of what neod has now. */
	async function load() {
		const config = buildCaddyConfig({
			names: { base: "example.net", sub: "lab" },
			listen: { lan: LAN, tailscale: null },
			panelPort: 8080,
			routes: world.routes(),
			issuer: "internal",
			acmeCa: "staging",
			tokenFile: "/var/lib/neo-gateway/caddy/cf-dns-token",
			adminSocket: `unix/${DIR}/admin.sock|0660`,
			storageRoot: `${DIR}/data`,
			svcAuthSocket: `${DIR}/check.sock`,
			appLogin: { socket: `${DIR}/login.sock` },
			audienceOf: (r) => storedClient(world.db, r.owner)?.id ?? null,
		});
		writeFileSync(join(work, "caddy.json"), JSON.stringify(config));
		execFileSync("docker", [
			"cp",
			join(work, "caddy.json"),
			`${container}:${DIR}/caddy.json`,
		]);
		await startCaddy(`--config ${DIR}/caddy.json`);
	}

	async function startCaddy(how: string) {
		unit("neo-alh-caddy", `${DIR}/caddy run ${how}`);
		// Not by `sh`, which would hold this process up while the request waits for its check here.
		await exec("docker", [
			"exec",
			container,
			"sh",
			"-c",
			`for i in $(seq 1 60); do curl -sk -m 2 --noproxy '*' --resolve ${APP}:443:${LAN} -o /dev/null https://${APP}/ && exit 0; sleep 0.5; done; journalctl -u neo-alh-caddy -n 30; exit 1`,
		]);
	}

	/** A request from the home network. Not by `sh`: this process answers behind Caddy. */
	async function get(
		host: string,
		path = "/albums",
		headers: string[] = [],
	): Promise<{ status: number; body: string }> {
		const { stdout } = await exec("docker", [
			"exec",
			container,
			"curl",
			"-sk",
			"--max-time",
			"15",
			"--noproxy",
			"*",
			"--interface",
			HOME_IP,
			"--resolve",
			`${host}:443:${LAN}`,
			"-w",
			"\n%{http_code}",
			...[
				"Sec-Fetch-Mode: navigate",
				"Sec-Fetch-Dest: document",
				...headers,
			].flatMap((h) => ["-H", h]),
			`https://${host}${path}`,
		]);
		const at = stdout.lastIndexOf("\n");
		return { status: Number(stdout.slice(at + 1)), body: stdout.slice(0, at) };
	}

	const statuses = async (host: string) => [
		(await get(host, "/open/feed")).status,
		(await get(host)).status,
	];

	/** Both apps with an open path, open to the home network, and nobody told who is there. */
	const openOnes = () => {
		for (const app of ["immich", "grafana"] as const)
			world.setPolicy(app, {
				tellApp: false,
				skipLan: true,
				openPaths: ["/open/*"],
			});
	};

	async function start() {
		world = await createWorld(cleanup);
		for (const app of ["immich", "grafana"] as const)
			world.move(
				app,
				{ host: "127.0.0.1", port: PORTS[app] },
				{ newId: false },
			);
		await listenOnSocket(world.doors.listener, socket);
		await load();
	}

	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "neo-alh-"));
		socket = join(work, "check.sock");
		const bridge = execFileSync("docker", [
			"inspect",
			"-f",
			"{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}",
			container,
		])
			.toString()
			.trim();
		const servers: NetServer[] = [];
		cleanup.push(() => {
			for (const server of servers) server.close();
		});
		const open = async (to: () => NetConnectOpts) => {
			const server = await relay(bridge, to);
			servers.push(server);
			return `TCP:${bridge}:${portOf(server)}`;
		};
		let caddy = process.env.NEO_TEST_CADDY;
		if (!caddy) {
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			caddy = join(work, "neo/caddy/caddy");
		}
		sh(`rm -rf ${DIR} && mkdir -p ${DIR}`);
		execFileSync("docker", ["cp", caddy, `${container}:${DIR}/caddy`]);
		sh(`chmod 755 ${DIR}/caddy`);
		for (const ip of [LAN, HOME_IP]) sh(`ip addr replace ${ip}/32 dev lo`);
		for (const app of ["immich", "grafana"] as const) {
			const server = createHttpServer((request, response) => {
				reached.push(app);
				response.end(`${app} ${request.headers["remote-user"] ?? "nobody"}`);
			});
			servers.push(server);
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const to = await open(() => ({
				port: portOf(server),
				host: "127.0.0.1",
			}));
			unit(
				`neo-alh-${app}`,
				`socat TCP-LISTEN:${PORTS[app]},bind=127.0.0.1,fork,reuseaddr ${to}`,
			);
		}
		const check = await open(() => ({ path: socket }));
		unit("neo-alh-check", `socat UNIX-LISTEN:${DIR}/check.sock,fork ${check}`);
	}, 240_000);

	afterAll(async () => {
		if (process.env.NEO_TEST_KEEP !== "1")
			sh(
				`${UNITS.map((u) => `systemctl stop ${u}.service 2>/dev/null; systemctl reset-failed ${u}.service 2>/dev/null;`).join(" ")} rm -rf ${DIR}; ip addr del ${LAN}/32 dev lo 2>/dev/null; ip addr del ${HOME_IP}/32 dev lo 2>/dev/null; true`,
			);
		for (const fn of cleanup.splice(0).reverse()) await fn();
		if (work) rmSync(work, { recursive: true, force: true });
	}, 60_000);

	it("a right route passes, whatever a visitor says for it", async () => {
		await start();
		const browser = world.browser();
		const first = await browser.go(`https://${APP}/albums`);
		if (!first.app)
			await browser.go(browser.link(first, "Continue as owner with neod"));
		const cookie = Object.entries(browser.cookies(APP))
			.map(([name, value]) => `${name}=${value}`)
			.join("; ");
		const asIs = await get(APP, "/albums", [`Cookie: ${cookie}`]);
		expect(asIs).toEqual({ status: 200, body: "immich sam" });
		const claimed = await get(APP, "/albums", [
			`Cookie: ${cookie}`,
			"X-Neo-Leads-To: something",
			"Connection: X-Neo-Leads-To",
		]);
		expect(claimed).toEqual({ status: 200, body: "immich sam" });

		// moved, and Caddy not given the change: the signed-in visitor reaches nothing
		world.move("immich", { port: PORTS.grafana });
		reached.length = 0;
		expect((await get(APP, "/albums", [`Cookie: ${cookie}`])).status).toBe(503);
		expect(reached).toEqual([]);
	});

	it("a changed address reaches nothing until Caddy has the new route", async () => {
		await start();
		openOnes();
		expect(await statuses(APP)).toEqual([200, 200]);
		world.move("immich", { port: PORTS.grafana });
		reached.length = 0;
		expect(await statuses(APP)).toEqual([503, 503]);
		expect(reached).toEqual([]);
		// the other address is as it was
		expect(await statuses(APP2)).toEqual([200, 200]);
		await load();
		expect(await statuses(APP)).toEqual([200, 200]);
		expect((await get(APP)).body).toBe("grafana nobody");

		// moved away and back before Caddy heard: it leads where it did, but the id is another one
		world.move("immich", { port: PORTS.immich });
		await load();
		world.move("immich", { port: PORTS.grafana });
		world.move("immich", { port: PORTS.immich });
		expect(await statuses(APP)).toEqual([503, 503]);
		await load();
		expect((await get(APP)).body).toBe("immich nobody");

		// the machine has another port or address, under the same id
		world.move("immich", { port: PORTS.grafana }, { newId: false });
		expect(await statuses(APP)).toEqual([503, 503]);
		await load();
		expect((await get(APP)).body).toBe("grafana nobody");
	});

	it("another app took the name, and Caddy has not heard: neither is reached", async () => {
		await start();
		openOnes();
		world.drop("immich");
		world.rename("grafana", "immich");
		reached.length = 0;
		expect(await statuses(APP)).toEqual([503, 503]);
		expect(reached).toEqual([]);
		await load();
		expect(await statuses(APP)).toEqual([200, 200]);
		expect((await get(APP)).body).toBe("grafana nobody");
	});

	it("after a start of neod and of Caddy the configuration Caddy kept still works", async () => {
		await start();
		openOnes();
		await world.restart();
		rmSync(socket, { force: true });
		await listenOnSocket(world.doors.listener, socket);
		await startCaddy("--resume");
		expect(await statuses(APP)).toEqual([200, 200]);
		// and a kept one that is behind is held like any other
		world.move("immich", { port: PORTS.grafana });
		await startCaddy("--resume");
		expect(await statuses(APP)).toEqual([503, 503]);
	});
});
