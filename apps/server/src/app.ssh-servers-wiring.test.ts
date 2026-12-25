import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { everything, formsOf } from "./ssh-servers/test-support.js";

// The saved ssh servers inside the real app on the mock host: added over HTTP, listed as terminal targets, a session on one,
// what is refused for them elsewhere, and no password or private key anywhere that leaves the server.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const PLANTED = "mock-password";
const T0 = Date.now();

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[] = ["terminal", "terminal.servers", "vscode"],
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => Date.now() });
	const host = createHost({ NEO_HOST: "mock" });
	const opened: string[] = [];
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => Date.now(),
		dataKey: Buffer.alloc(32, 1),
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		for (const id of opened) await host.terminal.kill(id);
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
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
	/** Everything the panel was answered. */
	const answers: string[] = [];
	const query = async (path: string, input?: unknown) => {
		const res = await app.inject({
			method: "GET",
			url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
			headers: { cookie },
		});
		answers.push(res.body);
		return res;
	};
	const mutate = async (path: string, input?: unknown, critical = false) => {
		if (critical) {
			const session = auth.validate(cookie, "lan");
			if (!session) throw new Error("no session");
			await auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
		}
		const res = await app.inject({
			method: "POST",
			url: `/trpc/${path}`,
			headers: {
				origin: ORIGIN,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/json",
			},
			payload: JSON.stringify(input ?? {}),
		});
		answers.push(res.body);
		return res;
	};
	await app.ready();

	const add = async (address: string, name: string, password = PLANTED) => {
		const at = { address, port: 22, user: "user" };
		const probe = await mutate("sshServers.probe", at);
		return mutate(
			"sshServers.add",
			{
				...at,
				name,
				trustedFingerprint: probe.json().result.data.hostKey.fingerprint,
				signIn: { kind: "password", password },
			},
			true,
		);
	};
	const added = async (address: string, name: string) => {
		const res = await add(address, name);
		expect(res.statusCode, res.body).toBe(200);
		return res.json().result.data.id as string;
	};
	const open = async (target: string) => {
		const res = await mutate("terminal.sessions.create", { target });
		if (res.statusCode === 200) opened.push(res.json().result.data.id);
		return res;
	};
	const targets = async () =>
		(
			(await query("terminal.targets.list")).json().result.data as {
				id: string;
				kind: string;
			}[]
		).filter((t) => t.kind === "server");
	return { app, db, host, query, mutate, add, added, open, targets, answers };
}

const messageOf = (res: { json(): { error?: { message: string } } }) =>
	res.json().error?.message;

describe("saved servers in the app on the mock host", () => {
	test("a server is added, listed as a target and holds a session; nothing that leaves says the password", async () => {
		const t = await setup();
		expect(await t.targets()).toEqual([]);
		const id = await t.added("192.168.1.50", "web-02");
		expect(await t.targets()).toEqual([
			expect.objectContaining({ id, label: "web-02", state: "available" }),
		]);
		const created = await t.open(id);
		expect(created.statusCode, created.body).toBe(200);
		const session = created.json().result.data.id as string;
		const history = await t.query("terminal.history", {
			id: session,
			lines: 100,
		});
		expect(history.json().result.data.text).toContain(
			"mock server web-02 (192.168.1.50): a local shell stands in for it",
		);
		await t.query("sshServers.list");
		await t.query("sshServers.get", { id });
		await t.mutate("sshServers.test", { id });
		await t.mutate("sshServers.retryPassword", { id }, true);
		await t.mutate("sshServers.setPassword", { id, password: PLANTED }, true);
		await t.mutate("sshServers.update", { id, colour: "red" });
		await t.mutate("terminal.sessions.kill", { id: session });

		const out = `${t.answers.join("\n")}\n${everything(t.db)}`;
		for (const form of formsOf(PLANTED)) expect(out).not.toContain(form);
		expect(out).not.toContain("PRIVATE KEY");
	});

	test("an input that is refused is not echoed with its password", async () => {
		const t = await setup();
		const res = await t.add("192.168.1.50", "web-02", `${PLANTED}\nmore`);
		expect(res.statusCode).toBe(400);
		expect(res.body).not.toContain(PLANTED);
	});

	test("an add or a remove without the password and code again is refused", async () => {
		const t = await setup();
		const at = { address: "192.168.1.50", port: 22, user: "user" };
		const res = await t.mutate("sshServers.add", {
			...at,
			name: "web-02",
			trustedFingerprint: `SHA256:${"a".repeat(43)}`,
			signIn: { kind: "password", password: PLANTED },
		});
		expect(res.statusCode).toBe(403);
		const id = await t.added("192.168.1.50", "web-02");
		expect(
			(await t.mutate("sshServers.remove", { id, removeKeyFromServer: false }))
				.statusCode,
		).toBe(403);
	});

	test("without terminal.servers no server is a target, and none takes a session", async () => {
		const t = await setup(["terminal"]);
		const id = await t.added("192.168.1.50", "web-02");
		expect(await t.targets()).toEqual([]);
		expect((await t.open(id)).statusCode).toBe(400);
	});

	test("without the terminal the calls say so", async () => {
		const t = await setup([]);
		const res = await t.query("sshServers.list");
		expect(messageOf(res)).toBe("The terminal is not enabled");
	});

	test("a server that asks for a one-time code after the password is not added", async () => {
		const t = await setup();
		const id = await t.added("192.168.1.50", "web-02");
		const otp = await t.add("192.168.1.54", "otp-01");
		expect(messageOf(otp)).toContain("asks for a one-time code");
		expect((await t.targets()).map((s) => s.id)).toEqual([id]);
	});

	test("files are the server's; the Claude view and plugin are refused for a session on one", async () => {
		const t = await setup();
		const id = await t.added("192.168.1.50", "web-02");
		const created = await t.open(id);
		const session = created.json().result.data.id as string;
		const device = "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c";

		// the whole way: the app, the server's own files over SFTP on the mock host, by session and by name
		const at = { path: "/home/user" };
		for (const where of [{ session }, { server: id }]) {
			const files = await t.query("files.list", { ...at, ...where });
			expect(files.statusCode, files.body).toBe(200);
			expect(
				files.json().result.data.entries.map((e: { name: string }) => e.name),
			).toContain("README.txt");
		}
		const home = await t.query("files.home", { server: id });
		expect(home.json().result.data).toMatchObject({
			machine: "web-02",
			capabilities: { zip: false, copy: false },
		});
		// VS Code takes a saved server's session like a machine's: a device that does not control it may not open
		const vscode = await t.mutate("vscode.open", {
			sessionId: session,
			device,
		});
		expect(messageOf(vscode)).toContain("This device only watches the session");
		const probe = await t.query("terminal.claude.probe", { id: session });
		expect(probe.json().result.data).toEqual({
			present: false,
			state: "none",
		});
		const thread = await t.query("terminal.claude.commands", { id: session });
		expect(messageOf(thread)).toBe(
			"Switch on “Claude Code” in the server's details to use the chat view.",
		);
		const plugin = await t.query("terminal.claude.plugin.status", {
			target: id,
		});
		expect(messageOf(plugin)).toBe(
			"The Claude Code plugin is not for saved servers.",
		);
		await t.mutate("terminal.sessions.kill", { id: session });
	});

	test("VS Code: off until its switch, which is confirmed; then the key line allows the forward, and off again", async () => {
		const t = await setup();
		const at = { address: "192.168.1.50", port: 22, user: "user" };
		const probe = await t.mutate("sshServers.probe", at);
		const added = await t.mutate(
			"sshServers.add",
			{
				...at,
				name: "web-02",
				trustedFingerprint: probe.json().result.data.hostKey.fingerprint,
				signIn: { kind: "key", key: { source: "own" } },
			},
			true,
		);
		const id = added.json().result.data.id as string;
		await t.mutate("sshServers.installKey", { id, password: PLANTED }, true);
		const created = await t.open(id);
		const session = created.json().result.data.id as string;
		const reason = async () =>
			(await t.query("vscode.status", { sessionId: session })).json().result
				.data.inNeo.reason as string;
		const line = async () =>
			(await t.query("sshServers.get", { id })).json().result.data.signIn
				.publicLine as string;
		expect(await reason()).toBe(
			"VS Code is off for web-02. Switch it on under Servers › web-02 › VS Code.",
		);
		expect(await line()).toMatch(/^restrict,pty ssh-ed25519 /);
		expect((await t.mutate("sshServers.vscodeOn", { id })).statusCode).toBe(
			403,
		);

		const on = await t.mutate("sshServers.vscodeOn", { id }, true);
		expect(on.json().result.data, on.body).toEqual({
			on: true,
			left: false,
			note: null,
		});
		expect(await line()).toMatch(/^restrict,pty,port-forwarding ssh-ed25519 /);
		// the switch is on; what is missing now is the gateway, as for a machine
		expect(await reason()).toContain("needs the Desktop view and the gateway");

		const off = await t.mutate("sshServers.vscodeOff", { id }, true);
		expect(off.json().result.data, off.body).toEqual({
			on: false,
			left: false,
			note: null,
		});
		expect(await line()).toMatch(/^restrict,pty ssh-ed25519 /);
		await t.mutate("terminal.sessions.kill", { id: session });
	});

	test("a jump host that moves: what was held open for the servers behind it ends too, and nothing else", async () => {
		const t = await setup();
		const jump = await t.added("192.168.1.50", "bastion");
		const at = {
			address: "192.168.1.51",
			port: 22,
			user: "user",
			jumpId: jump,
		};
		const probe = await t.mutate("sshServers.probe", at);
		const added = await t.mutate(
			"sshServers.add",
			{
				...at,
				name: "web-02",
				trustedFingerprint: probe.json().result.data.hostKey.fingerprint,
				signIn: { kind: "password", password: PLANTED },
			},
			true,
		);
		const behind = added.json().result.data.id as string;
		const reset = vi.spyOn(t.host.terminal, "resetServer");
		await t.mutate("sshServers.update", { id: jump, colour: "red" }, true);
		expect(reset).not.toHaveBeenCalled();
		const moved = await t.mutate(
			"sshServers.update",
			{ id: jump, address: "192.168.1.52" },
			true,
		);
		expect(moved.statusCode, moved.body).toBe(200);
		expect(reset.mock.calls.map((c) => c[0])).toContain(behind);
	});

	test("VS Code of a saved server needs the feature, and terminal.servers", async () => {
		const t = await setup(["terminal", "terminal.servers"]);
		const id = await t.added("192.168.1.50", "web-02");
		expect(messageOf(await t.query("sshServers.vscode", { id }))).toBe(
			"VS Code is not available for saved servers on this host",
		);
	});
});
