import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Machine,
	NeoError,
	type TerminalSession,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	createFakeVm,
	type FakeVm,
} from "../../../../tests/fakes/fake-vm-ssh.js";
import { lanOf } from "../../test/signin.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import type { PanelPolicy } from "../panel-policy.js";
import { createLocalExecutor } from "./executor.js";
import { MachineFiles, MachineFilesRefusal } from "./machines.js";
import { type ArchiveTicketValue, registerFilesRoutes } from "./routes.js";
import type { AllowShells } from "./servers.js";
import { FilesService } from "./service.js";
import { Tickets } from "./tickets.js";

/** What a request on the LAN may do: everything. */
const allowed: AllowShells = () => {};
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

const VM1 = "11111111-1111-4111-8111-111111111111";
const VM2 = "22222222-2222-4222-8222-222222222222";
const OTHER_UUID = "33333333-3333-4333-8333-333333333333";

const machineOf = (
	id: string,
	name: string,
	over: Partial<Machine> = {},
): Machine =>
	({
		id,
		name,
		box: "local",
		offline: false,
		state: "running",
		ip: "192.168.1.41",
		busy: null,
		...over,
	}) as Machine;

/** neod's list of machines (undefined: not read yet) and who has terminal access, by UUID. */
let listed: Machine[] | undefined;
const enrolled = new Map<string, { user: string }>();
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
	listed = [machineOf(VM1, "vm1"), machineOf(VM2, "vm2")];
	enrolled.clear();
	enrolled.set(VM1, { user: "devuser" });
	enrolled.set(VM2, { user: "devuser" });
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
		machines: () => listed,
		enrolmentOf: (id) => enrolled.get(id),
		enrolledAs: (name) => ({ vm1: VM1, vm2: VM2 })[name],
		boxName: () => "Attic",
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
		const a = machines.forCall(
			{ session: VM_SESSION },
			{ mutating: false, allow: allowed },
		);
		const b = machines.forCall(
			{ session: VM_SESSION, device: CONTROLLER },
			{ mutating: true, allow: allowed },
		);
		const other = machines.forCall(
			{ session: OTHER_VM_SESSION },
			{ mutating: false, allow: allowed },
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
			{ mutating: false, allow: allowed },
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
			const service = machines.forCall(where, {
				mutating: false,
				allow: allowed,
			});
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
			machines.forCall(
				{ session: VM_SESSION },
				{ mutating: false, allow: allowed },
			);
			expect.unreachable();
		} catch (error) {
			expect((error as MachineFilesRefusal).status).toBe(501);
			expect((error as NeoError).message).toContain("terminal.vms");
		}
		// the host's sessions never needed it
		expect(
			machines.forCall(
				{ session: HOST_SESSION },
				{ mutating: true, allow: allowed },
			),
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
			machines.forCall(
				{ session: VM_SESSION, device },
				{ mutating: false, allow: allowed },
			);
		const change = (device?: string) =>
			machines.forCall(
				{ session: VM_SESSION, device },
				{ mutating: true, allow: allowed },
			);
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
		expect(() => bare.forCall({}, { mutating: false, allow: allowed })).toThrow(
			"Files are not available",
		);
		expect(
			bare.forCall({ session: VM_SESSION }, { mutating: false, allow: allowed })
				.machine,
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
		seamed.forCall(
			{ session: VM_SESSION },
			{ mutating: false, allow: allowed },
		);
		seamed.forCall(
			{ session: VM_SESSION },
			{ mutating: false, allow: allowed },
		);
		seamed.forCall(
			{ session: OTHER_VM_SESSION },
			{ mutating: false, allow: allowed },
		);
		expect(build.mock.calls.map((c) => c[0].name)).toEqual(["vm1", "vm2"]);
	});
});

/** The status and code a call was refused with. */
const refusal = (call: () => unknown): [number, string] => {
	try {
		call();
	} catch (error) {
		const refused = error as MachineFilesRefusal;
		return [refused.status, refused.code];
	}
	return [0, "not refused"];
};
const byUuid = (machine = VM1, mutating = false) =>
	machines.forCall({ machine }, { mutating, allow: allowed });

describe("a machine by its UUID", () => {
	test("a window by session and one by UUID get the same service, and a change by UUID needs no device", () => {
		const a = byUuid();
		expect(a.machine).toBe("vm1");
		expect(
			machines.forCall(
				{ session: VM_SESSION },
				{ mutating: false, allow: allowed },
			),
		).toBe(a);
		expect(byUuid(VM1, true)).toBe(a);
		expect(byUuid(VM2)).not.toBe(a);
	});

	test("what this request may do is asked first, by UUID and by session, as view or as change", () => {
		const allow = vi.fn<AllowShells>();
		const list = vi.fn(() => listed);
		const counted = new MachineFiles({
			host: () => hostService,
			registry: { get: (id) => sessions.get(id) },
			driver: () => vm.driver,
			vmsEnabled: () => true,
			machines: list,
			enrolmentOf: (id) => enrolled.get(id),
		});
		for (const where of [
			{ machine: VM1 },
			{ session: VM_SESSION, device: CONTROLLER },
		]) {
			allow.mockClear();
			counted.forCall(where, { mutating: false, allow });
			counted.forCall(where, { mutating: true, allow });
			expect(allow.mock.calls).toEqual([
				["view", "machine"],
				["change", "machine"],
			]);
			list.mockClear();
			for (const call of [
				() => counted.forCall(where, { mutating: false }),
				() =>
					counted.forCall(where, {
						mutating: false,
						allow: () => {
							throw new MachineFilesRefusal(403, "FORBIDDEN", "no shells");
						},
					}),
			])
				expect(refusal(call)).toEqual([403, "FORBIDDEN"]);
			// without it nothing is said about which machines there are
			expect(list).not.toHaveBeenCalled();
		}
		expect(vm.started).toBe(0);
	});

	test("a session or a server beside it, terminal.vms off, an unknown machine, an unread list, no access", () => {
		for (const other of [
			{ session: VM_SESSION },
			{ session: HOST_SESSION },
			{ server: "srv-0a1b2c3d" },
		])
			expect(
				refusal(() =>
					machines.forCall(
						{ machine: VM1, ...other },
						{ mutating: false, allow: allowed },
					),
				),
			).toEqual([400, "INVALID"]);
		vmsOn = false;
		expect(refusal(() => byUuid())).toEqual([501, "UNAVAILABLE"]);
		vmsOn = true;
		expect(refusal(() => byUuid(OTHER_UUID))).toEqual([404, "NOT_FOUND"]);
		enrolled.delete(VM1);
		expect(refusal(() => byUuid())).toEqual([409, "CONFLICT"]);
		listed = undefined;
		expect(refusal(() => byUuid())).toEqual([503, "UNAVAILABLE"]);
		expect(vm.started).toBe(0);
	});

	test("deleted and made again under the same name is another machine", async () => {
		const old = byUuid();
		listed = [machineOf(OTHER_UUID, "vm1")];
		enrolled.set(OTHER_UUID, { user: "devuser" });
		expect(refusal(() => byUuid())).toEqual([404, "NOT_FOUND"]);
		expect(byUuid(OTHER_UUID)).not.toBe(old);
		// what was held for the old one does not reach the new one either
		await expect(old.list(dir)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("not the machine"),
		});
		expect(vm.started).toBe(0);
	});

	test("a machine called local is a machine like any other, by session and by UUID", async () => {
		listed = [machineOf(VM1, "local")];
		sessions.set("localsess1", session("localsess1", "local"));
		expect(byUuid().machine).toBe("local");
		expect(
			machines.forCall(
				{ session: "localsess1" },
				{ mutating: false, allow: allowed },
			),
		).toBe(byUuid());
		expect(await machines.state("local", { allow: allowed })).toMatchObject({
			state: "ready",
		});
	});

	test("after a rename a session under the old name and the UUID share one service", () => {
		listed = [machineOf(VM1, "vm1-renamed")];
		const bySession = machines.forCall(
			{ session: VM_SESSION },
			{ mutating: false, allow: allowed },
		);
		expect(bySession).toBe(byUuid());
		expect(bySession.machine).toBe("vm1-renamed");
	});

	test("a session call before the list was read shares it too", () => {
		const read = listed;
		listed = undefined;
		const early = machines.forCall(
			{ session: VM_SESSION },
			{ mutating: false, allow: allowed },
		);
		listed = read;
		expect(byUuid()).toBe(early);
	});

	test.each(["box-0a1b2c3d", "srv-0a1b2c3d", "host", "Not.A.Name"])(
		"a machine named %s is not opened",
		async (name) => {
			listed = [machineOf(VM1, name)];
			expect(refusal(() => byUuid())).toEqual([409, "CONFLICT"]);
			await expect(
				machines.state(name, { allow: allowed }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(vm.started).toBe(0);
		},
	);

	test("access taken back and a deleted machine refuse the very next call", async () => {
		await byUuid().list(dir);
		enrolled.delete(VM1);
		expect(refusal(() => byUuid())).toEqual([409, "CONFLICT"]);
		enrolled.set(VM1, { user: "devuser" });
		listed = [machineOf(VM2, "vm2")];
		expect(refusal(() => byUuid())).toEqual([404, "NOT_FOUND"]);
	});

	test("a machine with another name gets a service for that name", async () => {
		const before = byUuid();
		listed = [machineOf(VM1, "vm1-renamed")];
		const after = byUuid();
		expect(after).not.toBe(before);
		expect(after.machine).toBe("vm1-renamed");
		await after.list(dir);
		expect(new Set(vm.calls.map((c) => c[0]))).toEqual(
			new Set(["vm1-renamed"]),
		);
	});

	test("a session on the second server itself opens no files", () => {
		sessions.set("boxsession", session("boxsession", "box-0a1b2c3d"));
		expect(
			refusal(() =>
				machines.forCall(
					{ session: "boxsession" },
					{ mutating: false, allow: allowed },
				),
			),
		).toEqual([404, "NOT_FOUND"]);
		expect(vm.started).toBe(0);
	});

	test("what a hostile machine answers is refused at the same limits", async () => {
		// a listing of 200 000 empty entries, built to cost memory when it is parsed
		vm.options.rogue = `process.stdout.write("NEOFILES1 " + JSON.stringify({ ok: true, result: { path: "/", entries: Array.from({ length: 200000 }, () => ({})), truncated: false } }) + "\\n");`;
		await expect(byUuid().list(dir)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("too complex"),
		});
		await vi.waitFor(() => expect(vm.running).toBe(0));
	});
});

describe("whether a machine's files can be opened", () => {
	const state = (name = "vm1") => machines.state(name, { allow: allowed });

	test("ready says who and where", async () => {
		expect(await state()).toEqual({
			id: VM1,
			name: "vm1",
			box: "local",
			address: "192.168.1.41",
			user: "devuser",
			state: "ready",
			text: null,
		});
	});

	test.each([
		[{ offline: true, state: "stopped" }, "away", "Attic is away"],
		[{ offline: true, ip: null }, "away", "Attic is away"],
		[{ state: "stopped" }, "off", "vm1 is off"],
		[{ state: "paused" }, "off", "vm1 is paused"],
		[{ busy: { op: "move", since: 1 } }, "off", "vm1 is being moved"],
		[{ busy: { op: "restore", since: 1 } }, "off", "vm1 is being restored"],
		[{ ip: null }, "starting", "vm1 has no address yet"],
	] as const)(
		"%o is %s, and the machine is not asked",
		async (over, expected, text) => {
			listed = [machineOf(VM1, "vm1", over as Partial<Machine>)];
			expect(await state()).toMatchObject({ state: expected, text });
			expect(vm.started).toBe(0);
		},
	);

	test("without access it says so, whatever the address, and asks nothing", async () => {
		enrolled.clear();
		for (const over of [{}, { ip: null }]) {
			listed = [machineOf(VM1, "vm1", over)];
			expect(await state()).toMatchObject({
				state: "setup",
				user: null,
				text: null,
			});
		}
		// off comes first
		listed = [machineOf(VM1, "vm1", { state: "stopped" })];
		expect(await state()).toMatchObject({ state: "off" });
		expect(vm.started).toBe(0);
	});

	test("an away server's machine that ran at a known address is still tried, and a busy backup stops nothing", async () => {
		listed = [
			machineOf(VM1, "vm1", {
				offline: true,
				busy: { op: "backup", since: 1 },
			}),
		];
		expect(await state()).toMatchObject({ state: "ready" });
		expect(vm.started).toBe(1);
	});

	test("Node.js missing, too old, and an answer that is not one", async () => {
		vm.options.node = "missing";
		expect(await state()).toMatchObject({ state: "node", text: null });
		vm.options.node = "old";
		expect(await state()).toMatchObject({
			state: "node",
			text: expect.stringContaining("too old"),
		});
		// the machine's words are data: nothing of them reaches the screen
		vm.options.node = "ok";
		vm.options.probeReply = "<h1>owned</h1>\nNEONODE path v99 /x;rm\n";
		const lied = await state();
		expect(lied).toMatchObject({ state: "node", name: "vm1" });
		expect(JSON.stringify(lied)).not.toMatch(/owned|rm|v99/);
	});

	test("a changed host key is told with neod's sentence, silence without ssh's words", async () => {
		const sentence = "ssh to the machine failed: its host key changed.";
		const changed = new MachineFiles({
			host: () => hostService,
			registry: { get: (id) => sessions.get(id) },
			driver: () => ({
				spawnRemote: async (options) => {
					const remote = await vm.driver.spawnRemote(options);
					return {
						...remote,
						exited: Promise.resolve({
							code: 255,
							stderr: "",
							failure: new NeoError("CONFLICT", sentence),
						}),
					};
				},
			}),
			vmsEnabled: () => true,
			machines: () => listed,
			enrolmentOf: (id) => enrolled.get(id),
		});
		expect(await changed.state("vm1", { allow: allowed })).toMatchObject({
			state: "hostkey",
			text: sentence,
		});
		vm.options.node = "ssh-down";
		vm.options.stderr = "words that the machine chose";
		const silent = await state();
		expect(silent).toMatchObject({ state: "unreachable", text: null });
		expect(JSON.stringify(silent)).not.toContain("words");
	});

	test("a machine that cannot be reached says what kind of failure it was, in neod's words", async () => {
		vm.options.node = "ssh-down";
		vm.options.stderr =
			"ssh: connect to host 192.168.1.41 port 22: Connection refused";
		expect(await state()).toMatchObject({
			state: "unreachable",
			text: "Connection refused. Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
		});
	});

	test("neod's own refusal is told with its sentence, never as silence or another host key", async () => {
		for (const [code, sentence] of [
			["UNAVAILABLE", "The vault has no default SSH key"],
			["CONFLICT", "vm1 is not running"],
		] as const) {
			vm.options.refuse = new NeoError(code, sentence);
			expect(await state()).toMatchObject({
				state: "notstarted",
				text: sentence,
			});
		}
	});

	test("a problem of neod's that has no sentence of its own shows no path and nothing of the error", async () => {
		vm.options.refuse = new Error(
			"EACCES: permission denied, open '/run/neo/neo-ssh-x1/id'",
		);
		const refused = await state();
		expect(refused).toMatchObject({
			state: "notstarted",
			text: expect.stringContaining("Security & keys"),
		});
		expect(refused.text).not.toMatch(/EACCES|neo-ssh|\/run/);
		// ssh itself that could not be started: there is no exit code
		const unstarted = new MachineFiles({
			host: () => hostService,
			registry: { get: (id) => sessions.get(id) },
			driver: () => ({
				spawnRemote: async (options) => {
					vm.options.refuse = undefined;
					const remote = await vm.driver.spawnRemote(options);
					return {
						...remote,
						exited: Promise.resolve({
							code: null,
							stderr: "",
							failure: new NeoError(
								"UNAVAILABLE",
								"Could not start ssh: spawn /usr/bin/ssh ENOENT",
							),
						}),
					};
				},
			}),
			vmsEnabled: () => true,
			machines: () => listed,
			enrolmentOf: (id) => enrolled.get(id),
		});
		const answer = await unstarted.state("vm1", { allow: allowed });
		expect(answer.state).toBe("notstarted");
		expect(answer.text).not.toMatch(/ENOENT|usr/);
	});

	test("a file call that never started says neod's sentence, not the path its problem names", async () => {
		expect((await state()).state).toBe("ready");
		const service = byUuid();
		vm.options.refuse = new Error(
			"EACCES: permission denied, open '/run/neo/neo-ssh-x1/id'",
		);
		const refused = await service.list(dir).catch((error: Error) => error);
		expect(refused).toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("ssh key vault"),
		});
		expect((refused as Error).message).not.toMatch(/EACCES|neo-ssh|\/run/);
	});

	test("a machine that does not take neod's key is told apart from one that is silent", async () => {
		vm.options.node = "ssh-down";
		vm.options.stderr =
			"devuser@192.168.1.41: Permission denied (publickey,password).";
		const turnedAway = await state();
		expect(turnedAway).toMatchObject({ state: "keyrefused", text: null });
		expect(JSON.stringify(turnedAway)).not.toContain("Permission");
	});

	test("a vault that is off is said with the command that makes it", async () => {
		vm.options.refuse = new Error(
			'the ssh key vault is disabled (secret key file missing): run "sudo neo secrets init"',
		);
		expect(await state()).toMatchObject({
			state: "notstarted",
			text: expect.stringContaining("sudo neo secrets init"),
		});
	});

	test("what neod refuses by itself is marked so; a machine that does not answer is not", async () => {
		const failed = () =>
			byUuid()
				.home()
				.then(
					() => undefined,
					(error: NeoError) => error,
				);
		vm.options.refuse = new NeoError("UNAVAILABLE", "No default SSH key");
		expect(await failed()).toMatchObject({
			code: "UNAVAILABLE",
			neodOwn: true,
		});
		vm.options.refuse = undefined;
		vm.options.node = "ssh-down";
		expect(await failed()).toMatchObject({
			code: "UNAVAILABLE",
			neodOwn: false,
		});
		listed = undefined;
		expect(() => byUuid()).toThrow(
			expect.objectContaining({ code: "UNAVAILABLE", neodOwn: true }),
		);
	});

	test("a click costs three connections: the state, the home folder and its listing", async () => {
		expect((await state()).state).toBe("ready");
		const service = byUuid();
		const home = await service.home();
		await service.list(dir);
		expect(vm.started).toBe(3);
		expect(home.places.map((p) => [p.label, p.available])).toEqual([
			["Home", true],
			["vm1 (/)", true],
		]);
	});

	test("it asks the machine again every time, and two questions at once ask once", async () => {
		const [a, b] = await Promise.all([state(), state()]);
		expect([a.state, b.state]).toEqual(["ready", "ready"]);
		expect(vm.started).toBe(1);
		vm.options.node = "ssh-down";
		expect(await state()).toMatchObject({ state: "unreachable" });
	});

	test("refused without shells, without terminal.vms, for a name nobody has, and while the list is not read", async () => {
		await expect(
			machines.state("vm1", {
				allow: () => {
					throw new MachineFilesRefusal(403, "FORBIDDEN", "no shells");
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(state("nobody")).rejects.toMatchObject({ status: 404 });
		vmsOn = false;
		await expect(state()).rejects.toMatchObject({ status: 501 });
		vmsOn = true;
		listed = undefined;
		await expect(state()).rejects.toMatchObject({ status: 503 });
		expect(vm.started).toBe(0);
	});
});

describe("the HTTP routes with a session", () => {
	let app: FastifyInstance;
	let db: ReturnType<typeof openDb>;
	let peer = "127.0.0.1";
	const refusal = vi.fn();
	const auth = {
		validate: (cookie: string) => {
			if (cookie.includes("neo_session=ok"))
				return { id: "s1", ownerId: "owner1" };
			if (cookie.includes("neo_session=token"))
				return { id: "s2", ownerId: "owner1", tokenId: "t1" };
			return null;
		},
		isActive: () => true,
	} as unknown as Auth;
	let tickets: Tickets<ArchiveTicketValue>;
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
		tickets = new Tickets();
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
				archiveTickets: tickets,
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

	/** Every route that takes `FilesWhere`, as one request each. */
	const everyRoute = (
		where: Record<string, string>,
		headers: Record<string, string> = {},
		target: FastifyInstance = app,
	) => {
		const sent = { cookie: COOKIE, origin: ORIGIN, ...headers };
		const read = (path: string) =>
			target.inject({ method: "GET", url: path, headers: sent });
		return {
			upload: () =>
				target.inject({
					method: "PUT",
					url: `/api/files/upload?${q({ dir, name: "up.txt", ...where })}`,
					headers: {
						"x-neo-csrf": TOKEN,
						"content-type": "application/octet-stream",
						...sent,
					},
					payload: "up",
				}),
			download: () =>
				read(
					`/api/files/download?${q({ path: join(dir, "doc.txt"), ...where })}`,
				),
			preview: () =>
				read(
					`/api/files/preview?${q({ path: join(dir, "pic.png"), ...where })}`,
				),
			archive: () => {
				const owner = sent.cookie.includes("token") ? "s2" : "s1";
				const ticket = tickets.issue(owner, {
					where,
					dir,
					names: ["doc.txt"],
				});
				return read(`/api/files/archive?${q({ ticket })}`);
			},
		};
	};
	const ROUTES = ["upload", "download", "preview", "archive"] as const;
	const BOTH_WAYS: Record<string, string>[] = [
		{ machine: VM1 },
		{ session: VM_SESSION, device: CONTROLLER },
	];
	const files = () => {
		writeFileSync(join(dir, "doc.txt"), "of the machine");
		writeFileSync(join(dir, "pic.png"), "picture");
	};
	/** A policy for the LAN in which "Terminals and consoles" is at `level`. */
	const shells = (level: "hidden" | "view") => {
		const policy = readPolicy(db);
		policy.levels.shells.lan = level;
		writePolicy(db, policy, "owner1", 1);
	};

	test("by UUID every route works on the machine, with no session", async () => {
		files();
		const call = everyRoute({ machine: VM1 });
		expect((await call.upload()).statusCode).toBe(200);
		expect(await readText(join(dir, "up.txt"))).toBe("up");
		expect((await call.download()).body).toBe("of the machine");
		expect((await call.preview()).body).toBe("picture");
		expect((await call.archive()).statusCode).toBe(200);
		expect(new Set(vm.calls.map((c) => c[0]))).toEqual(new Set(["vm1"]));
		expect(audits().map((r) => [r.action, r.target?.split(":")[0]])).toEqual([
			["files.upload", "vm1"],
			["files.download", "vm1"],
			["files.preview", "vm1"],
			["files.archive", "vm1"],
		]);
		expect(await hostList()).toEqual([]);
	});

	test("by UUID every route is behind the gate: sign-in, transport, CSRF, Origin", async () => {
		files();
		for (const route of ROUTES) {
			const anonymous = everyRoute({ machine: VM1 }, { cookie: "x=1" });
			expect((await anonymous[route]()).statusCode, route).toBe(401);
			peer = "192.168.1.20";
			const plain = await everyRoute({ machine: VM1 })[route]();
			expect(plain.statusCode, route).toBe(403);
			expect(plain.json().error).toBe(TRANSPORT_REFUSED_MESSAGE);
			peer = "127.0.0.1";
			const foreign = everyRoute(
				{ machine: VM1 },
				route === "upload"
					? { "x-neo-csrf": "wrong" }
					: { origin: "https://elsewhere.example.com" },
			);
			expect((await foreign[route]()).statusCode, route).toBe(403);
		}
		expect(vm.started).toBe(0);
	});

	test.each(BOTH_WAYS)(
		"with Terminals and consoles hidden every route is refused (%o)",
		async (where) => {
			files();
			shells("hidden");
			for (const route of ROUTES)
				expect((await everyRoute(where)[route]()).statusCode, route).toBe(403);
			expect(vm.started).toBe(0);
		},
	);

	test.each(BOTH_WAYS)(
		"with Terminals and consoles at view a machine is read and not changed (%o)",
		async (where) => {
			files();
			shells("view");
			expect((await everyRoute(where).upload()).statusCode).toBe(403);
			expect(vm.started).toBe(0);
			expect((await everyRoute(where).download()).statusCode).toBe(200);
			expect((await everyRoute(where).preview()).statusCode).toBe(200);
			expect((await everyRoute(where).archive()).statusCode).toBe(200);
		},
	);

	test.each(BOTH_WAYS)("an API token is refused (%o)", async (where) => {
		files();
		for (const route of ROUTES) {
			const res = await everyRoute(where, { cookie: "neo_session=token" })[
				route
			]();
			expect(res.statusCode, route).toBe(403);
			expect(res.json().error).toBe(
				"Machines are not available to API tokens.",
			);
		}
		expect(vm.started).toBe(0);
	});

	test("a call that names a machine is never answered with this server's files", async () => {
		files();
		// a file service of this server that fails the test when it is touched
		const touched: string[] = [];
		const trap = new Proxy({} as FilesService, {
			get: (_t, property) => {
				if (property === "then") return undefined;
				touched.push(String(property));
				throw new Error("this server's files were used");
			},
		});
		for (const served of [machines, undefined]) {
			const other = Fastify();
			registerFilesRoutes(
				other,
				{
					db,
					clock: () => 1,
					auth,
					networkOf: lanOf,
					csrf,
					policy,
					refusal: vi.fn(),
					peerAddress: () => peer,
					service: () => trap,
					...(served ? { machines: served } : {}),
					archiveTickets: tickets,
					enabled: () => true,
				},
				4096,
			);
			await other.ready();
			for (const route of ROUTES) {
				const unknown = await everyRoute({ machine: OTHER_UUID }, {}, other)[
					route
				]();
				expect(unknown.statusCode, route).toBe(served ? 404 : 501);
				if (served) {
					const known = await everyRoute({ machine: VM1 }, {}, other)[route]();
					expect(known.statusCode, route).toBe(200);
				}
			}
			await other.close();
		}
		expect(touched).toEqual([]);
	});

	test("the machine cannot be chosen by the client", async () => {
		writeFileSync(join(dir, "doc.txt"), "readable");
		const res = await get(
			q({
				path: join(dir, "doc.txt"),
				session: VM_SESSION,
				target: "vm2",
				host: "10.0.0.9",
			}),
		);
		expect(res.statusCode).toBe(200);
		// `machine` is a UUID and never stands beside a session: neither a name nor another machine's UUID is followed
		for (const machine of ["vm2", "22222222-2222-4222-8222-222222222222"]) {
			const both = await get(
				q({ path: join(dir, "doc.txt"), session: VM_SESSION, machine }),
			);
			expect(both.statusCode).toBe(400);
		}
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
