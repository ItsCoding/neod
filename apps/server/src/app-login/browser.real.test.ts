import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import {
	type AddressInfo,
	connect,
	createServer,
	type NetConnectOpts,
	type Server as NetServer,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, type MockCaddy } from "@neo/host";
import { DEFAULT_GATEWAY_SETTINGS, type Network } from "@neo/shared";
import {
	type Browser,
	type BrowserContext,
	chromium,
	firefox,
	type Page,
	webkit,
} from "@playwright/test";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
	container,
	releaseTarball,
	sh,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import { sessionOn } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson, gatewayRoute, owner, setting } from "../db/schema.js";
import { RouteStore } from "../gateway/routes.js";
import { saveClient, storedClient } from "./clients.js";
import { giveAccess, takeAccess } from "./guest-access.js";
import { createGuests } from "./guests.js";
import { addStack } from "./test-harness.js";

// Signing in to apps in a real browser: Chromium on this machine, the real Caddy in the dev target with the configuration
// neod itself made, neod and two apps in this process. Caddy reaches them over the container's bridge. The browser's
// connections are carried into the target from an address the test chooses: at home, or on the tailnet.
//
// Needs `socat` and `ip` in the target. Caddy is taken from the release, or from NEO_TEST_CADDY (a Linux binary of the
// target's architecture).

// Chromium by default. `NEO_TEST_BROWSER=firefox` or `webkit` runs the same ways in that engine, which has to be
// installed first (`pnpm exec playwright install <engine>`).
const ENGINES = { chromium, firefox, webkit };
const ENGINE = (process.env.NEO_TEST_BROWSER ||
	"chromium") as keyof typeof ENGINES;

const DIR = "/var/tmp/neo-app-login-browser";
const ZONE = "lab.example.test";
const IMMICH = `https://immich.${ZONE}`;
const GRAFANA = `https://grafana.${ZONE}`;
const PANEL = `https://neo.${ZONE}`;
const LOGIN = `https://login.${ZONE}`;
const ASK = "Continue as owner with neod";
/** neod's `secret.key`, the same over restarts: it seals the key that signs the pass. */
const DATA_KEY = randomBytes(32);

/** The addresses the browser comes from, one per network. */
const FROM: Record<"home" | "tailnet", string> = {
	home: "192.168.1.66",
	tailnet: "100.101.102.103",
};
const APPS = [
	{ label: "immich", name: "Immich", ip: "172.30.1.2" },
	{ label: "grafana", name: "Grafana", ip: "172.30.1.3" },
];
const PORT = 8123;
const PANEL_PORT = 8080;

/** Every `Cookie` line any app was sent. */
const brought: string[] = [];

/** An app that shows what it was told, on a page and over a WebSocket. */
function appServer(label: string): Server {
	const told = (headers: Record<string, unknown>) =>
		Object.fromEntries(
			Object.entries(headers).filter(([name]) => name.startsWith("remote-")),
		);
	// what a request brought is shown as text: the page reads it back as it was
	const text = (value: string) =>
		value
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;");
	const server = createHttpServer((request, response) => {
		brought.push(request.headers.cookie ?? "");
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		response.end(
			`<!doctype html><title>${label}</title><pre id="who">${text(JSON.stringify(told(request.headers)))}</pre><pre id="pass">${text(String(request.headers["x-neo-jwt-assertion"] ?? ""))}</pre><p id="path">${text(request.url ?? "")}</p>`,
		);
	});
	const sockets = new WebSocketServer({ server });
	sockets.on("connection", (socket, request) => {
		socket.on("message", (message) =>
			socket.send(`${label} ${request.headers["remote-user"]} ${message}`),
		);
	});
	return server;
}

/** Carries connections from the container on to where neod or an app listens now. */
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

const portOf = (server: NetServer | Server) =>
	(server.address() as AddressInfo).port;

describe.skipIf(skipRealHost)("signing in to apps in a real browser", () => {
	let work: string;
	let checkSocket: string;
	let signInSocket: string;
	let db: ReturnType<typeof openDb>;
	let auth: ReturnType<typeof createAuth>;
	let neod: FastifyInstance;
	let neodPort = 0;
	let browser: Browser;
	let proxy: Server;
	let where: keyof typeof FROM = "home";
	const tunnels = new Set<() => void>();
	/** The browser is somewhere else from now on: what was open is gone, as when a laptop changes networks. */
	function move(to: keyof typeof FROM) {
		where = to;
		for (const end of [...tunnels]) end();
	}
	let lan = "";
	let tailscale = "";
	const servers: (Server | NetServer)[] = [];
	const contexts: BrowserContext[] = [];
	const units: string[] = [];
	/** What each unit runs, so that a test that stopped one can start it again. */
	const commands = new Map<string, string>();

	async function startNeod(): Promise<MockCaddy> {
		const host = createHost({ NEO_HOST: "mock" });
		lan = (await host.addresses.lan()) as string;
		tailscale = (await host.addresses.tailscale()) as string;
		neod = await createApp({
			db,
			auth,
			host,
			clock: () => Date.now(),
			dataKey: DATA_KEY,
			config: {
				port: PANEL_PORT,
				origins: ["http://127.0.0.1:8080"],
				features: [
					"home",
					"gateway",
					"app-login",
					"desktop",
					"desktop.services",
				],
				version: "9.9.9",
				cookieSecure: "auto",
			},
			gateway: {
				issuer: "internal",
				tokenFile: join(work, "token"),
				debounceMs: 1,
				probe: async () => null,
				// Not neod's own places: this Caddy runs as root, and what it left in `/var/lib/neo-caddy` could not be
				// written by the Caddy of a later file's install.
				adminSocket: `unix/${DIR}/admin.sock|0660`,
				storageRoot: `${DIR}/data`,
			},
			desktop: { svcAuth: { socket: checkSocket } },
			appLogin: { socket: signInSocket },
		});
		await neod.listen({ port: 0, host: "127.0.0.1" });
		neodPort = portOf(neod.server);
		return host.caddy as MockCaddy;
	}

	function unit(name: string, command: string) {
		const full = `neo-alb-${name}`;
		units.push(full);
		commands.set(name, command);
		sh(
			`systemctl stop ${full}.service 2>/dev/null; systemctl reset-failed ${full}.service 2>/dev/null; systemd-run --unit=${full} --setenv=XDG_CONFIG_HOME=${DIR}/config --setenv=HOME=${DIR} ${command}`,
		);
	}

	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "neo-alb-"));
		checkSocket = join(work, "check.sock");
		signInSocket = join(work, "login.sock");
		db = openDb(":memory:");
		runMigrations(db);
		const now = Date.now();
		db.insert(setting)
			.values({
				key: "gateway",
				value: {
					...DEFAULT_GATEWAY_SETTINGS,
					names: { base: "example.test", sub: "lab" },
					issuer: "internal",
					// the desktop's frames need the panel reached through the gateway only
					locked: true,
				},
				updatedAt: now,
			})
			.run();
		db.insert(owner)
			.values({ id: "owner", passwordHash: "x", createdAt: now })
			.run();
		db.update(appPerson)
			.set({ shortName: "sam", email: "sam@example.com", displayName: "Sam" })
			.where(eq(appPerson.kind, "owner"))
			.run();
		auth = createAuth(db, { now: () => Date.now() });
		for (const app of APPS) {
			addStack(db, app.label);
			new RouteStore(db, () => now).put({
				owner: { kind: "stack", id: app.label },
				label: app.label,
				upstream: {
					host: app.ip,
					port: PORT,
					scheme: "http",
					tlsInsecure: false,
				},
				access: { kind: "any" },
				auth: "login",
			});
			saveClient(
				db,
				now,
				{ kind: "stack", id: app.label },
				{
					name: app.name,
					policy: {
						require: "session",
						tellApp: true,
						skipLan: false,
						openPaths: [],
					},
					enabled: true,
				},
			);
		}

		const caddy = await startNeod();
		const until = Date.now() + 30_000;
		const loaded = () => JSON.stringify(caddy.loads.at(-1)?.config ?? {});
		while (!loaded().includes(`login.${ZONE}`)) {
			if (Date.now() > until)
				throw new Error("neod gave Caddy no sign-in host");
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		const config = caddy.loads.at(-1)?.config as {
			admin?: { listen?: string };
			storage?: { root?: string };
		};

		const bridge = execFileSync("docker", [
			"inspect",
			"-f",
			"{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}",
			container,
		])
			.toString()
			.trim();
		const open = async (to: () => NetConnectOpts) => {
			const server = await relay(bridge, to);
			servers.push(server);
			return `TCP:${bridge}:${portOf(server)}`;
		};
		const toPanel = await open(() => ({ port: neodPort, host: "127.0.0.1" }));
		const toCheck = await open(() => ({ path: checkSocket }));
		const toSignIn = await open(() => ({ path: signInSocket }));
		const toApps: string[] = [];
		for (const app of APPS) {
			const server = appServer(app.label);
			servers.push(server);
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			toApps.push(
				await open(() => ({ port: portOf(server), host: "127.0.0.1" })),
			);
		}

		let caddyFile = process.env.NEO_TEST_CADDY;
		if (!caddyFile) {
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			caddyFile = join(work, "neo/caddy/caddy");
		}
		writeFileSync(join(work, "caddy.json"), JSON.stringify(config));
		const folders = [
			DIR,
			work,
			config.admin?.listen?.replace(/^unix\/+/, "/").replace(/\/[^/]*$/, ""),
			config.storage?.root,
		].filter(Boolean);
		sh(`rm -rf ${DIR} ${work} && mkdir -p ${folders.join(" ")}`);
		execFileSync("docker", ["cp", caddyFile, `${container}:${DIR}/caddy`]);
		execFileSync("docker", [
			"cp",
			join(work, "caddy.json"),
			`${container}:${DIR}/caddy.json`,
		]);
		sh(`chmod 755 ${DIR}/caddy`);
		for (const ip of [
			lan,
			tailscale,
			...Object.values(FROM),
			...APPS.map((a) => a.ip),
		])
			sh(`ip addr replace ${ip}/32 dev lo`);
		unit(
			"panel",
			`socat TCP-LISTEN:${PANEL_PORT},bind=127.0.0.1,fork,reuseaddr ${toPanel}`,
		);
		unit("check", `socat UNIX-LISTEN:${checkSocket},fork ${toCheck}`);
		unit("signin", `socat UNIX-LISTEN:${signInSocket},fork ${toSignIn}`);
		APPS.forEach((app, i) => {
			unit(
				app.label,
				`socat TCP-LISTEN:${PORT},bind=${app.ip},fork,reuseaddr ${toApps[i]}`,
			);
		});
		unit("caddy", `${DIR}/caddy run --config ${DIR}/caddy.json`);
		// Not by `sh`: it blocks this process, and this process is what answers behind Caddy.
		await promisify(execFile)("docker", [
			"exec",
			container,
			"bash",
			"-c",
			`for i in $(seq 1 60); do curl -skf -m 5 --noproxy '*' --resolve neo.${ZONE}:443:${lan} -o /dev/null https://neo.${ZONE}/healthz && exit 0; sleep 1; done; journalctl -u neo-alb-caddy --no-pager | tail -30; exit 1`,
		]);

		// Every connection of the browser goes to Caddy in the target, from the address of the network it is on.
		proxy = createHttpServer();
		proxy.on("connect", (_request, client, head) => {
			const to = where === "home" ? lan : tailscale;
			const child = spawn("docker", [
				"exec",
				"-i",
				container,
				"socat",
				"-",
				`TCP:${to}:443,bind=${FROM[where]}`,
			]);
			const end = () => {
				tunnels.delete(end);
				client.destroy();
				child.kill();
			};
			tunnels.add(end);
			client.on("error", end);
			client.on("close", end);
			child.on("exit", end);
			child.stdin.on("error", () => {});
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) child.stdin.write(head);
			client.pipe(child.stdin);
			child.stdout.pipe(client);
		});
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		browser = await ENGINES[ENGINE].launch({
			proxy: { server: `http://127.0.0.1:${portOf(proxy)}` },
		});
	}, 240_000);

	afterAll(async () => {
		for (const context of contexts) await context.close();
		await browser?.close();
		proxy?.close();
		proxy?.closeAllConnections();
		if (process.env.NEO_TEST_KEEP !== "1" && units.length > 0) {
			sh(
				`${units.map((u) => `systemctl stop ${u}.service 2>/dev/null; systemctl reset-failed ${u}.service 2>/dev/null;`).join(" ")} rm -rf ${DIR} ${work}; true`,
			);
			for (const ip of [
				lan,
				tailscale,
				...Object.values(FROM),
				...APPS.map((a) => a.ip),
			])
				sh(`ip addr del ${ip}/32 dev lo 2>/dev/null; true`);
		}
		await neod?.close();
		for (const server of servers) server.close();
		db?.$client.close();
		rmSync(work, { recursive: true, force: true });
	}, 60_000);

	/** The owner's sign-in to the panel on a network, put into the browser. */
	async function signInToPanel(context: BrowserContext, network: Network) {
		const session = sessionOn(db, network, Date.now());
		// the helper writes the plain-http name; over https the panel reads only the `__Host-` one
		const value = session.cookie.split(";")[0]?.split("=")[1] ?? "";
		await context.addCookies([
			{
				name: "__Host-neo_session",
				value,
				url: `${PANEL}/`,
				httpOnly: true,
				secure: true,
			},
		]);
		return session;
	}

	/** A browser of its own, at home, signed in to the panel. */
	async function owners(): Promise<{
		context: BrowserContext;
		page: Page;
		session: { id: string; csrf: string };
	}> {
		move("home");
		const context = await browser.newContext({ ignoreHTTPSErrors: true });
		contexts.push(context);
		const session = await signInToPanel(context, "lan");
		return { context, page: await context.newPage(), session };
	}

	/** Opens an address as a person does: asked for the way, takes the owner's. */
	async function open(page: Page, url: string): Promise<void> {
		await page.goto(url);
		const ask = page.getByRole("link", { name: ASK });
		if (await ask.isVisible()) {
			await ask.click();
			await page.waitForLoadState("load");
		}
	}

	const who = async (page: Page) =>
		JSON.parse(
			(await page.locator("#who").textContent({ timeout: 10_000 })) ?? "null",
		);
	const SAM = {
		"remote-user": "sam",
		"remote-email": "sam@example.com",
		"remote-name": "Sam",
		"remote-groups": "owner",
	};
	const title = (page: Page) => page.locator("h1").textContent();
	/** The addresses the page is sent through from now on. */
	const trail = (page: Page) => {
		const seen: string[] = [];
		page.on("request", (request) => {
			if (request.isNavigationRequest())
				seen.push(request.url().split("?")[0] ?? "");
		});
		return seen;
	};

	it("a normal tab: asked once, through the panel, back at exactly the page asked for", async () => {
		const { page } = await owners();
		const deep = `${IMMICH}/albums/7?q=${"a".repeat(3000)}&x=%C3%A4&y=1+2`;
		await page.goto(deep);
		expect(new URL(page.url()).origin).toBe(LOGIN);
		await page.getByRole("link", { name: ASK }).click();
		await page.waitForURL(deep);
		expect(await who(page)).toEqual(SAM);
		// the next app without a click
		await page.goto(`${GRAFANA}/d/1`);
		expect(page.url()).toBe(`${GRAFANA}/d/1`);
		expect(await who(page)).toEqual(SAM);
	});

	it("the app is given a pass that checks against the keys of the sign-in host", async () => {
		const { page } = await owners();
		await open(page, `${IMMICH}/`);
		const pass = (await page.locator("#pass").textContent()) ?? "";
		const listed = await page.goto(`${LOGIN}/.well-known/jwks.json`);
		const { payload } = await jwtVerify(
			pass,
			createLocalJWKSet(await listed?.json()),
			{
				issuer: LOGIN,
				audience: storedClient(db, { kind: "stack", id: "immich" })?.id ?? "",
				typ: "neod-app+jwt",
				algorithms: ["ES256"],
			},
		);
		expect(payload).toMatchObject({
			preferred_username: "sam",
			email: "sam@example.com",
		});
	});

	it("a link on another site leads in, and leads straight in once signed in", async () => {
		const { context, page } = await owners();
		await context.route("https://elsewhere.invalid/**", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: `<a href="${IMMICH}/shared/9">photos</a>`,
			}),
		);
		await page.goto("https://elsewhere.invalid/");
		await page.getByRole("link", { name: "photos" }).click();
		await page.getByRole("link", { name: ASK }).click();
		await page.waitForURL(`${IMMICH}/shared/9`);
		expect(await who(page)).toEqual(SAM);
		await page.goto("https://elsewhere.invalid/");
		const seen = trail(page);
		await page.getByRole("link", { name: "photos" }).click();
		await page.waitForURL(`${IMMICH}/shared/9`);
		expect(await who(page)).toEqual(SAM);
		expect(seen).toEqual([`${IMMICH}/shared/9`]);
	});

	it("two apps opened at once both arrive where they were wanted", async () => {
		const { context, page } = await owners();
		const other = await context.newPage();
		await Promise.all([
			page.goto(`${IMMICH}/one`),
			other.goto(`${GRAFANA}/two`),
		]);
		await Promise.all([
			page.getByRole("link", { name: ASK }).click(),
			other.getByRole("link", { name: ASK }).click(),
		]);
		await page.waitForURL(`${IMMICH}/one`);
		await other.waitForURL(`${GRAFANA}/two`);
		expect(await who(page)).toEqual(SAM);
		expect(await who(other)).toEqual(SAM);
	});

	it("neod restarting: an open app goes on, a sign-in half way says it expired and starts again", async () => {
		const { context, page } = await owners();
		await open(page, `${IMMICH}/kept`);
		const half = await context.newPage();
		await context.clearCookies({ name: "__Host-neo_way" });
		await half.goto(`${GRAFANA}/half`);
		await neod.close();
		await startNeod();
		await half.getByRole("link", { name: ASK }).click();
		await half.waitForLoadState("load");
		expect(await title(half)).toBe("This sign-in link has expired");
		await open(half, `${GRAFANA}/half`);
		expect(await who(half)).toEqual(SAM);
		await page.reload();
		expect(await who(page)).toEqual(SAM);
	});

	it("signing out of one app leaves the other, and that app signs in anew", async () => {
		const { context, page } = await owners();
		await open(page, `${IMMICH}/a`);
		await open(page, `${GRAFANA}/b`);
		const grant = async (app: string) =>
			(await context.cookies(app)).find((c) => c.name === "__Host-neo_svc")
				?.value;
		const before = await grant(IMMICH);
		await page.goto(`${IMMICH}/.well-known/neo-login/logout`);
		expect(await title(page)).toBe("You are signed out of Immich");
		expect(await grant(IMMICH)).toBeUndefined();
		expect(await grant(GRAFANA)).toBeDefined();
		const seen = trail(page);
		await open(page, `${IMMICH}/a`);
		expect(await who(page)).toEqual(SAM);
		expect(seen.some((url) => url.startsWith(PANEL))).toBe(true);
		expect(await grant(IMMICH)).not.toBe(before);
	});

	it("signed out of neod, the app is closed and the panel asks for the sign-in", async () => {
		const { page, session } = await owners();
		await open(page, `${IMMICH}/a`);
		auth.revoke(session.id);
		await open(page, `${IMMICH}/a`);
		expect(new URL(page.url()).origin).toBe(PANEL);
		expect(await title(page)).toBe("Sign in to neod first");
		expect(await page.locator("#who").count()).toBe(0);
	});

	it("on another network the app asks for a new sign-in, once, without going round", async () => {
		const { context, page } = await owners();
		await open(page, `${IMMICH}/a`);
		move("tailnet");
		const away = await context.newPage();
		await page.close();
		const seen = trail(away);
		await away.goto(`${IMMICH}/a`);
		expect(await away.locator("#who").count()).toBe(0);
		await away.locator("a").first().click();
		await away.waitForLoadState("load");
		// the panel's sign-in was made at home, so the panel asks first
		expect(await title(away)).toBe("Sign in to neod first");
		expect(seen.length).toBeLessThan(6);
		await signInToPanel(context, "tailscale");
		await open(away, `${IMMICH}/a`);
		expect(await who(away)).toEqual(SAM);
	});

	it("inside the neod desktop's frame the app opens with a ticket", async () => {
		const { context, page, session } = await owners();
		await context.route(`${PANEL}/desktop-frame`, (route) =>
			route.fulfill({
				contentType: "text/html",
				body: `<iframe id="app" style="width:600px;height:300px"></iframe>`,
			}),
		);
		await page.goto(`${PANEL}/desktop-frame`);
		const routeId = db
			.select()
			.from(gatewayRoute)
			.where(eq(gatewayRoute.label, "immich"))
			.get()?.id;
		await page.evaluate(
			async ({ routeId, csrf }) => {
				const answer = await fetch("/trpc/desktop.services.open", {
					method: "POST",
					headers: { "content-type": "application/json", "x-neo-csrf": csrf },
					body: JSON.stringify({ routeId, next: "/in-frame" }),
				});
				const body = await answer.json();
				const data = body.result?.data;
				const url = data?.url ?? data?.json?.url;
				if (!url) throw new Error(JSON.stringify(body));
				(document.getElementById("app") as HTMLIFrameElement).src = url;
			},
			{ routeId, csrf: session.csrf },
		);
		const frame = page.frameLocator("#app");
		await expect
			.poll(async () => frame.locator("#path").textContent(), {
				timeout: 15_000,
			})
			.toBe("/in-frame");
		expect(
			JSON.parse((await frame.locator("#who").textContent()) ?? "null"),
		).toEqual(SAM);
	});

	it("a WebSocket opens after the sign-in and not before it", async () => {
		const { page } = await owners();
		const talk = () =>
			page.evaluate(
				(url) =>
					new Promise<string>((resolve) => {
						const socket = new WebSocket(url);
						socket.onopen = () => socket.send("ping");
						socket.onmessage = (event) => {
							resolve(String(event.data));
							socket.close();
						};
						socket.onerror = () => resolve("refused");
					}),
				`${IMMICH.replace("https", "wss")}/ws`,
			);
		// the sign-in host's page is of the same site; its policy does not let it connect, so ask from another app's page
		await page.goto(`${PANEL}/healthz`);
		expect(await talk()).toBe("refused");
		await open(page, `${IMMICH}/a`);
		expect(await talk()).toBe("immich sam ping");
	});

	// only Chromium words a blocked style or script so that it can be told from any other console line
	it.skipIf(ENGINE !== "chromium")(
		"the styled pages pass their own policy: nothing is blocked, and the style is there",
		async () => {
			const guests = createGuests(db, () => Date.now());
			const { secret } = guests.add(
				{ name: "Kim", email: "kim@example.com", shortName: "kim" },
				{},
			);
			const { context, page } = await owners();
			const blocked: string[] = [];
			page.on("console", (message) => {
				if (message.text().includes("Content Security Policy"))
					blocked.push(`${page.url()} ${message.text()}`);
			});
			/** A page without its style has Chromium's own margin around its body. */
			const styled = () =>
				page.evaluate(() => getComputedStyle(document.body).marginTop);

			// the sign-in host's question, as a visitor without a sign-in at the app meets it
			await page.goto(`${IMMICH}/styled`);
			expect(new URL(page.url()).origin).toBe(LOGIN);
			expect(await styled()).toBe("0px");
			await page.getByRole("link", { name: ASK }).click();
			await page.waitForURL(`${IMMICH}/styled`);

			// Caddy's own page for an app that does not answer
			sh("systemctl stop neo-alb-immich.service");
			try {
				const got = await page.goto(`${IMMICH}/down`);
				expect(got?.status()).toBe(502);
				expect(await title(page)).toBe("immich can’t be reached");
				expect(await styled()).toBe("0px");
			} finally {
				unit("immich", commands.get("immich") as string);
			}

			// the invitation: a style and a script of its own
			await context.clearCookies();
			await page.goto(`${LOGIN}/invite#${secret}`);
			await page.getByRole("button", { name: "Set up a passkey" }).waitFor();
			expect(await styled()).toBe("0px");

			expect(blocked).toEqual([]);
		},
		60_000,
	);

	// a virtual authenticator, which only Chromium's protocol offers
	it.skipIf(ENGINE !== "chromium")(
		"a guest accepts the invitation with a passkey, opens the app as that guest and loses it at the next request",
		async () => {
			const guests = createGuests(db, () => Date.now());
			const { id, secret } = guests.add(
				{ name: "Robin", email: "robin@example.com", shortName: "robin" },
				{},
			);
			const route = new RouteStore(db, () => Date.now())
				.list()
				.find((r) => r.label === "immich");
			if (!route) throw new Error("no address for immich");
			giveAccess(db, Date.now(), id, route, {});

			move("home");
			// WebAuthn refuses a page with a certificate error unless the browser is told to overlook it altogether
			const own = await chromium.launch({
				proxy: { server: `http://127.0.0.1:${portOf(proxy)}` },
				args: ["--ignore-certificate-errors"],
			});
			try {
				const context = await own.newContext({ ignoreHTTPSErrors: true });
				const page = await context.newPage();
				const devtools = await context.newCDPSession(page);
				await devtools.send("WebAuthn.enable");
				await devtools.send("WebAuthn.addVirtualAuthenticator", {
					options: {
						protocol: "ctap2",
						transport: "internal",
						hasResidentKey: true,
						hasUserVerification: true,
						isUserVerified: true,
						automaticPresenceSimulation: true,
					},
				});
				const before = brought.length;
				await page.goto(`${LOGIN}/invite#${secret}`);
				await page.getByRole("button", { name: "Set up a passkey" }).click();
				await page.getByRole("button", { name: "Create passkey" }).click();
				await page.getByRole("link", { name: "Go to your page" }).click();
				await page.waitForURL(`${LOGIN}/`);
				await page.goto(`${IMMICH}/`);
				expect(await who(page)).toEqual({
					"remote-user": "robin",
					"remote-email": "robin@example.com",
					"remote-name": "Robin",
					"remote-groups": "guest",
				});
				// the passkey button works on the way too, after the sign-in ended
				await context.clearCookies();
				await page.goto(`${IMMICH}/again`);
				await page
					.getByRole("button", { name: "Sign in with passkey" })
					.click();
				await page.waitForURL(`${IMMICH}/again`);
				expect((await who(page))["remote-user"]).toBe("robin");

				// the guest's cookie belongs to the sign-in host: no app is sent it
				expect(brought.length).toBeGreaterThan(before);
				expect(brought.slice(before).join("\n")).not.toContain("neo_guest");
				// the link's secret stayed in the browser
				expect(
					sh("journalctl -u neo-alb-caddy --no-pager 2>/dev/null; true"),
				).not.toContain(secret);

				takeAccess(db, Date.now(), id, route, {});
				await page.goto(`${IMMICH}/once-more`);
				expect(await title(page)).toBe("You can’t open Immich");
			} finally {
				await own.close();
			}
		},
		60_000,
	);
});
