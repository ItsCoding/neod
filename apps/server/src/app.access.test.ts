import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHost } from "@neo/host";
import {
	CONFIRM_MESSAGE,
	type FeatureId,
	type Network,
	OTHER_NETWORK,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { sessionOn, signIn } from "../test/signin.js";
import { type Policy, PRESET, writePolicy } from "./access/policy.js";
import { tokenContext } from "./api-tokens/session.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import type { Context } from "./context.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { audit } from "./db/schema.js";
import { appRouter } from "./routers/index.js";

const AGENT = fileURLToPath(new URL("../dist/agent/main.js", import.meta.url));
const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const LAN = "127.0.0.1";
const TAILSCALE = "100.101.102.103";
const INTERNET = "8.8.8.8";

/**
 * The policy these tests run under: the preset, with sign-in allowed on the Internet too (a session lives on its own network, and
 * the tests move one owner between the three), and the two apps that used to ask for a 2FA code view only there. The tests that
 * need those to be open raise them with `writePolicy`.
 */
const BASE: Policy = structuredClone(PRESET);
BASE.signin.internet = {
	allowed: true,
	newDevices: "cli",
	idleMinutes: 10,
	maxHours: 12,
	passkeyOnly: false,
};
BASE.levels.hostTerminal.tailscale = "view";
BASE.levels.shells.tailscale = "view";
BASE.levels.files.internet = "view";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[] = ["home", "terminal", "docker"],
	extraConfig: { mockNetworkHeader?: boolean } = {},
	services: Parameters<typeof createApp>[0]["services"] = undefined,
	boxes: Parameters<typeof createApp>[0]["boxes"] = undefined,
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const key = randomBytes(32);
	const clock = { now: T0 };
	const auth = createAuth(db, { now: () => clock.now, dataKey: key });
	// The client address is the TCP peer here (no gateway names), so a test moves between networks by changing it.
	let peer = LAN;
	const host = createHost({ NEO_HOST: "mock" });
	const app = await createApp({
		db,
		auth,
		dataKey: key,
		host,
		clock: () => clock.now,
		terminal: { peerAddress: (_request: IncomingMessage) => peer },
		...(services ? { services } : {}),
		...(boxes ? { boxes } : {}),
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
			...extraConfig,
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	writePolicy(db, BASE, "owner", T0);
	// One live session per network, made when a test first comes in from it (`from`).
	const networkOf = (address: string): Network =>
		address === TAILSCALE
			? "tailscale"
			: address === INTERNET
				? "internet"
				: "lan";
	const made = new Map<Network, ReturnType<typeof sessionOn>>();
	const sessionOnNetwork = (network: Network) => {
		let one = made.get(network);
		if (!one) {
			one = sessionOn(db, network, T0);
			made.set(network, one);
		}
		return one;
	};
	const sessionFor = (address: string) => sessionOnNetwork(networkOf(address));
	let current = sessionFor(LAN);
	const call = (path: string, body?: unknown, query = false) =>
		query
			? app.inject({
					method: "GET",
					url: `/trpc/${path}${body === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(body))}`}`,
					headers: { cookie: current.cookie },
				})
			: app.inject({
					method: "POST",
					url: `/trpc/${path}`,
					headers: {
						origin: ORIGIN,
						cookie: current.cookie,
						"x-neo-csrf": current.csrf,
						"content-type": "application/json",
					},
					payload: JSON.stringify(body ?? {}),
				});
	return {
		host,
		app,
		db,
		auth,
		clock,
		/** The session cookie and CSRF token of the network the test is coming in from now. */
		get cookie() {
			return current.cookie;
		},
		get csrf() {
			return current.csrf;
		},
		call,
		sessionOnNetwork,
		/** The page's critical step for the session the test is on now: password (no TOTP in these tests), then one call. */
		confirm: async () => {
			const found = auth.validate(current.cookie, networkOf(peer));
			if (!found) throw new Error("no session");
			await auth.confirm(found, PASSWORD, undefined, peer);
		},
		from: (address: string) => {
			peer = address;
			current = sessionFor(address);
		},
		actions: () =>
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
	};
}

const messageOf = (res: { json(): unknown }): string =>
	(res.json() as { error?: { message?: string } }).error?.message ?? "";

describe("tRPC: a procedure follows the network it comes from", () => {
	test("from Tailscale a stacks query passes and a stacks change gets the view message", async () => {
		const t = await setup();
		t.from(TAILSCALE);
		const list = await t.call("stacks.list", undefined, true);
		expect(list.statusCode, list.body).toBe(200);
		const deploy = await t.call("stacks.deploy", { name: "web" });
		expect(deploy.statusCode).toBe(403);
		expect(messageOf(deploy)).toBe(
			"Docker is view only from Tailscale. Changes need your LAN.",
		);
		// A refused call is audited like a refused upgrade, so a probe from Tailscale shows.
		expect(t.actions()).toContain("access.refused docker change");
	});

	test("from the LAN the same change is not refused by the policy", async () => {
		const t = await setup();
		const deploy = await t.call("stacks.deploy", { name: "web" });
		expect(messageOf(deploy)).not.toMatch(/view only|not available/);
	});

	test("the owner's bug: changing the access of an internal name from Tailscale is refused, from the LAN it is not", async () => {
		const t = await setup();
		t.from(TAILSCALE);
		const body = { name: "web", service: "app", access: "any" };
		const refused = await t.call("stacks.publishing.updateInternal", body);
		expect(refused.statusCode).toBe(403);
		expect(messageOf(refused)).toBe(
			"Publishing and names is view only from Tailscale. Changes need your LAN.",
		);
		const setAuth = await t.call("desktop.services.setAuth", {
			routeId: "x",
			auth: "none",
		});
		expect(messageOf(setAuth)).toBe(
			"Publishing and names is view only from Tailscale. Changes need your LAN.",
		);
		t.from(LAN);
		const ok = await t.call("stacks.publishing.updateInternal", body);
		expect(messageOf(ok)).not.toMatch(/view only|not available/);
	});

	test("from the Internet a hidden app is not available, with the sentence", async () => {
		const t = await setup();
		t.from(INTERNET);
		const res = await t.call("stacks.list", undefined, true);
		expect(res.statusCode).toBe(403);
		expect(messageOf(res)).toBe("Docker is not available from the Internet.");
	});

	test("the always-open calls work from everywhere", async () => {
		const t = await setup();
		for (const address of [LAN, TAILSCALE, INTERNET]) {
			t.from(address);
			expect((await t.call("access.mine", undefined, true)).statusCode).toBe(
				200,
			);
			expect((await t.call("host.info", undefined, true)).statusCode).toBe(200);
			expect((await t.call("features.list", undefined, true)).statusCode).toBe(
				200,
			);
		}
	});

	test("the policy can be read and saved only where Settings allows it", async () => {
		const t = await setup();
		t.from(TAILSCALE);
		expect((await t.call("access.policy", undefined, true)).statusCode).toBe(
			200,
		);
		const refused = await t.call("access.save", {
			policy: PRESET,
			base: PRESET,
		});
		expect(messageOf(refused)).toBe(
			"Settings and system is view only from Tailscale. Changes need your LAN.",
		);
		t.from(INTERNET);
		const hidden = await t.call("access.policy", undefined, true);
		expect(messageOf(hidden)).toBe(
			"Settings and system is not available from the Internet.",
		);
	});
});

describe("enrolling 2FA follows the Settings row", () => {
	test("from Tailscale with 2FA off and the preset, starting and confirming the enrolment are refused; the status stays open", async () => {
		const t = await setup();
		t.from(TAILSCALE);
		const view =
			"Settings and system is view only from Tailscale. Changes need your LAN.";
		expect(messageOf(await t.call("totp.begin"))).toBe(view);
		expect(messageOf(await t.call("totp.confirm", { code: "123456" }))).toBe(
			view,
		);
		expect(
			messageOf(
				await t.call("totp.disable", { password: PASSWORD, code: "123456" }),
			),
		).toBe(view);
		expect((await t.call("totp.status", undefined, true)).statusCode).toBe(200);
		t.from(INTERNET);
		expect(messageOf(await t.call("totp.begin"))).toBe(
			"Settings and system is not available from the Internet.",
		);
		// On the LAN the enrolment is a critical call: it asks for the confirmation, then goes through once.
		t.from(LAN);
		expect(messageOf(await t.call("totp.begin"))).toBe(CONFIRM_MESSAGE);
		await t.confirm();
		expect((await t.call("totp.begin")).statusCode).toBe(200);
	});
});

describe("the host terminal over Tailscale follows its level", () => {
	test("create is refused while it is view only, works once the owner raises it, and an open shell stays", async () => {
		const t = await setup();
		// A shell opened on the LAN first.
		const open = await t.call("terminal.sessions.create", { target: "host" });
		expect(open.statusCode, open.body).toBe(200);
		const sessionId = open.json().result.data.id as string;

		t.from(TAILSCALE);
		const view =
			"Host terminal is view only from Tailscale. Changes need your LAN.";
		const refused = await t.call("terminal.sessions.create", {
			target: "host",
		});
		expect(refused.statusCode).toBe(403);
		expect(messageOf(refused)).toBe(view);
		// The list is a view.
		expect(
			(await t.call("terminal.sessions.list", undefined, true)).statusCode,
		).toBe(200);
		// Reading a shell's output takes full access.
		expect(
			messageOf(
				await t.call("terminal.history", { id: sessionId, lines: 10 }, true),
			),
		).toBe(
			"Host terminal is view only from Tailscale. This takes full access.",
		);
		// A machine's shell is another app: judged by its own row.
		expect(
			messageOf(await t.call("terminal.sessions.create", { target: "vm-1" })),
		).toBe(
			"Terminals and consoles is view only from Tailscale. Changes need your LAN.",
		);

		// The owner raises the host terminal for Tailscale: the same session may create now (no unlock, no code).
		const raised = structuredClone(BASE);
		raised.levels.hostTerminal.tailscale = "full";
		writePolicy(t.db, raised, "owner", T0);
		const created = await t.call("terminal.sessions.create", {
			target: "host",
		});
		expect(created.statusCode, created.body).toBe(200);
		// The shell that was open keeps running and stays listed.
		const sessions = await t.call("terminal.sessions.list", undefined, true);
		expect(JSON.stringify(sessions.json())).toContain(sessionId);
	});

	test("access.mine names the network of the session; there are no unlocks", async () => {
		const t = await setup();
		t.from(TAILSCALE);
		const me = await t.call("access.mine", undefined, true);
		expect(me.json().result.data.network).toBe("tailscale");
		expect(me.json().result.data).not.toHaveProperty("unlocks");
	});

	test("a cookie of one network is no session on another: the owner signs in again there", async () => {
		const t = await setup();
		const lanCookie = t.cookie;
		t.from(TAILSCALE);
		const res = await t.app.inject({
			method: "GET",
			url: "/trpc/access.mine",
			headers: { cookie: lanCookie },
		});
		expect(res.statusCode).toBe(401);
		expect(messageOf(res)).toBe(OTHER_NETWORK("tailscale"));
	});
});

describe("a terminal call that names a session by id is judged by that session's own target, never by a target in the input (R4-I1)", () => {
	const HOST_VIEW =
		"Host terminal is view only from Tailscale. Changes need your LAN.";
	const SHELLS_VIEW =
		"Terminals and consoles is view only from Tailscale. Changes need your LAN.";
	const DEVICE = "00000000-0000-4000-8000-000000000001";
	/** Every procedure that names a session by `id`, with an input that adds a `target` key the schema does not have. */
	const ID_CALLS: Array<
		[path: string, input: (id: string) => object, query: boolean]
	> = [
		["terminal.history", (id) => ({ id, lines: 50 }), true],
		["terminal.clipboard.list", (id) => ({ id }), true],
		["terminal.clipboard.clear", (id) => ({ id }), false],
		["terminal.sessions.rename", (id) => ({ id, name: "renamed" }), false],
		["terminal.sessions.detach", (id) => ({ id, deviceId: DEVICE }), false],
		["terminal.sessions.push", (id) => ({ id, toDeviceId: DEVICE }), false],
		["terminal.sessions.kill", (id) => ({ id }), false],
		["terminal.sessions.remove", (id) => ({ id, forget: true }), false],
	];

	/** The mock host with one container proven as an app's dev container (the stub stands in for the app service's proof). */
	async function withSessions() {
		const devIds = new Set<string>();
		const t = await setup(
			["home", "terminal", "terminal.vms", "docker"],
			{},
			{
				apps: {
					isDevContainer: async (ref: string) =>
						devIds.has(ref) ? { app: "demo" } : null,
					appOfDevName: () => null,
				} as never,
			},
		);
		// the mock lists no machine: add one, as the real host lists a VM whose user got neo's key
		const listed = t.host.terminal.targets?.bind(t.host.terminal);
		vi.spyOn(t.host.terminal, "targets").mockImplementation(async () => [
			...((await listed?.()) ?? []),
			{ id: "dev-vm", label: "dev-vm", kind: "vm", state: "available" },
		]);
		type Row = { id: string; kind: string; app?: string };
		const rows = (await t.call("terminal.targets.list", undefined, true)).json()
			.result.data as Row[];
		const containers = rows.filter((row) => row.kind === "container");
		const machine = rows.find((row) => row.kind === "vm");
		expect(containers.length).toBeGreaterThanOrEqual(2);
		expect(machine).toBeDefined();
		const plainId = containers[0]?.id as string;
		const devId = containers[1]?.id as string;
		devIds.add(devId);
		const full = await t.host.docker.container(devId);
		if (full) devIds.add(full.id);
		const open = async (target: string) => {
			const res = await t.call("terminal.sessions.create", { target });
			expect(res.statusCode, res.body).toBe(200);
			return res.json().result.data.id as string;
		};
		// all four opened on the LAN, where everything is full
		return {
			t,
			plainId,
			devId,
			machineId: machine?.id as string,
			sessions: {
				host: await open("host"),
				machine: await open(machine?.id as string),
				container: await open(plainId),
				dev: await open(devId),
			},
		};
	}

	const refusedAs = async (
		t: Awaited<ReturnType<typeof setup>>,
		id: string,
		spoofs: string[],
		message: string,
	) => {
		for (const [path, input, query] of ID_CALLS)
			for (const target of spoofs) {
				const res = await t.call(path, { ...input(id), target }, query);
				expect(res.statusCode, `${path} target=${target}: ${res.body}`).toBe(
					403,
				);
				// a refused read says what it takes, a refused change what it needs
				expect(messageOf(res), `${path} target=${target}`).toBe(
					query
						? message.replace(
								"Changes need your LAN.",
								"This takes full access.",
							)
						: message,
				);
			}
	};

	test("shells full, host terminal view only: a container's or the host's session stays the host terminal's whatever target the input adds", async () => {
		const { t, devId, machineId, sessions } = await withSessions();
		const policy = structuredClone(BASE);
		policy.levels.shells.tailscale = "full";
		writePolicy(t.db, policy, "owner", T0);
		t.from(TAILSCALE);
		const spoofs = ["x", machineId, devId];
		await refusedAs(t, sessions.container, spoofs, HOST_VIEW);
		await refusedAs(t, sessions.host, spoofs, HOST_VIEW);
		expect(t.actions()).toContain("access.refused hostTerminal change");
		// an id that names no session is judged as the host's too, whatever target it adds
		await refusedAs(
			t,
			"11111111-1111-4111-8111-111111111111",
			spoofs,
			HOST_VIEW,
		);
		// the dev container's and the machine's own sessions are shells: allowed past the gate
		const allowed = await t.call(
			"terminal.history",
			{ id: sessions.dev, lines: 10, target: "host" },
			true,
		);
		expect(allowed.statusCode, allowed.body).not.toBe(403);
		const machine = await t.call(
			"terminal.history",
			{ id: sessions.machine, lines: 10, target: "host" },
			true,
		);
		expect(machine.statusCode, machine.body).not.toBe(403);
	});

	test("host terminal full, shells view only: a machine's or the dev container's session stays the shells' whatever target the input adds", async () => {
		const { t, plainId, sessions } = await withSessions();
		const policy = structuredClone(BASE);
		policy.levels.hostTerminal.tailscale = "full";
		writePolicy(t.db, policy, "owner", T0);
		t.from(TAILSCALE);
		const spoofs = ["host", plainId];
		await refusedAs(t, sessions.machine, spoofs, SHELLS_VIEW);
		await refusedAs(t, sessions.dev, spoofs, SHELLS_VIEW);
		expect(t.actions()).toContain("access.refused shells change");
		// a container's session is the host terminal's: allowed past the gate
		const allowed = await t.call(
			"terminal.history",
			{ id: sessions.container, lines: 10, target: "vm" },
			true,
		);
		expect(allowed.statusCode, allowed.body).not.toBe(403);
	});
});

describe("WebSocket upgrades", () => {
	async function listening(t: Awaited<ReturnType<typeof setup>>) {
		await t.app.listen({ port: 0, host: "127.0.0.1" });
		return (t.app.server.address() as AddressInfo).port;
	}
	const upgrade = (port: number, path: string, cookie: string) =>
		new Promise<number | "open">((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
				headers: { origin: ORIGIN, cookie },
			});
			ws.on("unexpected-response", (_req, res) => {
				resolve(res.statusCode ?? 0);
				ws.terminate();
			});
			ws.on("open", () => {
				resolve("open");
				ws.terminate();
			});
			ws.on("error", () => {});
		});

	test("a terminal upgrade from Tailscale is a 403 while the host terminal is view only, and opens once it is raised", async () => {
		const t = await setup();
		const port = await listening(t);
		const created = await t.call("terminal.sessions.create", {
			target: "host",
		});
		const id = created.json().result.data.id as string;
		expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe("open");
		t.from(TAILSCALE);
		expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe(403);
		expect(t.actions()).toContain("access.refused hostTerminal change");
		const raised = structuredClone(BASE);
		raised.levels.hostTerminal.tailscale = "full";
		writePolicy(t.db, raised, "owner", T0);
		expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe("open");
	});

	test("a shell in a container is the host terminal's app, whatever the container is: its socket is refused from Tailscale until the host terminal is raised (the shells level does not help)", async () => {
		const t = await setup();
		const port = await listening(t);
		const targets = await t.call("terminal.targets.list", undefined, true);
		const container = (
			targets.json().result.data as Array<{
				id: string;
				kind: string;
				app?: string;
			}>
		).find((target) => target.kind === "container");
		expect(container).toBeDefined();
		// the list tells the page what to expect: not a dev container, so the host terminal
		expect(container?.app).toBe("hostTerminal");
		const created = await t.call("terminal.sessions.create", {
			target: container?.id,
		});
		expect(created.statusCode, created.body).toBe(200);
		const id = created.json().result.data.id as string;
		expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe("open");

		// Tailscale may use shells, not the host's terminal
		const policy = structuredClone(BASE);
		policy.levels.shells.tailscale = "full";
		writePolicy(t.db, policy, "owner", T0);
		t.from(TAILSCALE);
		expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe(403);
		expect(t.actions()).toContain("access.refused hostTerminal change");
		// the socket is judged by the session the route names: a target in the query decides nothing (R4-I1)
		expect(
			await upgrade(port, `/ws/terminal/${id}?target=vm-1`, t.cookie),
		).toBe(403);
		expect(
			messageOf(
				await t.call("terminal.sessions.create", { target: container?.id }),
			),
		).toBe("Host terminal is view only from Tailscale. Changes need your LAN.");
		// a container that looks plain, or one that is privileged, makes no difference to the level
		const real = await t.host.docker.container(container?.id as string);
		vi.spyOn(t.host.docker, "container").mockImplementation(
			async () =>
				({
					...real,
					security: { ...real?.security, privileged: true },
				}) as never,
		);
		expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe(403);
		// with the host terminal raised it opens
		policy.levels.hostTerminal.tailscale = "full";
		writePolicy(t.db, policy, "owner", T0);
		expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe("open");
		// Docker that cannot be asked is judged as the host as well
		policy.levels.hostTerminal.tailscale = "view";
		writePolicy(t.db, policy, "owner", T0);
		vi.spyOn(t.host.docker, "container").mockRejectedValue(
			new Error("docker is down"),
		);
		expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe(403);
	});

	test.skipIf(!existsSync(AGENT))(
		"a session on a box is the host terminal's on the socket and the paste route: the shells level does not open it",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "neo-access-box-"));
			cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
			mkdirSync(join(dir, "packages"));
			for (const arch of ["amd64", "arm64"])
				writeFileSync(
					join(dir, "packages", `neo-1.0.0-linux-${arch}.tar.gz`),
					"pretend",
				);
			const t = await setup(["home", "terminal", "settings"], {}, undefined, {
				packagesDir: join(dir, "packages"),
				tmpDir: join(dir, "tmp"),
				release: "1.0.0",
				mock: { entry: AGENT },
			});
			const port = await listening(t);
			const BOX = "box-00000b02";
			for (let i = 0; i < 100; i++) {
				const boxes = (await t.call("boxes.list", undefined, true)).json()
					.result.data as Array<{ link: string }>;
				if (boxes[1]?.link === "online") break;
				await new Promise((r) => setTimeout(r, 50));
			}
			const created = await t.call("terminal.sessions.create", { target: BOX });
			expect(created.statusCode, created.body).toBe(200);
			const id = created.json().result.data.id as string;
			expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe("open");

			// Tailscale may use shells, not the host's terminal
			const policy = structuredClone(BASE);
			policy.levels.shells.tailscale = "full";
			writePolicy(t.db, policy, "owner", T0);
			t.from(TAILSCALE);
			const paste = () =>
				t.app.inject({
					method: "POST",
					url: `/api/terminal/${id}/paste?device=11111111-1111-4111-8111-111111111111&name=a.png`,
					headers: {
						origin: ORIGIN,
						cookie: t.cookie,
						"x-neo-csrf": t.csrf,
						"content-type": "application/octet-stream",
					},
					payload: Buffer.from([1, 2, 3]),
				});
			expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe(403);
			expect(t.actions()).toContain("access.refused hostTerminal change");
			const refused = await paste();
			expect(refused.statusCode).toBe(403);
			expect(refused.json().error).toBe(
				"Host terminal is view only from Tailscale. Changes need your LAN.",
			);
			// a query that names another target decides nothing
			expect(
				await upgrade(port, `/ws/terminal/${id}?target=vm-1`, t.cookie),
			).toBe(403);

			// with the host terminal raised the same requests pass the gate (the paste is then refused for its own reasons)
			policy.levels.hostTerminal.tailscale = "full";
			writePolicy(t.db, policy, "owner", T0);
			expect(await upgrade(port, `/ws/terminal/${id}`, t.cookie)).toBe("open");
			expect(String((await paste()).body)).not.toMatch(/view only/);
		},
		30_000,
	);

	test("terminal.targets.list labels a container that can reach the host (information only); the level is the host terminal's either way", async () => {
		const t = await setup();
		type Row = { id: string; kind: string; app?: string; warning?: string };
		const list = async () =>
			(
				(await t.call("terminal.targets.list", undefined, true)).json().result
					.data as Row[]
			).find((target) => target.kind === "container") as Row;
		const plain = await list();
		expect(plain.warning).toBeUndefined();
		expect(plain.app).toBe("hostTerminal");
		const real = await t.host.docker.container(plain.id);
		vi.spyOn(t.host.docker, "container").mockImplementation(
			async () =>
				({
					...real,
					security: { ...real?.security, privileged: true },
				}) as never,
		);
		const risky = await list();
		expect(risky.warning).toBe(
			"This container can reach the host (it runs privileged)",
		);
		expect(risky.app).toBe("hostTerminal");
	});

	test("a percent-encoded first segment does not get past the check (the router decodes it, so the policy judges the matched route)", async () => {
		const t = await setup(["home", "terminal", "machines", "notes"]);
		const port = await listening(t);
		const created = await t.call("terminal.sessions.create", {
			target: "host",
		});
		const id = created.json().result.data.id as string;
		t.from(TAILSCALE);
		expect(await upgrade(port, `/%77s/terminal/${id}`, t.cookie)).toBe(403);
		expect(await upgrade(port, `/ws/%74erminal/${id}`, t.cookie)).toBe(403);
		const raised = structuredClone(BASE);
		raised.levels.hostTerminal.tailscale = "full";
		writePolicy(t.db, raised, "owner", T0);
		expect(await upgrade(port, `/%77s/terminal/${id}`, t.cookie)).toBe("open");
		t.from(INTERNET);
		expect(await upgrade(port, "/%77s/console/vm", t.cookie)).toBe(403);
		expect(await upgrade(port, "/%77s/notes/abc", t.cookie)).toBe(403);
	});

	test("the console socket from the Internet is a 403", async () => {
		const t = await setup(["home", "machines"]);
		const port = await listening(t);
		t.from(INTERNET);
		expect(await upgrade(port, "/ws/console/vm", t.cookie)).toBe(403);
	});

	test("a /ws path nothing answers stays a 404 (the map test guards the routes that exist)", async () => {
		const t = await setup();
		const port = await listening(t);
		expect(await upgrade(port, "/ws/brand-new/1", t.cookie)).toBe(404);
	});
});

describe("HTTP routes", () => {
	const put = (t: Awaited<ReturnType<typeof setup>>, url: string) =>
		t.app.inject({
			method: "PUT",
			url,
			headers: { origin: ORIGIN, cookie: t.cookie, "x-neo-csrf": t.csrf },
			payload: "x",
		});
	const get = (t: Awaited<ReturnType<typeof setup>>, url: string) =>
		t.app.inject({ method: "GET", url, headers: { cookie: t.cookie } });

	test("from the Internet (files view only) a download is a view, an upload is a change", async () => {
		const t = await setup(["home", "terminal"]);
		t.from(INTERNET);
		const download = await get(t, "/api/files/download?path=/etc/hostname");
		expect(download.body).not.toMatch(/view only|not available/);
		const upload = await put(t, "/api/files/upload?dir=/tmp&name=x");
		expect(upload.statusCode).toBe(403);
		expect(upload.json().error).toBe(
			"Files is view only from the Internet. Changes need your LAN.",
		);
		const raised = structuredClone(BASE);
		raised.levels.files.internet = "full";
		writePolicy(t.db, raised, "owner", T0);
		const after = await put(t, "/api/files/upload?dir=/tmp&name=x");
		expect(after.body).not.toMatch(/view only|not available/);
	});

	test("a hidden app's routes are 403 whatever the method", async () => {
		const t = await setup(["home", "terminal", "docker", "machines", "notes"]);
		t.from(INTERNET);
		for (const url of [
			"/api/docker/volume-file?x=1",
			"/api/machines/vm-1/screenshot.png",
			"/api/notes/files/abc",
			"/download/export/a.qcow2",
		]) {
			const res = await get(t, url);
			expect(res.statusCode, url).toBe(403);
			expect(res.json().error, url).toMatch(
				/is not available from the Internet\.$/,
			);
		}
	});

	test("a percent-encoded first segment is judged as the route it reaches", async () => {
		const t = await setup(["home", "terminal", "docker", "machines", "notes"]);
		t.from(INTERNET);
		const upload = await put(t, "/%61pi/files/upload?dir=/tmp&name=x");
		expect(upload.statusCode).toBe(403);
		expect(upload.json().error).toBe(
			"Files is view only from the Internet. Changes need your LAN.",
		);
		for (const url of [
			"/%64ownload/export/x",
			"/%61pi/docker/volume-file",
			"/%61pi/machines/vm-1/screenshot.png",
			"/api/%64ocker/volume-file",
		]) {
			const res = await get(t, url);
			expect(res.statusCode, url).toBe(403);
			expect(res.json().error, url).toMatch(/not available from the Internet/);
		}
		for (const url of ["/%75pload/iso/u1", "/%75pload/neo-update/u1"]) {
			const res = await put(t, url);
			expect(res.statusCode, url).toBe(403);
		}
	});

	test("a path under /api that is not mapped is refused, a missing one stays a 404", async () => {
		const t = await setup();
		expect((await get(t, "/api/brand-new")).statusCode).toBe(404);
	});

	test("the open routes work from the Internet", async () => {
		const t = await setup();
		t.from(INTERNET);
		expect((await get(t, "/healthz")).statusCode).toBe(200);
	});

	test("a request without a session is refused by the policy where it is hidden, not let through", async () => {
		const t = await setup();
		t.from(INTERNET);
		const res = await t.app.inject({
			method: "GET",
			url: "/api/docker/volume-file",
		});
		expect(res.statusCode).toBe(403);
	});
});

describe("API tokens and the Assistant are judged by the policy of the network", () => {
	test("a token session on Tailscale acts as the policy says: host terminal view only means no create", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const key = randomBytes(32);
		const clock = { now: T0 };
		const auth = createAuth(db, { now: () => clock.now, dataKey: key });
		await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
		writePolicy(db, BASE, "owner", T0);
		const login = await signIn(auth, PASSWORD, LAN, "t", false);
		if (!("session" in login)) throw new Error("session expected");
		const { createCsrf } = await import("./csrf.js");
		const { createAccessService } = await import("./access/service.js");
		const access = createAccessService({ db, clock: () => clock.now });
		const csrf = createCsrf(db, T0);
		const base = {
			deps: {
				db,
				auth,
				host: createHost({ NEO_HOST: "mock" }),
				clock: () => clock.now,
				config: {
					origins: [],
					features: ["terminal"],
					version: "1",
					cookieSecure: "false",
				},
			},
			csrf,
			metrics: {},
			terminal: {},
			services: {
				access,
				apiTokens: { isActive: () => true, get: () => undefined },
			},
			session: login.session,
			ip: TAILSCALE,
			network: "tailscale",
			peer: "127.0.0.1",
			policy: { transportMode: () => "interim" },
			refusal: () => {},
			consoleRefusal: () => {},
		} as unknown as Context;
		const ctx = tokenContext(base, { id: "t1", name: "claude" });
		await expect(
			appRouter.createCaller(ctx).terminal.sessions.create({ target: "host" }),
		).rejects.toThrow(
			"Host terminal is view only from Tailscale. Changes need your LAN.",
		);
	});

	test("a run of the Assistant that started on Tailscale cannot deploy a stack (docker is view there)", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const clock = { now: T0 };
		const auth = createAuth(db, { now: () => clock.now });
		await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
		const login = await signIn(auth, PASSWORD, LAN, "t", false);
		if (!("session" in login)) throw new Error("session expected");
		const { createCsrf } = await import("./csrf.js");
		const csrf = createCsrf(db, T0);
		const ctx = {
			deps: {
				db,
				auth,
				clock: () => clock.now,
				config: {
					origins: [],
					features: ["docker"],
					version: "1",
					cookieSecure: "false",
				},
			},
			csrf,
			services: {},
			session: login.session,
			csrfHeader: csrf.token(login.session.id),
			ip: TAILSCALE,
			network: "tailscale",
			assistant: { chatId: "c1" },
		} as unknown as Context;
		await expect(
			appRouter.createCaller(ctx).stacks.deploy({
				name: "web",
				opId: "11111111-1111-4111-8111-111111111111",
				acknowledge: [],
			}),
		).rejects.toThrow("Docker is view only from Tailscale.");
	});
});

describe("a stored policy changes what is allowed at once", () => {
	test("lowering Docker on the LAN to view blocks its changes from the LAN too", async () => {
		const t = await setup();
		const p: Policy = structuredClone(BASE);
		p.levels.docker.lan = "view";
		writePolicy(t.db, p, "owner", T0);
		const deploy = await t.call("stacks.deploy", { name: "web" });
		expect(messageOf(deploy)).toBe(
			"Docker is view only from your LAN. Changes need your LAN.",
		);
	});

	test("an invalid stored value reads as the preset", async () => {
		const t = await setup();
		const { setting } = await import("./db/schema.js");
		t.db.delete(setting).where(eq(setting.key, "access.policy")).run();
		t.db
			.insert(setting)
			.values({ key: "access.policy", value: { nonsense: true }, updatedAt: 1 })
			.run();
		t.from(TAILSCALE);
		const res = await t.call("stacks.deploy", { name: "web" });
		expect(messageOf(res)).toBe(
			"Docker is view only from Tailscale. Changes need your LAN.",
		);
	});
});

describe("the mock host's forced network (e2e only)", () => {
	const HEADER = "x-neo-mock-network";
	/** `own`: the cookie is the one of the network the header names (the mock host puts the session there), else the current one. */
	const mine = async (
		t: Awaited<ReturnType<typeof setup>>,
		value?: string,
		own = false,
	): Promise<string> =>
		(
			await t.app.inject({
				method: "GET",
				url: "/trpc/access.mine",
				headers: {
					cookie:
						own && (value === "tailscale" || value === "internet")
							? t.sessionOnNetwork(value).cookie
							: t.cookie,
					...(value === undefined ? {} : { [HEADER]: value }),
				},
			})
		).json().result.data.network;

	test("the real server ignores the header: the network stays the one of the peer", async () => {
		const t = await setup();
		for (const value of ["tailscale", "internet", "lan"]) {
			expect(await mine(t, value)).toBe("lan");
		}
		t.from(TAILSCALE);
		expect(await mine(t, "lan")).toBe("tailscale");
		// A change from Tailscale is refused whatever the header claims.
		const deploy = await t.app.inject({
			method: "POST",
			url: "/trpc/stacks.deploy",
			headers: {
				origin: ORIGIN,
				cookie: t.cookie,
				"x-neo-csrf": t.csrf,
				"content-type": "application/json",
				[HEADER]: "lan",
			},
			payload: JSON.stringify({ name: "web" }),
		});
		expect(deploy.statusCode).toBe(403);
	});

	test("the mock host takes it for a procedure and for a route", async () => {
		const t = await setup(["home", "terminal", "docker"], {
			mockNetworkHeader: true,
		});
		expect(await mine(t)).toBe("lan");
		// A session belongs to its network: the forced one takes the session of that network.
		expect(await mine(t, "tailscale", true)).toBe("tailscale");
		expect(await mine(t, "internet", true)).toBe("internet");
		// Anything but the three networks is no network: the peer decides.
		for (const value of ["", "Tailscale", "wan", "tailscale,lan"])
			expect(await mine(t, value, true)).toBe("lan");
		// The route hook sees the same network: Files is view only on the Internet.
		const internet = t.sessionOnNetwork("internet");
		const upload = await t.app.inject({
			method: "PUT",
			url: "/api/files/upload?dir=/tmp&name=x",
			headers: {
				origin: ORIGIN,
				cookie: internet.cookie,
				"x-neo-csrf": internet.csrf,
				[HEADER]: "internet",
			},
			payload: "x",
		});
		expect(upload.statusCode).toBe(403);
		expect(upload.json().error).toBe(
			"Files is view only from the Internet. Changes need your LAN.",
		);
	});
});
