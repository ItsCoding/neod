import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Machine, NeoError, TerminalSession } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	createFakeVm,
	type FakeVm,
} from "../../../../tests/fakes/fake-vm-ssh.js";
import { lanOf } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import type { PanelPolicy } from "../panel-policy.js";
import { createLocalExecutor } from "./executor.js";
import { MachineFiles, MachineFilesRefusal } from "./machines.js";
import { registerFilesRoutes } from "./routes.js";
import { FilesService } from "./service.js";

const CONTROLLER = "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c";
const WATCHER = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const ORIGIN = "https://neo.example.test";
const TOKEN = "csrf-ok";
const COOKIE = "neo_session=ok";

const VM_SESSION = "vmsession1";
const HOST_SESSION = "hostsess01";
const ENDED_SESSION = "endedsess1";
const OTHER_VM_SESSION = "vmsession2";

const session = (
	id: string,
	target: string,
	over: Partial<TerminalSession> = {},
): TerminalSession => ({
	id,
	name: id,
	target,
	user: "u",
	cwd: "/",
	createdAt: 1,
	lastActivityAt: 1,
	paneCommand: null,
	scrollbackLines: 5000,
	state: "running",
	controller: {
		device: { id: CONTROLLER, label: "Desktop", kind: "desktop" },
		attachedAt: 1,
		lastSeenAt: 1,
	},
	mirrors: [
		{
			device: { id: WATCHER, label: "Phone", kind: "phone" },
			attachedAt: 1,
			lastSeenAt: 1,
		},
	],
	...over,
});

const sessions = new Map<string, TerminalSession>();
let dir = "";
let hostRoot = "";
let vm: FakeVm;
let vmsOn = true;
let machines: MachineFiles;
let hostService: FilesService;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-machine-files-"));
	hostRoot = mkdtempSync(join(tmpdir(), "neo-host-files-"));
	vmsOn = true;
	vm = createFakeVm();
	sessions.clear();
	sessions.set(VM_SESSION, session(VM_SESSION, "vm1"));
	sessions.set(OTHER_VM_SESSION, session(OTHER_VM_SESSION, "vm2"));
	sessions.set(HOST_SESSION, session(HOST_SESSION, "host"));
	sessions.set(
		ENDED_SESSION,
		session(ENDED_SESSION, "vm1", { state: "ended" }),
	);
	hostService = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root: hostRoot, user: "tester" }),
	});
	machines = new MachineFiles({
		host: () => hostService,
		registry: { get: (id) => sessions.get(id) },
		driver: () => vm.driver,
		vmsEnabled: () => vmsOn,
		maxUploadBytes: 4096,
	});
});
afterEach(() => {
	vm.dropAll();
	rmSync(dir, { recursive: true, force: true });
	rmSync(hostRoot, { recursive: true, force: true });
});

describe("which service answers", () => {
	test("a call without a session is the host's, as it always was", () => {
		expect(machines.forCall({}, { mutating: true })).toBe(hostService);
		expect(machines.forCall({ device: WATCHER }, { mutating: false })).toBe(
			hostService,
		);
	});

	test("a session on the host is the host's too, whoever asks", () => {
		expect(
			machines.forCall(
				{ session: HOST_SESSION, device: WATCHER },
				{ mutating: true },
			),
		).toBe(hostService);
	});

	test("a session on a machine is that machine's own service, kept per machine", () => {
		const a = machines.forCall({ session: VM_SESSION }, { mutating: false });
		const b = machines.forCall(
			{ session: VM_SESSION, device: CONTROLLER },
			{ mutating: true },
		);
		const other = machines.forCall(
			{ session: OTHER_VM_SESSION },
			{ mutating: false },
		);
		expect(a).toBe(b);
		expect(a).not.toBe(hostService);
		expect(a.machine).toBe("vm1");
		expect(other.machine).toBe("vm2");
		expect(other).not.toBe(a);
		expect(a.maxUploadBytes).toBe(4096);
	});

	test("the machine comes from the session alone", async () => {
		const service = machines.forCall(
			{ session: VM_SESSION },
			{ mutating: false },
		);
		mkdirSync(join(dir, "d"));
		await service.list(join(dir, "d"));
		// every command the fake saw was for the machine of the session
		expect(vm.calls.length).toBeGreaterThan(0);
		expect(new Set(vm.calls.map((c) => c[0]))).toEqual(new Set(["vm1"]));
	});

	test("the host and a machine say they can do everything", async () => {
		const everything = {
			zip: true,
			extract: true,
			copy: true,
			search: true,
			folderSize: true,
		};
		for (const where of [{}, { session: VM_SESSION }]) {
			const service = machines.forCall(where, { mutating: false });
			expect((await service.home()).capabilities).toEqual(everything);
		}
	});

	test("an unknown session is not found, an ended one is a conflict", () => {
		const unknown = () =>
			machines.forCall({ session: "nosuchsess" }, { mutating: false });
		expect(unknown).toThrow(MachineFilesRefusal);
		try {
			unknown();
		} catch (error) {
			expect((error as MachineFilesRefusal).status).toBe(404);
			expect((error as NeoError).code).toBe("NOT_FOUND");
		}
		expect(() =>
			machines.forCall({ session: ENDED_SESSION }, { mutating: false }),
		).toThrow("ended");
	});

	test("a machine is served only with terminal.vms on", () => {
		vmsOn = false;
		try {
			machines.forCall({ session: VM_SESSION }, { mutating: false });
			expect.unreachable();
		} catch (error) {
			expect((error as MachineFilesRefusal).status).toBe(501);
			expect((error as NeoError).message).toContain("terminal.vms");
		}
		// the host's sessions never needed it
		expect(
			machines.forCall({ session: HOST_SESSION }, { mutating: true }),
		).toBe(hostService);
		expect(vm.started).toBe(0);
	});

	test("where no saved servers are served, a session on one opens nothing and is not answered from elsewhere", () => {
		const id = "srvsession";
		sessions.set(id, session(id, "srv-0a1b2c3d"));
		for (const mutating of [false, true])
			expect(() =>
				machines.forCall({ session: id, device: CONTROLLER }, { mutating }),
			).toThrow("Files on saved servers are not available here yet.");
		expect(vm.started).toBe(0);
	});

	test("reading is for any device, changing is for the controller only", () => {
		const read = (device?: string) =>
			machines.forCall({ session: VM_SESSION, device }, { mutating: false });
		const change = (device?: string) =>
			machines.forCall({ session: VM_SESSION, device }, { mutating: true });
		expect(() => read(undefined)).not.toThrow();
		expect(() => read(WATCHER)).not.toThrow();
		expect(() => change(CONTROLLER)).not.toThrow();
		for (const device of [
			WATCHER,
			undefined,
			"ffffffff-ffff-4fff-8fff-ffffffffffff",
		]) {
			try {
				change(device);
				expect.unreachable();
			} catch (error) {
				expect((error as MachineFilesRefusal).status).toBe(403);
				expect((error as NeoError).code).toBe("FORBIDDEN");
			}
		}
		// a session nobody controls cannot be changed either
		sessions.set(VM_SESSION, session(VM_SESSION, "vm1", { controller: null }));
		expect(() => change(CONTROLLER)).toThrow(MachineFilesRefusal);
	});

	test("the host service is missing: a call about the host says so, a call about a machine is still served", () => {
		const bare = new MachineFiles({
			host: () => undefined,
			registry: { get: (id) => sessions.get(id) },
			driver: () => vm.driver,
			vmsEnabled: () => true,
		});
		expect(() => bare.forCall({}, { mutating: false })).toThrow(
			"Files are not available",
		);
		expect(
			bare.forCall({ session: VM_SESSION }, { mutating: false }).machine,
		).toBe("vm1");
	});

	test("the test seam builds the service once per machine", () => {
		const build = vi.fn(({ name }: { id: string; name: string }) => ({
			service: new FilesService({
				user: name,
				machine: name,
				maxUploadBytes: 1,
				executor: createLocalExecutor({ root: dir }),
			}),
			probe: async () => ({ ok: true as const, version: "v22", path: "/n" }),
		}));
		const seamed = new MachineFiles({
			host: () => hostService,
			registry: { get: (id) => sessions.get(id) },
			driver: () => vm.driver,
			vmsEnabled: () => true,
			machines: () =>
				[
					{ id: "11111111-1111-4111-8111-111111111111", name: "vm1" },
					{ id: "22222222-2222-4222-8222-222222222222", name: "vm2" },
				] as Machine[],
			build,
		});
		seamed.forCall({ session: VM_SESSION }, { mutating: false });
		seamed.forCall({ session: VM_SESSION }, { mutating: false });
		seamed.forCall({ session: OTHER_VM_SESSION }, { mutating: false });
		expect(build.mock.calls.map((c) => c[0].name)).toEqual(["vm1", "vm2"]);
	});
});

describe("the HTTP routes with a session", () => {
	let app: FastifyInstance;
	let db: ReturnType<typeof openDb>;
	let peer = "127.0.0.1";
	const refusal = vi.fn();
	const auth = {
		validate: (cookie: string) =>
			cookie.includes("neo_session=ok")
				? { id: "s1", ownerId: "owner1" }
				: null,
		isActive: () => true,
	} as unknown as Auth;
	const csrf = {
		token: () => TOKEN,
		valid: (_id: string, header: string | undefined) => header === TOKEN,
	} as Csrf;
	const policy = {
		allowedOrigins: () => [ORIGIN],
		hostAllowed: () => true,
		transportMode: () => "interim",
		clientIp: () => "9.9.9.9",
	} as PanelPolicy;

	beforeEach(async () => {
		peer = "127.0.0.1";
		db = openDb(":memory:");
		runMigrations(db);
		app = Fastify();
		registerFilesRoutes(
			app,
			{
				db,
				clock: () => 1_800_000_000_000,
				auth,
				networkOf: lanOf,
				csrf,
				policy,
				refusal,
				peerAddress: () => peer,
				service: () => hostService,
				machines,
				enabled: () => true,
			},
			4096,
		);
		await app.ready();
	});
	afterEach(async () => {
		await app.close();
	});

	const put = (
		query: string,
		body: Buffer | string,
		headers: Record<string, string> = {},
	) =>
		app.inject({
			method: "PUT",
			url: `/api/files/upload?${query}`,
			headers: {
				cookie: COOKIE,
				origin: ORIGIN,
				"x-neo-csrf": TOKEN,
				"content-type": "application/octet-stream",
				...headers,
			},
			payload: body,
		});
	const get = (
		query: string,
		headers: Record<string, string> = { origin: ORIGIN },
	) =>
		app.inject({
			method: "GET",
			url: `/api/files/download?${query}`,
			headers: { cookie: COOKIE, ...headers },
		});
	const q = (params: Record<string, string | undefined>) =>
		new URLSearchParams(
			Object.entries(params).filter(
				(entry): entry is [string, string] => entry[1] !== undefined,
			),
		).toString();
	const audits = () => db.select().from(audit).all();

	test("the controller uploads into the machine's file system; the audit says which machine", async () => {
		mkdirSync(join(dir, "in"));
		const res = await put(
			q({
				dir: join(dir, "in"),
				name: "hello.txt",
				session: VM_SESSION,
				device: CONTROLLER,
			}),
			"from the browser",
		);
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ ok: true, size: 16, name: "hello.txt" });
		expect(await readText(join(dir, "in", "hello.txt"))).toBe(
			"from the browser",
		);
		expect(audits()).toMatchObject([
			{
				action: "files.upload",
				target: `vm1:${join(dir, "in")}/hello.txt`,
				actor: "owner1",
			},
		]);
		// not in the host's file system
		expect(await hostList()).toEqual([]);
	});

	test("a device that only watches cannot upload, and nothing is sent to the machine", async () => {
		mkdirSync(join(dir, "in"));
		for (const device of [{ device: WATCHER }, {}]) {
			const res = await put(
				q({
					dir: join(dir, "in"),
					name: "x.txt",
					session: VM_SESSION,
					...device,
				}),
				"nope",
			);
			expect(res.statusCode).toBe(403);
			expect(res.json().error).toContain("take it over");
		}
		expect(vm.started).toBe(0);
		expect(audits()).toEqual([]);
	});

	test("an unknown or ended session, and a machine without terminal.vms", async () => {
		const query = (id: string) =>
			q({ dir: "/", name: "x", session: id, device: CONTROLLER });
		expect((await put(query("nosuchsess"), "x")).statusCode).toBe(404);
		expect((await put(query(ENDED_SESSION), "x")).statusCode).toBe(409);
		vmsOn = false;
		expect((await put(query(VM_SESSION), "x")).statusCode).toBe(501);
		expect(
			(await get(q({ path: "/etc/hostname", session: VM_SESSION }))).statusCode,
		).toBe(501);
		expect(vm.started).toBe(0);
	});

	test("a session id that is not a session id is a bad request", async () => {
		const res = await put(
			q({ dir: "/", name: "x", session: "../../etc", device: CONTROLLER }),
			"x",
		);
		expect(res.statusCode).toBe(400);
		const dl = await get(q({ path: "/x", session: "short" }));
		expect(dl.statusCode).toBe(400);
	});

	test("a device that only watches may download", async () => {
		writeFileSync(join(dir, "doc.txt"), "readable");
		const res = await get(
			q({ path: join(dir, "doc.txt"), session: VM_SESSION }),
		);
		expect(res.statusCode).toBe(200);
		expect(res.body).toBe("readable");
		expect(res.headers["content-disposition"]).toContain("doc.txt");
		expect(audits()).toMatchObject([
			{ action: "files.download", target: `vm1:${join(dir, "doc.txt")}` },
		]);
	});

	test("a device that only watches may preview; the audit says which machine", async () => {
		writeFileSync(join(dir, "pic.png"), "picture");
		const preview = (session: string) =>
			app.inject({
				method: "GET",
				url: `/api/files/preview?${q({ path: join(dir, "pic.png"), session })}`,
				headers: { cookie: COOKIE, origin: ORIGIN },
			});
		const res = await preview(VM_SESSION);
		expect(res.statusCode).toBe(200);
		expect(res.body).toBe("picture");
		expect(res.headers["content-type"]).toBe("image/png");
		expect(audits()).toMatchObject([
			{ action: "files.preview", target: `vm1:${join(dir, "pic.png")}` },
		]);
		expect((await preview("nosuchsess")).statusCode).toBe(404);
	});

	test("the machine cannot be chosen by the client", async () => {
		writeFileSync(join(dir, "doc.txt"), "readable");
		const res = await get(
			q({
				path: join(dir, "doc.txt"),
				session: VM_SESSION,
				target: "vm2",
				machine: "vm2",
				host: "10.0.0.9",
			}),
		);
		expect(res.statusCode).toBe(200);
		expect(new Set(vm.calls.map((c) => c[0]))).toEqual(new Set(["vm1"]));
	});

	test("a missing file and a machine without node are told properly", async () => {
		const missing = await get(
			q({ path: join(dir, "none"), session: VM_SESSION }),
		);
		expect(missing.statusCode).toBe(404);
		vm.options.node = "missing";
		// a second machine, so that the first one's remembered probe does not hide it
		const noNode = await get(
			q({ path: "/etc/hostname", session: OTHER_VM_SESSION }),
		);
		expect(noNode.statusCode).toBe(503);
		expect(noNode.json().error).toContain("Node.js is not installed in vm2");
	});

	test("the gate is the host's gate: login, CSRF, Origin, transport", async () => {
		const base = q({
			dir: dir,
			name: "x",
			session: VM_SESSION,
			device: CONTROLLER,
		});
		const anonymous = await app.inject({
			method: "PUT",
			url: `/api/files/upload?${base}`,
			headers: {
				origin: ORIGIN,
				"x-neo-csrf": TOKEN,
				"content-type": "application/octet-stream",
			},
			payload: "x",
		});
		expect(anonymous.statusCode).toBe(401);
		const noCsrf = await put(base, "x", { "x-neo-csrf": "wrong" });
		expect(noCsrf.statusCode).toBe(403);
		const foreign = await get(q({ path: "/x", session: VM_SESSION }), {
			origin: "https://evil.example",
		});
		expect(foreign.statusCode).toBe(403);
		peer = "203.0.113.9";
		expect((await put(base, "x")).statusCode).toBe(403);
		expect(vm.started).toBe(0);
	});

	test("an upload to the machine that is cut off leaves nothing behind", async () => {
		mkdirSync(join(dir, "in"));
		const res = await put(
			q({
				dir: join(dir, "in"),
				name: "short.bin",
				session: VM_SESSION,
				device: CONTROLLER,
			}),
			Buffer.alloc(100, 1),
			{ "content-length": "100" },
		);
		expect(res.statusCode).toBe(200);
		const tooBig = await put(
			q({
				dir: join(dir, "in"),
				name: "big.bin",
				session: VM_SESSION,
				device: CONTROLLER,
			}),
			Buffer.alloc(5000, 1),
		);
		expect(tooBig.statusCode).toBe(413);
		expect(await dirList(join(dir, "in"))).toEqual(["short.bin"]);
	});

	test("the host's own routes are as they were: no session, the host's file system", async () => {
		const res = await put(q({ dir: "/", name: "h.txt" }), "host file");
		expect(res.statusCode).toBe(200);
		expect(await hostList()).toEqual(["h.txt"]);
		expect(vm.started).toBe(0);
	});
});

async function readText(path: string) {
	const { readFile } = await import("node:fs/promises");
	return readFile(path, "utf8");
}
async function dirList(path: string) {
	const { readdir } = await import("node:fs/promises");
	return (await readdir(path)).sort();
}
async function hostList() {
	return dirList(hostRoot);
}
