import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createMockTerminal } from "@neo/host";
import type { Machine, TerminalSession } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { TerminalTargets } from "../terminal/targets.js";
import { MachineFiles } from "./machines.js";
import { enrolMockMachines, mockMachineFiles } from "./mock.js";

// what would start a real ssh, stood in for: a mock machine's address may be a real device's
const realSsh = vi.hoisted(() => ({ enrol: vi.fn(), install: vi.fn() }));
vi.mock("../vault/enrol.js", async (original) => ({
	...(await original<typeof import("../vault/enrol.js")>()),
	enrolVm: realSsh.enrol,
}));
vi.mock("../vault/install-tmux.js", async (original) => ({
	...(await original<typeof import("../vault/install-tmux.js")>()),
	installTmux: realSsh.install,
}));

const DEV = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01";
const MEDIA = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0b01";
const listed = [
	{ id: DEV, name: "dev-debian-01" },
	{ id: MEDIA, name: "media-server" },
] as Machine[];
const session = (id: string, target: string) =>
	({ id, target, state: "running" }) as TerminalSession;
const sessions = new Map([
	["devsession", session("devsession", "dev-debian-01")],
	["mediasessn", session("mediasessn", "media-server")],
]);

let root = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-mock-machines-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const machinesOf = (stand: boolean) => {
	const driver = createMockTerminal();
	const spawn = vi.spyOn(driver as Required<typeof driver>, "spawnRemote");
	const files = new MachineFiles({
		host: () => undefined,
		registry: { get: (id) => sessions.get(id) },
		driver: () => driver,
		vmsEnabled: () => true,
		machines: () => listed,
		...(stand ? { build: mockMachineFiles(root) } : {}),
	});
	return { files, spawn };
};
const serve = (files: MachineFiles, id: string) =>
	files.forCall({ session: id }, { mutating: false, allow: () => {} });

describe("the files of the mock host's machines", () => {
	test("list and delete touch only the machine's own folder; nothing is run on this computer", async () => {
		const t = machinesOf(true);
		const dev = serve(t.files, "devsession");
		expect((await dev.home()).home).toBe("/home/user");
		const names = (await dev.list("/home/user")).entries.map((e) => e.name);
		expect(names).toContain("README.md");
		// a path of this computer is a path inside the machine's folder
		expect((await dev.list("/etc")).entries.map((e) => e.name).sort()).toEqual([
			"group",
			"hostname",
			"hosts",
			"passwd",
		]);
		expect(readFileSync(join(root, DEV, "etc", "hostname"), "utf8")).toBe(
			"dev-debian-01\n",
		);
		await dev.remove("/home/user/notes", true);
		expect(existsSync(join(root, DEV, "home", "user", "notes"))).toBe(false);
		expect(existsSync(join(root, DEV, "home", "user", "README.md"))).toBe(true);
		expect(t.spawn).not.toHaveBeenCalled();
	});

	test("one machine answers that Node.js is missing", async () => {
		const t = machinesOf(true);
		const media = serve(t.files, "mediasessn");
		await expect(media.list("/")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Node.js is not installed"),
		});
		expect(t.spawn).not.toHaveBeenCalled();
	});

	test("without the stand-in a machine's files are unavailable, and nothing is run on this computer", () => {
		const t = machinesOf(false);
		expect(() => serve(t.files, "devsession")).toThrow(
			"not available on the mock host",
		);
		expect(t.spawn).not.toHaveBeenCalled();
	});

	test("NEO_MOCK_MACHINES gives two machines of the seed terminal access", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		enrolMockMachines(db, 1);
		const targets = new TerminalTargets({ db, machines: () => listed });
		for (const id of [DEV, MEDIA])
			expect(targets.enrolmentOf({ id })?.user).toBe("user");
		expect(targets.enrolledUnder("dev-debian-01")).toBe(DEV);
		expect(targets.enrolledUnder("nobody")).toBeUndefined();
		db.$client.close();
	});
});

/** The real app on the mock host, signed in; `stand` gives it the stand-in for the machines' files, as `main` does. */
async function panel(
	stand: boolean,
	prepare?: (host: ReturnType<typeof createHost>) => void,
) {
	const db = openDb(":memory:");
	runMigrations(db);
	enrolMockMachines(db, 1);
	const auth = createAuth(db, { now: () => Date.now() });
	const host = createHost({ NEO_HOST: "mock" });
	prepare?.(host);
	const spawn = vi.spyOn(
		host.terminal as Required<typeof host.terminal>,
		"spawnRemote",
	);
	const origin = "https://neo.test";
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => Date.now(),
		dataKey: Buffer.alloc(32, 1),
		config: {
			origins: [origin],
			features: ["home", "machines", "terminal", "terminal.vms"],
			version: "1",
			cookieSecure: "false",
		},
		...(stand ? { machineFilesBuild: mockMachineFiles(root) } : {}),
	});
	const password = "correct horse battery";
	await auth.setupWithToken(issueSetupToken(db, Date.now()), password);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password }),
	});
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	await app.ready();
	const query = async (path: string, input: object) =>
		(
			await app.inject({
				method: "GET",
				url: `/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`,
				headers: { cookie },
			})
		).json();
	const csrf = login.json().result.data.csrfToken as string;
	const mutate = (path: string, input: object, from = origin) =>
		app.inject({
			method: "POST",
			url: `/trpc/${path}`,
			headers: {
				origin: from,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/json",
			},
			payload: JSON.stringify(input),
		});
	const close = async () => {
		await app.close();
		db.$client.close();
	};
	const upload = async (search: string) =>
		app.inject({
			method: "PUT",
			url: `/api/files/upload?${search}`,
			headers: {
				origin,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/octet-stream",
			},
			payload: "text",
		});
	return { query, mutate, upload, spawn, close };
}

describe("the panel on the mock host", () => {
	test("a machine is opened by its name and then its UUID, on a folder of its own", async () => {
		const t = await panel(true);
		const stateOf = async (name: string) =>
			(await t.query("files.machine", { name })).result.data.state;
		expect(
			(await t.query("files.machine", { name: "dev-debian-01" })).result.data,
		).toMatchObject({ id: DEV, user: "user", state: "ready" });
		expect(await stateOf("win11-desktop")).toBe("setup");
		expect(await stateOf("haos")).toBe("off");
		const list = await t.query("files.list", {
			path: "/home/user",
			machine: DEV,
		});
		expect(
			list.result.data.entries.map((e: { name: string }) => e.name),
		).toContain("README.md");
		expect(t.spawn).not.toHaveBeenCalled();
		await t.close();
	});

	test("no ssh is started for a mock machine: neither setting up access nor installing tmux", async () => {
		const t = await panel(true);
		for (const [path, input] of [
			[
				"machines.terminal.installTmux",
				{ name: "dev-debian-01", password: "x" },
			],
			[
				"machines.terminal.enroll",
				{ name: "win11-desktop", user: "user", password: "x" },
			],
		] as const) {
			const answer = (await t.mutate(path, input)).json();
			expect(answer.error.message, path).toContain("mock host");
		}
		expect(realSsh.install).not.toHaveBeenCalled();
		expect(realSsh.enrol).not.toHaveBeenCalled();
		await t.close();
	});

	test("a change by UUID from another origin is refused", async () => {
		const t = await panel(true);
		const made = { path: "/home/user/new.txt", kind: "file", machine: DEV };
		const foreign = await t.mutate(
			"files.create",
			made,
			"https://elsewhere.example.com",
		);
		expect(foreign.statusCode).toBe(403);
		expect(existsSync(join(root, DEV, "home", "user", "new.txt"))).toBe(false);
		expect((await t.mutate("files.create", made)).statusCode).toBe(200);
		expect(existsSync(join(root, DEV, "home", "user", "new.txt"))).toBe(true);
		await t.close();
	});

	test("without the stand-in a machine's files are unavailable, and nothing is run on this computer", async () => {
		const t = await panel(false);
		// neod's own refusal, said so: the page does not mark the machine as silent for it
		for (const answer of [
			await t.query("files.machine", { name: "dev-debian-01" }),
			await t.query("files.list", { path: "/", machine: DEV }),
		])
			expect(answer.error.data).toMatchObject({
				neoCode: "UNAVAILABLE",
				neodOwn: true,
			});
		const upload = await t.upload(
			`dir=%2Fhome%2Fuser&name=a.txt&overwrite=0&machine=${DEV}`,
		);
		expect(upload.json()).toMatchObject({ code: "NEOD" });
		expect(t.spawn).not.toHaveBeenCalled();
		await t.close();
	});

	test("a terminal session of a machine that was renamed since its access was set up reaches that machine", async () => {
		// renamed outside neod (virsh domrename): the list has the new name, the session and the access the old one
		const t = await panel(true, (host) => {
			const list = host.vm.list.bind(host.vm);
			vi.spyOn(host.vm, "list").mockImplementation(async () =>
				(await list()).map((m) =>
					m.id === DEV ? { ...m, name: "dev-renamed" } : m,
				),
			);
			// the mock's terminal lists no machine and would run a shell on this computer: neither is looked at here
			vi.spyOn(
				host.terminal as Required<typeof host.terminal>,
				"targets",
			).mockResolvedValue([
				{
					id: "dev-debian-01",
					label: "dev-debian-01",
					kind: "vm",
					state: "available",
				},
			]);
			vi.spyOn(host.terminal, "ensure").mockResolvedValue();
		});
		const opened = (
			await t.mutate("terminal.sessions.create", { target: "dev-debian-01" })
		).json();
		expect(opened.error).toBeUndefined();
		const session = opened.result.data.id;
		await vi.waitFor(async () =>
			expect(
				(await t.query("files.machine", { name: "dev-renamed" })).result?.data,
			).toMatchObject({ id: DEV }),
		);
		const home = await t.query("files.home", { session });
		expect(home.result.data.home).toBe("/home/user");
		const byUuid = await t.query("files.home", { machine: DEV });
		expect(byUuid.result.data).toEqual(home.result.data);
		await t.close();
	});
});
