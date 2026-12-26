import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { DEFAULT_GATEWAY_SETTINGS, type Level, NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { knownDevice, sessionCookieOf, sessionOn } from "../../test/signin.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, gatewayRoute, setting } from "../db/schema.js";
import type { VsCodeMachine, VsCodeService } from "../vscode/service.js";

// The VS Code procedures in the running app: the real gate (login, transport, CSRF, the controller of the session), the real
// registry and the mock host; the service behind them is a fake whose calls are looked at (its own tests are in
// ../vscode/service.test.ts).

const ORIGIN = "https://neo.lab.example.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const FROM_TAILNET = {
	"x-forwarded-for": "100.101.102.103",
	"x-forwarded-proto": "https",
	"x-neo-listener": "internal",
};
const DEVICE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const MACHINE: VsCodeMachine = {
	ownerId: "host",
	target: "host",
	label: "This host",
	user: "user",
	vm: false,
	unusable: null,
	ssh: { host: null, port: 22 },
};

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

function fakeService() {
	const calls: Array<[string, ...unknown[]]> = [];
	const instance = {
		state: "stopped" as const,
		message: null,
		routeId: null,
		label: null,
		since: null,
	};
	let machine = MACHINE;
	let folder: string | null = "/home/user/my project";
	let running: { routeId: string; label: string } | null = null;
	const service = {
		describe: vi.fn(() => machine),
		status: vi.fn(async () => instance),
		folder: vi.fn(async (sessionId: string, target: string) => {
			calls.push(["folder", sessionId, target]);
			return folder;
		}),
		start: vi.fn(async (target: string, who: unknown) => {
			calls.push(["start", target, who]);
			return {
				...instance,
				state: "installing" as const,
				message: "Installing",
			};
		}),
		stop: vi.fn(async (target: string, who: unknown) => {
			calls.push(["stop", target, who]);
			return instance;
		}),
		running: vi.fn(() => {
			if (!running)
				throw new NeoError(
					"CONFLICT",
					"VS Code is not running on this machine",
				);
			return running;
		}),
		machineOfOwner: vi.fn((ownerId: string) =>
			ownerId === machine.ownerId ? machine : undefined,
		),
		lease: vi.fn((ownerId: string, windowId: string) => {
			calls.push(["lease", ownerId, windowId]);
			return true;
		}),
		windowClosed: vi.fn(
			async (
				ownerId: string,
				windowId: string,
				options: { stop: boolean },
				who: unknown,
			) => {
				calls.push(["windowClosed", ownerId, windowId, options, who]);
				return { stopped: options.stop, others: 0 };
			},
		),
		nameOf: () => "VS Code (This host)",
		begin: () => undefined,
		end: () => undefined,
		recover: async () => undefined,
	};
	return {
		service: service as unknown as VsCodeService,
		calls,
		fns: service,
		setMachine: (m: VsCodeMachine) => {
			machine = m;
		},
		setFolder: (f: string | null) => {
			folder = f;
		},
		setRunning: (r: { routeId: string; label: string } | null) => {
			running = r;
		},
	};
}

async function setup(
	options: { features?: string[]; locked?: boolean; gateway?: boolean } = {},
) {
	const features = options.features ?? [
		"home",
		"terminal",
		"vscode",
		"gateway",
		"desktop",
		"desktop.services",
	];
	const db = openDb(":memory:");
	runMigrations(db);
	if (options.gateway !== false) {
		db.insert(setting)
			.values({
				key: "gateway",
				value: {
					...DEFAULT_GATEWAY_SETTINGS,
					names: { base: "example.test", sub: "lab" },
					issuer: "internal",
					locked: options.locked ?? true,
					lockedAt: options.locked === false ? null : T0,
				},
				updatedAt: T0,
			})
			.run();
	}
	const time = { now: T0 };
	const auth = createAuth(db, { now: () => time.now });
	const host = createHost({ NEO_HOST: "mock" });
	const fake = fakeService();
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => time.now,
		config: {
			origins: [ORIGIN],
			features: features as never,
			version: "1",
			cookieSecure: "false",
		},
		gateway: {
			issuer: "internal",
			tokenFile: join("/tmp", "neo-vscode-token"),
			debounceMs: 1,
			probe: async () => null,
		},
		services: { vscode: fake.service },
	});
	cleanup.push(async () => {
		for (const s of await host.terminal.list()) {
			if (s.id) await host.terminal.kill(s.id);
		}
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const { port } = app.server.address() as AddressInfo;
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	const csrf = login.json().result.data.csrfToken as string;
	const headers = {
		origin: ORIGIN,
		cookie,
		"x-neo-csrf": csrf,
		"content-type": "application/json",
	};
	const created = await app.inject({
		method: "POST",
		url: "/trpc/terminal.sessions.create",
		headers,
		payload: JSON.stringify({ target: "host" }),
	});
	const id =
		(created.json().result?.data?.id as string | undefined) ?? "abcde12345";

	const attach = (deviceId: string, mode: "controller" | "mirror") =>
		new Promise<WebSocket>((resolve) => {
			const ws = new WebSocket(
				`ws://127.0.0.1:${port}/ws/terminal/${id}?device=${deviceId}&label=x&kind=desktop&mode=${mode}&cols=80&rows=24`,
				{ headers: { origin: ORIGIN, cookie } },
			);
			cleanup.push(() => ws.terminate());
			ws.on("error", () => {});
			ws.on("message", (data, isBinary) => {
				if (!isBinary && JSON.parse(data.toString()).t === "hello") resolve(ws);
			});
		});

	const query = async (path: string, input: unknown, csrfToken = csrf) =>
		app.inject({
			method: "GET",
			url: `/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`,
			headers: { origin: ORIGIN, cookie, "x-neo-csrf": csrfToken },
		});
	const mutate = async (path: string, input: unknown, withCsrf = true) =>
		app.inject({
			method: "POST",
			url: `/trpc/${path}`,
			headers: withCsrf
				? headers
				: { origin: ORIGIN, cookie, "content-type": "application/json" },
			payload: JSON.stringify(input),
		});
	/** A browser of its own on the tailnet: a session made there, and its calls. */
	const onTailnet = () => {
		const session = sessionOn(db, "tailscale", T0);
		return (path: string, input: unknown) =>
			app.inject({
				method: "POST",
				url: `/trpc/${path}`,
				headers: {
					origin: ORIGIN,
					cookie: session.cookie,
					"x-neo-csrf": session.csrf,
					"content-type": "application/json",
					// as the panel's reverse proxy hands a request on: the peer is loopback, the client is named
					...FROM_TAILNET,
				},
				payload: JSON.stringify(input),
			});
	};
	return { db, id, attach, query, mutate, onTailnet, fake, app, time };
}

/** The levels of the two terminals and of service apps on the tailnet; the rest stays as the preset has it. */
function tailnetLevels(
	db: ReturnType<typeof openDb>,
	levels: Partial<Record<"hostTerminal" | "shells" | "serviceApps", Level>>,
) {
	const policy = structuredClone(readPolicy(db));
	for (const [app, level] of Object.entries(levels))
		policy.levels[app as keyof typeof levels].tailscale = level;
	writePolicy(db, policy, "owner", T0);
}

const data = (res: { json(): any }) => res.json().result.data;
const errorOf = (res: { json(): any }) => res.json().error.data.code as string;
const actions = (db: ReturnType<typeof openDb>) =>
	db
		.select()
		.from(audit)
		.all()
		.map((a) => `${a.action} | ${a.target ?? ""}`);

describe("the feature gate", () => {
	test("without the vscode feature every procedure answers UNAVAILABLE", async () => {
		const t = await setup({ features: ["home", "terminal"] });
		const status = await t.query("vscode.status", { sessionId: t.id });
		expect(errorOf(status)).toBe("SERVICE_UNAVAILABLE");
		const settings = await t.query("vscode.settings.get", undefined);
		expect(errorOf(settings)).toBe("SERVICE_UNAVAILABLE");
		expect(t.fake.fns.start).not.toHaveBeenCalled();
	});
});

describe("status", () => {
	test("tells the machine, the user, where the owner's computer reaches it, and whether the editor in neod can start", async () => {
		const t = await setup();
		const res = await t.query("vscode.status", { sessionId: t.id });
		expect(res.statusCode).toBe(200);
		expect(data(res)).toEqual({
			target: "host",
			machineLabel: "This host",
			user: "user",
			ssh: { host: null, port: 22 },
			folder: null,
			inNeo: { ok: true, reason: null },
			instance: {
				state: "stopped",
				message: null,
				routeId: null,
				label: null,
				since: null,
			},
		});
		// the folder is not read on every poll
		expect(t.fake.fns.folder).not.toHaveBeenCalled();
	});

	test("says why the editor in neod is not available: the features, the gateway, the lock, the machine", async () => {
		const noDesktop = await setup({
			features: ["home", "terminal", "vscode", "gateway"],
		});
		expect(
			data(await noDesktop.query("vscode.status", { sessionId: noDesktop.id }))
				.inNeo.reason,
		).toMatch(/Desktop view and the gateway/);

		const noGateway = await setup({ gateway: false });
		expect(
			data(await noGateway.query("vscode.status", { sessionId: noGateway.id }))
				.inNeo.reason,
		).toMatch(/Set up the gateway first/);

		const unlocked = await setup({ locked: false });
		expect(
			data(await unlocked.query("vscode.status", { sessionId: unlocked.id }))
				.inNeo.reason,
		).toMatch(/locked to the gateway/);

		const down = await setup();
		down.fake.setMachine({ ...MACHINE, unusable: "dev is not running" });
		const status = data(
			await down.query("vscode.status", { sessionId: down.id }),
		);
		expect(status.inNeo).toEqual({ ok: false, reason: "dev is not running" });
	});

	test("an unknown session is NOT_FOUND", async () => {
		const t = await setup();
		expect(
			errorOf(await t.query("vscode.status", { sessionId: "zzzzzzzzzz" })),
		).toBe("NOT_FOUND");
	});
});

describe("start, stop, open: the controller of the session only", () => {
	test("the controller starts it; the call carries who did it", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		const res = await t.mutate("vscode.start", {
			sessionId: t.id,
			device: DEVICE,
		});
		expect(res.statusCode).toBe(200);
		expect(t.fake.fns.start).toHaveBeenCalledTimes(1);
		const [target, who] = t.fake.fns.start.mock.calls[0] ?? [];
		expect(target).toBe("host");
		expect(who).toMatchObject({
			actor: expect.any(String),
			ip: expect.any(String),
		});
	});

	test("a device that only watches, or a device that is not attached, is refused and nothing starts", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		await t.attach(OTHER, "mirror");
		for (const path of ["vscode.start", "vscode.stop", "vscode.open"]) {
			const res = await t.mutate(path, { sessionId: t.id, device: OTHER });
			expect(errorOf(res), path).toBe("FORBIDDEN");
			const stranger = await t.mutate(path, {
				sessionId: t.id,
				device: "33333333-3333-4333-8333-333333333333",
			});
			expect(errorOf(stranger), path).toBe("FORBIDDEN");
		}
		expect(t.fake.fns.start).not.toHaveBeenCalled();
		expect(t.fake.fns.stop).not.toHaveBeenCalled();
		expect(t.fake.fns.running).not.toHaveBeenCalled();
	});

	test("mutations need the CSRF token", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		const res = await t.mutate(
			"vscode.start",
			{ sessionId: t.id, device: DEVICE },
			false,
		);
		expect(res.statusCode).toBeGreaterThanOrEqual(400);
		expect(t.fake.fns.start).not.toHaveBeenCalled();
	});

	test("start is refused while the editor in neod is not available (no gateway, not locked)", async () => {
		const t = await setup({ locked: false });
		await t.attach(DEVICE, "controller");
		const res = await t.mutate("vscode.start", {
			sessionId: t.id,
			device: DEVICE,
		});
		expect(errorOf(res)).toBe("SERVICE_UNAVAILABLE");
		expect(t.fake.fns.start).not.toHaveBeenCalled();
	});

	test("stop reaches the service for the controller", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		expect(
			(await t.mutate("vscode.stop", { sessionId: t.id, device: DEVICE }))
				.statusCode,
		).toBe(200);
		expect(t.fake.calls.map((c) => c[0])).toContain("stop");
	});

	test("open answers the route and a path with the session's folder, percent-encoded; it needs a running server; the audit entry belongs to the ticket (once per open)", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		expect(
			errorOf(
				await t.mutate("vscode.open", { sessionId: t.id, device: DEVICE }),
			),
		).toBe("CONFLICT");
		expect(actions(t.db).filter((a) => a.startsWith("vscode.open"))).toEqual(
			[],
		);
		t.fake.setRunning({ routeId: "abcdefghijkl", label: "code-neo" });
		const res = await t.mutate("vscode.open", {
			sessionId: t.id,
			device: DEVICE,
		});
		expect(data(res)).toEqual({
			routeId: "abcdefghijkl",
			path: "/?folder=%2Fhome%2Fuser%2Fmy%20project",
		});
		expect(actions(t.db).filter((a) => a.startsWith("vscode.open"))).toEqual(
			[],
		);
		t.fake.setFolder(null);
		expect(
			data(await t.mutate("vscode.open", { sessionId: t.id, device: DEVICE }))
				.path,
		).toBe("/");
	});

	test("a session that ended is CONFLICT", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		await t.mutate("terminal.sessions.kill", { id: t.id });
		const res = await t.mutate("vscode.start", {
			sessionId: t.id,
			device: DEVICE,
		});
		expect(["CONFLICT", "NOT_FOUND"]).toContain(errorOf(res));
		expect(t.fake.fns.start).not.toHaveBeenCalled();
	});
});

describe("folder", () => {
	test("any device of a signed-in owner may read the session's directory (for the link), through the terminal's rules", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		const res = await t.query("vscode.folder", { sessionId: t.id });
		expect(data(res)).toEqual({ folder: "/home/user/my project" });
		expect(t.fake.calls).toContainEqual(["folder", t.id, "host"]);
	});
});

describe("settings", () => {
	test("the idle time defaults to 30 minutes, can be changed within 5 minutes and 24 hours, and the change is audited", async () => {
		const t = await setup();
		expect(data(await t.query("vscode.settings.get", undefined))).toEqual({
			idleMinutes: 30,
		});
		const set = await t.mutate("vscode.settings.set", { idleMinutes: 90 });
		expect(data(set)).toEqual({ idleMinutes: 90 });
		expect(data(await t.query("vscode.settings.get", undefined))).toEqual({
			idleMinutes: 90,
		});
		expect(actions(t.db)).toContain("vscode.settings | idle 90 min");
		for (const idleMinutes of [4, 1441, 30.5, "30"]) {
			const bad = await t.mutate("vscode.settings.set", { idleMinutes });
			expect(bad.statusCode, String(idleMinutes)).toBe(400);
		}
		expect(data(await t.query("vscode.settings.get", undefined))).toEqual({
			idleMinutes: 90,
		});
	});
});

// ---- the ticket of the VS Code app in the Desktop view -----------------------------------------------------------------
//
// `desktop.services.open` is the one place a ticket for any route is made (windows, tabs, deep links, restored windows).
// For the VS Code route it must apply what `vscode.open` applies, or a stale login or a watching phone gets a shell.

describe("desktop.services.open for the VS Code route", () => {
	const ROUTE = "abcdefghijkl";
	const STACK = "mnopqrstuvwx";

	function seed(t: Awaited<ReturnType<typeof setup>>) {
		const base = {
			listener: "internal" as const,
			access: { kind: "any" as const },
			auth: "neo" as const,
			createdAt: T0,
			updatedAt: T0,
		};
		t.db
			.insert(gatewayRoute)
			.values({
				...base,
				id: ROUTE,
				label: "code-neo",
				ownerKind: "vscode",
				ownerRef: "host",
				upstream: {
					kind: "unix",
					path: "/var/lib/neo-gateway/vscode/host.sock",
					scheme: "http",
				},
			})
			.run();
		t.db
			.insert(gatewayRoute)
			.values({
				...base,
				id: STACK,
				label: "notes",
				ownerKind: "stack",
				ownerRef: "notes",
				upstream: {
					host: "172.30.1.2",
					port: 80,
					scheme: "http",
					tlsInsecure: false,
				},
			})
			.run();
		t.fake.setRunning({ routeId: ROUTE, label: "code-neo" });
	}
	const open = (
		t: Awaited<ReturnType<typeof setup>>,
		over: Record<string, unknown> = {},
	) =>
		t.mutate("desktop.services.open", {
			routeId: ROUTE,
			next: "/?folder=%2Fhome%2Fuser",
			device: DEVICE,
			...over,
		});
	const vscodeOpens = (t: Awaited<ReturnType<typeof setup>>) =>
		actions(t.db).filter((a) => a.startsWith("vscode.open"));

	test("the controller of a session on that machine gets a ticket, and the open is audited", async () => {
		const t = await setup();
		seed(t);
		await t.attach(DEVICE, "controller");
		const res = await open(t);
		expect(res.statusCode).toBe(200);
		expect(data(res).url).toContain(
			"https://code-neo.lab.example.test/.well-known/neo-desktop/enter?t=",
		);
		expect(vscodeOpens(t)).toEqual(["vscode.open | This host as user"]);
	});

	test("a device that only watches, one that sends no device and one that controls nothing get no ticket and no audit entry", async () => {
		const t = await setup();
		seed(t);
		await t.attach(DEVICE, "controller");
		await t.attach(OTHER, "mirror");
		for (const over of [
			{ device: OTHER },
			{ device: undefined },
			{ device: "33333333-3333-4333-8333-333333333333" },
		]) {
			const res = await open(t, over);
			expect(errorOf(res), JSON.stringify(over)).toBe("FORBIDDEN");
			expect(res.json().result).toBeUndefined();
		}
		expect(vscodeOpens(t)).toEqual([]);
	});

	test("a ticket takes the terminal at full on the network that asks", async () => {
		const t = await setup();
		seed(t);
		await t.attach(DEVICE, "controller");
		for (const levels of [
			{ hostTerminal: "view", shells: "view" },
			// VS Code on this host is the host's terminal, whatever the shells of other computers allow
			{ hostTerminal: "view", shells: "full" },
		] as const) {
			tailnetLevels(t.db, { ...levels, serviceApps: "full" });
			const away = t.onTailnet();
			const res = await away("desktop.services.open", {
				routeId: ROUTE,
				device: DEVICE,
			});
			expect(errorOf(res), levels.shells).toBe("FORBIDDEN");
			expect(res.json().error.message).toBe(
				"Host terminal is view only from Tailscale. Changes need your LAN.",
			);
		}
		expect(vscodeOpens(t)).toEqual([]);
	});

	test("the device named must be one this sign-in is attached as", async () => {
		const t = await setup();
		seed(t);
		await t.attach(DEVICE, "controller");
		tailnetLevels(t.db, {
			hostTerminal: "full",
			shells: "full",
			serviceApps: "full",
		});
		const away = t.onTailnet();
		const res = await away("desktop.services.open", {
			routeId: ROUTE,
			device: DEVICE,
		});
		expect(errorOf(res)).toBe("FORBIDDEN");
		expect(vscodeOpens(t)).toEqual([]);
	});

	test("starting, stopping and reading the folder of the host's VS Code take the host terminal too", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		tailnetLevels(t.db, { hostTerminal: "view", shells: "full" });
		const away = t.onTailnet();
		for (const path of ["vscode.start", "vscode.stop", "vscode.open"]) {
			const res = await away(path, { sessionId: t.id, device: DEVICE });
			expect(errorOf(res), path).toBe("FORBIDDEN");
			expect(res.json().error.message, path).toContain("Host terminal");
		}
		expect(t.fake.calls).toEqual([]);
	});

	test("with no session at all on the machine nobody gets one", async () => {
		const t = await setup();
		seed(t);
		expect(errorOf(await open(t))).toBe("FORBIDDEN");
	});

	test("it follows the feature flags: without vscode (or terminal) the route cannot be opened, though it is still stored", async () => {
		const t = await setup({
			features: ["home", "terminal", "gateway", "desktop", "desktop.services"],
		});
		seed(t);
		await t.attach(DEVICE, "controller");
		expect(errorOf(await open(t))).toBe("SERVICE_UNAVAILABLE");
		expect(vscodeOpens(t)).toEqual([]);
	});

	test("a server that is not running has no ticket", async () => {
		const t = await setup();
		seed(t);
		t.fake.setRunning(null);
		await t.attach(DEVICE, "controller");
		expect(errorOf(await open(t))).toBe("CONFLICT");
	});

	test("the machine behind the route being gone is NOT_FOUND", async () => {
		const t = await setup();
		seed(t);
		await t.attach(DEVICE, "controller");
		t.fake.fns.machineOfOwner.mockReturnValue(undefined);
		expect(errorOf(await open(t))).toBe("NOT_FOUND");
	});

	test("a machine's route needs terminal.vms like its sessions do", async () => {
		const t = await setup();
		seed(t);
		await t.attach(DEVICE, "controller");
		t.fake.fns.machineOfOwner.mockReturnValue({
			...MACHINE,
			vm: true,
			target: "dev box",
		});
		expect(errorOf(await open(t))).toBe("SERVICE_UNAVAILABLE");
	});

	test("other apps are not touched: a stack's ticket needs no device and writes no VS Code audit entry", async () => {
		const t = await setup();
		seed(t);
		const res = await t.mutate("desktop.services.open", { routeId: STACK });
		expect(res.statusCode).toBe(200);
		expect(vscodeOpens(t)).toEqual([]);
	});
});

describe("windows of the editor in the Desktop (lease and close)", () => {
	const ROUTE = "abcdefghijkl";
	const STACK = "mnopqrstuvwx";
	const WINDOW = "33333333-3333-4333-8333-333333333333";

	function seed(t: Awaited<ReturnType<typeof setup>>) {
		const base = {
			listener: "internal" as const,
			access: { kind: "any" as const },
			auth: "neo" as const,
			createdAt: T0,
			updatedAt: T0,
		};
		t.db
			.insert(gatewayRoute)
			.values({
				...base,
				id: ROUTE,
				label: "code-neo",
				ownerKind: "vscode",
				ownerRef: "host",
				upstream: {
					kind: "unix",
					path: "/var/lib/neo-gateway/vscode/host.sock",
					scheme: "http",
				},
			})
			.run();
		t.db
			.insert(gatewayRoute)
			.values({
				...base,
				id: STACK,
				label: "notes",
				ownerKind: "stack",
				ownerRef: "notes",
				upstream: {
					host: "172.30.1.2",
					port: 80,
					scheme: "http",
					tlsInsecure: false,
				},
			})
			.run();
	}

	test("a lease for the route of a running server is accepted without a controller device; the server is looked up first (after a restart of neod)", async () => {
		const t = await setup();
		seed(t);
		const res = await t.mutate("vscode.windowLease", {
			routeId: ROUTE,
			windowId: WINDOW,
		});
		expect(data(res)).toEqual({ running: true });
		expect(t.fake.fns.status).toHaveBeenCalledWith("host");
		expect(t.fake.calls).toContainEqual(["lease", "host", WINDOW]);
	});

	test("a route of another app, or none, holds no lease and the page is told to stop", async () => {
		const t = await setup();
		seed(t);
		for (const routeId of [STACK, "zzzzzzzzzzzz"])
			expect(
				data(
					await t.mutate("vscode.windowLease", { routeId, windowId: WINDOW }),
				),
			).toEqual({ running: false });
		expect(t.fake.calls.filter((c) => c[0] === "lease")).toEqual([]);
	});

	test("closing passes the choice on and audits through the service with who did it; a route that is gone answers stopped", async () => {
		const t = await setup();
		seed(t);
		const res = await t.mutate("vscode.windowClosed", {
			routeId: ROUTE,
			windowId: WINDOW,
			stop: true,
		});
		expect(data(res)).toEqual({ stopped: true, others: 0 });
		const call = t.fake.calls.find((c) => c[0] === "windowClosed");
		expect(call?.slice(1, 4)).toEqual(["host", WINDOW, { stop: true }]);
		expect(call?.[4]).toMatchObject({ ip: expect.any(String) });
		const keep = await t.mutate("vscode.windowClosed", {
			routeId: ROUTE,
			windowId: WINDOW,
			stop: false,
		});
		expect(data(keep)).toEqual({ stopped: false, others: 0 });
		const gone = await t.mutate("vscode.windowClosed", {
			routeId: "zzzzzzzzzzzz",
			windowId: WINDOW,
			stop: true,
		});
		expect(data(gone)).toEqual({ stopped: true, others: 0 });
	});

	test("the gates of the terminal apply: a missing CSRF token and the feature flag are refused", async () => {
		const t = await setup();
		seed(t);
		const input = { routeId: ROUTE, windowId: WINDOW, stop: true };
		expect(
			(await t.mutate("vscode.windowClosed", input, false)).statusCode,
		).not.toBe(200);
		const off = await setup({
			features: ["home", "terminal", "gateway", "desktop", "desktop.services"],
		});
		seed(off);
		expect(errorOf(await off.mutate("vscode.windowClosed", input))).toBe(
			"SERVICE_UNAVAILABLE",
		);
	});

	test("the input is checked: only a uuid window id and a boolean", async () => {
		const t = await setup();
		seed(t);
		for (const input of [
			{ routeId: ROUTE, windowId: "x", stop: true },
			{ routeId: ROUTE, windowId: WINDOW, stop: "yes" },
			{ routeId: "A/B", windowId: WINDOW, stop: true },
		])
			expect(
				(await t.mutate("vscode.windowClosed", input)).statusCode,
			).toBeGreaterThanOrEqual(400);
	});
});
