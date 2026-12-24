import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	createFakeSftpServer,
	type FakeSftpOptions,
	type FakeSftpServer,
	type RemoteExit,
	type RemoteProcess,
} from "@neo/host";
import type { FilesWhere, NeoError, TerminalSession } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	hostKey,
	PASSWORD,
	servers,
	WHO,
} from "../ssh-servers/test-support.js";
import { MachineFiles, MachineFilesRefusal } from "./machines.js";
import { type AllowShells, ServerFiles } from "./servers.js";
import { FilesService } from "./service.js";

const CONTROLLER = "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c";
const WATCHER = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const SESSION = "srvsession1";
const ENDED = "srvsession2";

let root = "";
let s: ReturnType<typeof servers>;
let files: ServerFiles;
let id = "";
const sessions = new Map<string, TerminalSession>();
const fakes: FakeSftpServer[] = [];
const openSftp = vi.fn(async (_target: string): Promise<RemoteProcess> => {
	const fake = createFakeSftpServer({ root });
	fakes.push(fake);
	const exited = new Promise<RemoteExit>((resolve) => {
		fake.io.stdout.once("close", () => resolve({ code: 0, stderr: "" }));
	});
	return { ...fake.io, exited, kill: () => fake.close() };
});

const session = (
	over: Partial<TerminalSession> & { id: string; target: string },
): TerminalSession => ({
	name: over.id,
	user: "user",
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
	mirrors: [],
	...over,
});

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "neo-server-files-"));
	writeFileSync(join(root, "a.txt"), "hello");
	openSftp.mockClear();
	sessions.clear();
	s = servers();
	id = (await s.service.add(s.addInput(), WHO)).id;
	sessions.set(SESSION, session({ id: SESSION, target: id }));
	sessions.set(ENDED, session({ id: ENDED, target: id, state: "ended" }));
	files = new ServerFiles({
		store: s.store,
		registry: { get: (x) => sessions.get(x) },
		driver: () => ({ openSftp }),
		maxUploadBytes: 4096,
	});
});
afterEach(async () => {
	await files.close();
	for (const fake of fakes.splice(0)) fake.close();
	s.close();
	rmSync(root, { recursive: true, force: true });
});

const allowed: AllowShells = () => {};
const read = (where: FilesWhere) =>
	files.forCall(where, { mutating: false, allow: allowed });
const change = (where: FilesWhere) =>
	files.forCall(where, { mutating: true, allow: allowed });

function refusal(run: () => unknown): [number, string, string] {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(MachineFilesRefusal);
		const e = error as MachineFilesRefusal & NeoError;
		return [e.status, e.code, e.message];
	}
	throw new Error("it was not refused");
}

describe("which calls a saved server answers", () => {
	test("a call that names the server needs no session and no device", async () => {
		const service = read({ server: id });
		expect(service.machine).toBe("web-02");
		expect(service.auditAs).toBe("server web-02");
		expect(service.maxUploadBytes).toBe(4096);
		expect(change({ server: id })).toBe(service);
		// nothing is connected before a call needs it
		expect(openSftp).not.toHaveBeenCalled();
		await expect(service.list("/")).resolves.toMatchObject({
			entries: [{ name: "a.txt" }],
		});
		expect(openSftp).toHaveBeenCalledExactlyOnceWith(id);
	});

	test("the home answer says what files on a server can do", async () => {
		await expect(read({ server: id }).home()).resolves.toMatchObject({
			machine: "web-02",
			capabilities: {
				zip: false,
				extract: false,
				copy: false,
				search: false,
				folderSize: false,
			},
		});
	});

	test("what this request may do is asked first, as view or as change", () => {
		const allow = vi.fn<AllowShells>();
		files.forCall({ server: id }, { mutating: false, allow });
		files.forCall({ server: id }, { mutating: true, allow });
		expect(allow.mock.calls).toEqual([
			["view", "server"],
			["change", "server"],
		]);

		const get = vi.spyOn(s.store, "get");
		const no = () => {
			throw new MachineFilesRefusal(403, "FORBIDDEN", "no shells");
		};
		for (const where of [{ server: id }, { server: "srv-ffffffff" }])
			expect(
				refusal(() => files.forCall(where, { mutating: false, allow: no })),
			).toEqual([403, "FORBIDDEN", "no shells"]);
		// without it nothing is said about which servers there are
		expect(get).not.toHaveBeenCalled();
	});

	test("an unknown server, and a server whose host key is not trusted", async () => {
		expect(refusal(() => read({ server: "srv-ffffffff" }))).toEqual([
			404,
			"NOT_FOUND",
			"There is no such server",
		]);
		expect(refusal(() => read({}))).toEqual([
			404,
			"NOT_FOUND",
			"There is no such server",
		]);
		const service = read({ server: id });
		await service.list("/");
		s.store.update(id, { hostKey: null });
		for (const run of [
			() => read({ server: id }),
			() => change({ server: id }),
			() => read({ session: SESSION }),
		])
			expect(refusal(run)).toEqual([
				409,
				"CONFLICT",
				"Trust web-02's host key first (Servers › web-02).",
			]);
		// the connection that was open to it is closed
		await expect(service.list("/")).rejects.toThrow(
			"The connection to web-02 is closed",
		);
		expect(openSftp).toHaveBeenCalledTimes(1);
	});

	test("from a session, reading is for anyone who watches and a change is for the controller", () => {
		const service = read({ server: id });
		expect(read({ session: SESSION, device: WATCHER })).toBe(service);
		expect(read({ session: SESSION })).toBe(service);
		expect(change({ session: SESSION, device: CONTROLLER })).toBe(service);
		for (const device of [WATCHER, undefined])
			expect(
				refusal(() => change({ session: SESSION, device })).slice(0, 2),
			).toEqual([403, "FORBIDDEN"]);
		const s1 = sessions.get(SESSION) as TerminalSession;
		sessions.set(SESSION, { ...s1, controller: null });
		expect(
			refusal(() => change({ session: SESSION, device: CONTROLLER }))[0],
		).toBe(403);
	});

	test("an ended session, a session that is not on a server, and both names at once", () => {
		expect(refusal(() => read({ session: ENDED }))).toEqual([
			409,
			"CONFLICT",
			"That session has ended",
		]);
		expect(refusal(() => read({ session: "nosuchsess" }))[0]).toBe(404);
		sessions.set(SESSION, session({ id: SESSION, target: "host" }));
		expect(refusal(() => read({ session: SESSION }))[0]).toBe(404);
		expect(refusal(() => read({ session: ENDED, server: id }))).toEqual([
			400,
			"INVALID",
			"Name a session or a server, not both",
		]);
	});

	test("a driver without SFTP says so", async () => {
		const without = new ServerFiles({
			store: s.store,
			registry: { get: () => undefined },
			driver: () => ({}),
		});
		const service = without.forCall(
			{ server: id },
			{ mutating: false, allow: allowed },
		);
		await expect(service.list("/")).rejects.toThrow(
			"This server cannot open files on saved servers",
		);
		await without.close();
	});
});

describe("the connection that is kept", () => {
	const listed = async () => {
		const service = read({ server: id });
		await service.list("/");
		return service;
	};

	test("one per server", async () => {
		await listed();
		await listed();
		expect(openSftp).toHaveBeenCalledTimes(1);
	});

	const changes: Array<[string, () => void]> = [
		["another account", () => s.store.update(id, { user: "other" })],
		["another port", () => s.store.update(id, { port: 2200 })],
		[
			"another host key",
			() => s.store.update(id, { hostKey: hostKey("z").key }),
		],
		["a password saved again", () => s.store.update(id, { passwordEpoch: 9 })],
		[
			"a refused password",
			() => s.store.update(id, { passwordRefusedAt: s.clock.now }),
		],
	];
	test.each(changes)("%s is not served by the old one", async (_, apply) => {
		const before = await listed();
		apply();
		const after = await listed();
		expect(after).not.toBe(before);
		expect(openSftp).toHaveBeenCalledTimes(2);
		await expect(before.list("/")).rejects.toThrow("is closed");
	});

	test("a change of the jump host counts too", async () => {
		const jump = (await s.bastion()).id;
		s.store.update(id, { jumpId: jump });
		const before = await listed();
		s.store.update(jump, { user: "other" });
		expect(await listed()).not.toBe(before);
		expect(openSftp).toHaveBeenCalledTimes(2);
	});

	test("a new name keeps the connection and the service, and the audit takes the name", async () => {
		const before = await listed();
		s.store.update(id, { name: "web-03" });
		const after = await listed();
		// the same one: what runs, the limits and the order of saves go on as they were
		expect(after).toBe(before);
		expect(after.machine).toBe("web-03");
		expect(after.auditAs).toBe("server web-03");
		expect(openSftp).toHaveBeenCalledTimes(1);
	});

	const sftpOn = async (options: Omit<FakeSftpOptions, "root">) => {
		openSftp.mockImplementationOnce(async () => {
			const fake = createFakeSftpServer({ root, ...options });
			fakes.push(fake);
			const exited = new Promise<RemoteExit>((resolve) => {
				fake.io.stdout.once("close", () => resolve({ code: 0, stderr: "" }));
			});
			return { ...fake.io, exited, kill: () => fake.close() };
		});
	};
	const parts = () => readdirSync(root).filter((n) => n.endsWith(".part"));
	const upload = (service: FilesService, stream: PassThrough) => {
		const done = service.upload({
			dir: "/",
			name: "up",
			size: 4096,
			overwrite: false,
			stream,
		});
		done.catch(() => {});
		stream.write(Buffer.alloc(1000));
		return done;
	};

	test("a change of the sign-in during an upload takes the part file away", async () => {
		const service = await listed();
		const uploading = upload(service, new PassThrough());
		await vi.waitFor(() => expect(parts()).toHaveLength(1));
		files.drop(id);
		await expect(uploading).rejects.toThrow("is closed");
		await vi.waitFor(() => expect(parts()).toEqual([]));
	});

	const later: Array<[string, () => void, number]> = [
		[
			"is taken away by the next connection to the same account",
			() => s.store.update(id, { passwordEpoch: 9 }),
			0,
		],
		[
			"stays when the next connection is another account's",
			() => s.store.update(id, { user: "other" }),
			1,
		],
	];
	test.each(later)(
		"a part file of a lost connection %s",
		async (_name, apply, left) => {
			await sftpOn({ hostile: { mode: "drop-during-write" } });
			const service = read({ server: id });
			await expect(upload(service, new PassThrough())).rejects.toThrow(
				"dropped",
			);
			expect(parts()).toHaveLength(1);
			apply();
			await listed();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(parts()).toHaveLength(left);
		},
	);

	test("drop and close end it", async () => {
		const service = await listed();
		files.drop(id);
		await expect(service.list("/")).rejects.toThrow("is closed");
		const again = await listed();
		await files.close();
		await expect(again.list("/")).rejects.toThrow("is closed");
		await vi.waitFor(() =>
			expect(fakes.every((f) => f.io.stdout.destroyed)).toBe(true),
		);
	});

	test("a password server is kept the same way", async () => {
		s.driver.hosts["192.168.1.51"] = { password: PASSWORD, letter: "b" };
		const other = (
			await s.withPassword({ name: "db-01", address: "192.168.1.51" })
		).id;
		const a = read({ server: other });
		expect(read({ server: other })).toBe(a);
		expect(a).not.toBe(read({ server: id }));
	});
});

describe("through MachineFiles", () => {
	const machineFiles = (servers?: () => ServerFiles) => {
		const host = new FilesService({
			user: "user",
			maxUploadBytes: 1,
			executor: undefined as never,
		});
		return {
			host,
			machines: new MachineFiles({
				host: () => host,
				registry: { get: (x) => sessions.get(x) },
				driver: () => ({}) as never,
				vmsEnabled: () => false,
				servers,
			}),
		};
	};

	test("a named server and a session on one are answered by the saved servers", () => {
		const { machines, host } = machineFiles(() => files);
		for (const where of [{ server: id }, { session: SESSION }]) {
			const service = machines.forCall(where, {
				mutating: false,
				allow: allowed,
			});
			expect(service).not.toBe(host);
			expect(service.machine).toBe("web-02");
		}
		// an unknown server is never answered from the host's files
		expect(
			refusal(() =>
				machines.forCall(
					{ server: "srv-ffffffff" },
					{ mutating: false, allow: allowed },
				),
			)[0],
		).toBe(404);
	});

	test("without a way to judge the request, or without saved servers, nothing is served", () => {
		const { machines } = machineFiles(() => files);
		const off = machineFiles().machines;
		for (const where of [{ server: id }, { session: SESSION }]) {
			expect(
				refusal(() => machines.forCall(where, { mutating: false })),
			).toEqual([403, "FORBIDDEN", "Saved servers are not available here."]);
			expect(
				refusal(() =>
					off.forCall(where, { mutating: false, allow: allowed }),
				).slice(0, 2),
			).toEqual([501, "UNAVAILABLE"]);
		}
		expect(openSftp).not.toHaveBeenCalled();
	});
});
