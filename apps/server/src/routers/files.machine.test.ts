import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import {
	type FeatureId,
	type Machine,
	type TerminalSession,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createFakeVm } from "../../../../tests/fakes/fake-vm-ssh.js";
import { signIn } from "../../test/signin.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { createLocalExecutor } from "../files/executor.js";
import { MachineFiles } from "../files/machines.js";
import { FilesService } from "../files/service.js";
import { Tickets } from "../files/tickets.js";
import { buildZip } from "../files/zip-test-support.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const PASSWORD = "correct horse battery";
const CONTROLLER = "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c";
const WATCHER = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const VM = "vmsession1";
const HOST = "hostsess01";
const ENDED = "endedsess1";
const VM1 = "11111111-1111-4111-8111-111111111111";
const UNKNOWN = "33333333-3333-4333-8333-333333333333";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

const make = (
	id: string,
	target: string,
	state: "running" | "ended" = "running",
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
	state,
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
});

async function setup(
	features: FeatureId[] = ["home", "terminal", "terminal.vms"],
) {
	const clock = { now: T0 };
	const hostRoot = mkdtempSync(join(tmpdir(), "neo-files-host-"));
	const machine = mkdtempSync(join(tmpdir(), "neo-files-machine-"));
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const csrf = createCsrf(db, T0);
	const host = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root: hostRoot, user: "tester" }),
	});
	const vm = createFakeVm();
	const sessions = new Map([
		[VM, make(VM, "vm1")],
		[HOST, make(HOST, "host")],
		[ENDED, make(ENDED, "vm1", "ended")],
	]);
	const machines = new MachineFiles({
		host: () => host,
		registry: { get: (id) => sessions.get(id) },
		driver: () => vm.driver,
		vmsEnabled: () => features.includes("terminal.vms"),
		maxUploadBytes: 1024,
		machines: () => [
			{
				id: VM1,
				name: "vm1",
				box: "local",
				offline: false,
				state: "running",
				ip: "192.168.1.41",
				busy: null,
			} as Machine,
		],
		enrolmentOf: (id) => (id === VM1 ? { user: "devuser" } : undefined),
	});
	const ctx = {
		deps: {
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => clock.now,
			config: { origins: [], features, version: "1", cookieSecure: "false" },
		},
		csrf,
		services: {
			files: host,
			machineFiles: machines,
			archiveTickets: new Tickets(),
		},
		session,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1" as string | undefined,
		forwardedProto: undefined as string | undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => clock.now),
		csrfHeader: csrf.token(session.id) as string | undefined,
	} as unknown as Context;
	cleanup.push(() => {
		vm.dropAll();
		db.$client.close();
		rmSync(hostRoot, { recursive: true, force: true });
		rmSync(machine, { recursive: true, force: true });
	});
	return {
		machine,
		hostRoot,
		vm,
		clock,
		ctx,
		auth,
		csrf,
		caller: appRouter.createCaller(ctx),
		allRows: () => db.select().from(audit).all(),
		rows: () =>
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action.startsWith("files.")),
	};
}

describe("files router with a saved server, where none are served", () => {
	test("every call that names a server is refused and leaves the host's files alone", async () => {
		const t = await setup();
		writeFileSync(join(t.hostRoot, "a.txt"), "of the host");
		const server = "srv-0a1b2c3d";
		const refused = "Files on saved servers are not available here yet.";
		await expect(t.caller.files.home({ server })).rejects.toThrow(refused);
		await expect(t.caller.files.list({ path: "/", server })).rejects.toThrow(
			refused,
		);
		await expect(
			t.caller.files.remove({ path: "/a.txt", recursive: false, server }),
		).rejects.toThrow(refused);
		await expect(
			t.caller.files.list({ path: "/", server, session: VM }),
		).rejects.toThrow(refused);
		expect(readFileSync(join(t.hostRoot, "a.txt"), "utf8")).toBe("of the host");
	});
});

describe("files router with a terminal session on a machine", () => {
	test("a share link for a machine's file needs Files on this network", async () => {
		const t = await setup();
		writeFileSync(join(t.machine, "a.txt"), "of the machine");
		const shareFromFiles = vi.fn(async () => ({
			state: "running" as const,
			jobId: "j1",
			copiedBytes: 0,
			totalBytes: 1,
		}));
		const drop = { devices: { touch: () => "d1" }, links: { shareFromFiles } };
		const caller = appRouter.createCaller({
			...t.ctx,
			services: { ...t.ctx.services, drop: drop as never },
		});
		const share = () =>
			caller.drop.links.shareFromFiles({
				path: join(t.machine, "a.txt"),
				session: VM,
			});
		const policy = readPolicy(t.ctx.deps.db);
		policy.levels.files.lan = "hidden";
		writePolicy(t.ctx.deps.db, policy, "owner1", t.clock.now);
		await expect(share()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(shareFromFiles).not.toHaveBeenCalled();
		policy.levels.files.lan = "view";
		writePolicy(t.ctx.deps.db, policy, "owner1", t.clock.now);
		await share();
		expect(shareFromFiles).toHaveBeenCalledTimes(1);
	});

	test("home says which machine, with Home and the machine's root as the only places", async () => {
		const t = await setup();
		const home = await t.caller.files.home({ session: VM });
		expect(home.machine).toBe("vm1");
		expect(home.places.map((p) => p.label)).toEqual(["Home", "vm1 (/)"]);
		// without a session it is the host, with the host's places and no machine
		const host = await t.caller.files.home();
		expect(host.machine).toBeUndefined();
		expect(host.user).toBe("tester");
		expect(host.places.map((p) => p.label)).toEqual([
			"Home",
			"Documents",
			"Downloads",
			"Pictures",
			"This server (/)",
		]);
	});

	test("lists, reads, saves, creates, renames and deletes in the machine as its controller, auditing the machine too", async () => {
		const t = await setup();
		const at = (name: string) => join(t.machine, name);
		writeFileSync(at("a.txt"), "SECRET CONTENT");
		const where = { session: VM, device: CONTROLLER };
		const { entries } = await t.caller.files.list({
			path: t.machine,
			session: VM,
		});
		expect(entries.map((e) => e.name)).toEqual(["a.txt"]);
		const read = await t.caller.files.read({ path: at("a.txt"), session: VM });
		if (read.kind !== "text") throw new Error("text expected");
		const saved = await t.caller.files.save({
			path: at("a.txt"),
			content: "NEW SECRET",
			token: read.token,
			force: false,
			...where,
		});
		expect(saved.status).toBe("saved");
		await t.caller.files.create({ path: at("dir"), kind: "dir", ...where });
		await t.caller.files.create({ path: at("n.txt"), kind: "file", ...where });
		await t.caller.files.rename({
			from: at("n.txt"),
			to: at("dir/n.txt"),
			...where,
		});
		await t.caller.files.remove({ path: at("dir"), recursive: true, ...where });
		expect(readFileSync(at("a.txt"), "utf8")).toBe("NEW SECRET");
		expect(existsSync(at("dir"))).toBe(false);
		expect(t.rows().map((r) => [r.action, r.target])).toEqual([
			["files.write", `vm1:${at("a.txt")}`],
			["files.mkdir", `vm1:${at("dir")}`],
			["files.create", `vm1:${at("n.txt")}`],
			["files.rename", `vm1:${at("n.txt")} -> vm1:${at("dir/n.txt")}`],
			["files.delete.recursive", `vm1:${at("dir")}`],
		]);
		expect(JSON.stringify(t.rows())).not.toContain("SECRET");
		// nothing of this touched the host's own file system
		expect(existsSync(join(t.hostRoot, "a.txt"))).toBe(false);
	});

	test("a device that only watches reads but cannot change anything; the machine is never asked", async () => {
		const t = await setup();
		writeFileSync(join(t.machine, "a.txt"), "x");
		const path = join(t.machine, "a.txt");
		await expect(
			t.caller.files.read({ path, session: VM, device: WATCHER }),
		).resolves.toMatchObject({ kind: "text" });
		const before = t.vm.started;
		const changes = [
			() =>
				t.caller.files.save({
					path,
					content: "y",
					token: "1:1",
					force: true,
					session: VM,
					device: WATCHER,
				}),
			() =>
				t.caller.files.create({
					path: join(t.machine, "n"),
					kind: "file",
					session: VM,
					device: WATCHER,
				}),
			() =>
				t.caller.files.rename({
					from: path,
					to: join(t.machine, "b"),
					session: VM,
					device: WATCHER,
				}),
			() =>
				t.caller.files.remove({
					path,
					recursive: false,
					session: VM,
					device: WATCHER,
				}),
			() => t.caller.files.remove({ path, recursive: false, session: VM }),
		];
		for (const change of changes) {
			await expect(change()).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(t.vm.started).toBe(before);
		expect(readFileSync(path, "utf8")).toBe("x");
		expect(t.rows().map((r) => r.action)).toEqual([
			"files.write.failed",
			"files.create.failed",
			"files.rename.failed",
			"files.delete.failed",
			"files.delete.failed",
		]);
	});

	test("a wrong, ended or foreign session id is refused", async () => {
		const t = await setup();
		await expect(
			t.caller.files.list({ path: "/", session: "nosuchsess" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			t.caller.files.list({ path: "/", session: ENDED }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			t.caller.files.list({ path: "/", session: "../../etc" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.files.home({ session: "x".repeat(40) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(t.vm.started).toBe(0);
	});

	test("a session on the host is the host's files", async () => {
		const t = await setup();
		writeFileSync(join(t.hostRoot, "h.txt"), "host");
		const { entries } = await t.caller.files.list({ path: "/", session: HOST });
		expect(entries.map((e) => e.name)).toEqual(["h.txt"]);
		expect(t.vm.started).toBe(0);
	});

	test("a machine needs terminal.vms; the host does not", async () => {
		const t = await setup(["home", "terminal"]);
		await expect(t.caller.files.home({ session: VM })).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: expect.stringContaining("terminal.vms"),
		});
		await expect(t.caller.files.home()).resolves.toMatchObject({
			user: "tester",
		});
		expect(t.vm.started).toBe(0);
	});

	test("the terminal feature off closes the machine's files too", async () => {
		const t = await setup(["home", "terminal.vms"]);
		await expect(t.caller.files.home({ session: VM })).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "The terminal is not enabled",
		});
	});

	test("the gate of the terminal applies: the transport rule", async () => {
		const t = await setup();
		t.ctx.peer = "192.168.1.20";
		await expect(
			t.caller.files.list({ path: "/", session: VM }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: TRANSPORT_REFUSED_MESSAGE,
		});
		expect(t.vm.started).toBe(0);
	});

	test("a machine without node answers with what to install, in the call's own error", async () => {
		const t = await setup();
		t.vm.options.node = "missing";
		await expect(t.caller.files.home({ session: VM })).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: expect.stringContaining("Node.js is not installed in vm1"),
		});
	});

	test("hostile paths in a machine's call stay arguments: they reach the helper as JSON and nothing else", async () => {
		const t = await setup();
		mkdirSync(join(t.machine, "x"));
		const name = 'it\'s $(touch pwned) `id` ; "q"';
		await t.caller.files.create({
			path: join(t.machine, "x", name),
			kind: "file",
			session: VM,
			device: CONTROLLER,
		});
		expect(existsSync(join(t.machine, "x", name))).toBe(true);
		expect(existsSync(join(t.machine, "x", "pwned"))).toBe(false);
		for (const call of t.vm.calls)
			expect(call.join(" ")).not.toContain("pwned");
	});
});

describe("files.extract with a terminal session on a machine", () => {
	test("the zip is unpacked by the machine's helper, as its controller, and audited with the machine", async () => {
		const t = await setup();
		writeFileSync(
			join(t.machine, "site.zip"),
			buildZip([
				{ name: "a.txt", data: Buffer.from("SECRET CONTENT") },
				{ name: "sub/b.txt", data: Buffer.from("two") },
			]),
		);
		const where = { session: VM, device: CONTROLLER };
		const result = await t.caller.files.extract({
			path: join(t.machine, "site.zip"),
			target: "folder",
			onConflict: "ask",
			removeZip: true,
			...where,
		});
		expect(result).toMatchObject({
			status: "done",
			dir: join(t.machine, "site"),
			files: 2,
		});
		expect(readFileSync(join(t.machine, "site/a.txt"), "utf8")).toBe(
			"SECRET CONTENT",
		);
		expect(existsSync(join(t.machine, "site.zip"))).toBe(false);
		expect(t.rows().map((r) => [r.action, r.target])).toEqual([
			[
				"files.extract",
				`vm1:${join(t.machine, "site.zip")} (2 files, 1 folders, 0 skipped, 0 replaced)`,
			],
		]);
		expect(JSON.stringify(t.rows())).not.toContain("SECRET");
		// nothing of this touched the host's own file system
		expect(existsSync(join(t.hostRoot, "site"))).toBe(false);
	});

	test("a device that only watches cannot extract; the machine is never asked", async () => {
		const t = await setup();
		writeFileSync(
			join(t.machine, "site.zip"),
			buildZip([{ name: "a.txt", data: Buffer.from("x") }]),
		);
		await expect(
			t.caller.files.extract({
				path: join(t.machine, "site.zip"),
				target: "folder",
				onConflict: "ask",
				removeZip: false,
				session: VM,
				device: WATCHER,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(existsSync(join(t.machine, "site"))).toBe(false);
	});
});

type Setup = Awaited<ReturnType<typeof setup>>;
/** The two ways into a machine; a change by session is the controller's. */
const WAYS = [
	["UUID", { machine: VM1 }],
	["session", { session: VM, device: CONTROLLER }],
] as const;

/** Every procedure that reads, then every one that changes, on files of `dir`. */
const reads = (t: Setup, where: object, context?: Context) => {
	const caller = context ? appRouter.createCaller(context) : t.caller;
	const path = join(t.machine, "a.txt");
	return [
		() => caller.files.home(where),
		() => caller.files.list({ path: t.machine, ...where }),
		() => caller.files.read({ path, ...where }),
		() =>
			caller.files.archivePrepare({
				dir: t.machine,
				names: ["a.txt"],
				...where,
			}),
	];
};
const changes = (t: Setup, where: object, context?: Context) => {
	const caller = context ? appRouter.createCaller(context) : t.caller;
	const path = join(t.machine, "a.txt");
	const next = join(t.machine, "b.txt");
	return [
		() =>
			caller.files.save({
				path,
				content: "y",
				token: "1:1",
				force: true,
				...where,
			}),
		() => caller.files.create({ path: next, kind: "file", ...where }),
		() => caller.files.rename({ from: path, to: next, ...where }),
		() => caller.files.copy({ from: path, to: next, ...where }),
		() => caller.files.remove({ path, recursive: false, ...where }),
	];
};

describe("files router with a machine by its UUID", () => {
	const put = (t: Setup) => writeFileSync(join(t.machine, "a.txt"), "x");
	const setShells = (t: Setup, level: "hidden" | "view") => {
		const policy = readPolicy(t.ctx.deps.db);
		policy.levels.shells.lan = level;
		writePolicy(t.ctx.deps.db, policy, "owner1", t.clock.now);
	};

	test("`files.machine` says the UUID and the state; a change needs no session and no device", async () => {
		const t = await setup();
		put(t);
		expect(await t.caller.files.machine({ name: "vm1" })).toEqual({
			id: VM1,
			name: "vm1",
			box: "local",
			address: "192.168.1.41",
			user: "devuser",
			state: "ready",
			text: null,
		});
		await t.caller.files.rename({
			from: join(t.machine, "a.txt"),
			to: join(t.machine, "b.txt"),
			machine: VM1,
		});
		expect(readFileSync(join(t.machine, "b.txt"), "utf8")).toBe("x");
		const home = await t.caller.files.home({ machine: VM1 });
		expect(home.machine).toBe("vm1");
		expect(home.places.map((p) => p.label)).toEqual(["Home", "vm1 (/)"]);
	});

	test("the first look of a sign-in into a machine is audited once; asking for its state and a session are not", async () => {
		const t = await setup();
		const opened = () =>
			t.rows().filter((r) => r.action === "files.machine.open");
		await t.caller.files.machine({ name: "vm1" });
		await t.caller.files.list({ path: t.machine, session: VM });
		expect(opened()).toEqual([]);
		await t.caller.files.list({ path: t.machine, machine: VM1 });
		await t.caller.files.list({ path: t.machine, machine: VM1 });
		expect(opened().map((r) => r.target)).toEqual(["vm1"]);
		const again = await signIn(t.auth, PASSWORD, "127.0.0.1", "test", false);
		if (!("session" in again)) throw new Error("expected a session");
		const other = appRouter.createCaller({
			...t.ctx,
			session: again.session,
			csrfHeader: t.csrf.token(again.session.id),
		});
		await other.files.list({ path: t.machine, machine: VM1 });
		expect(opened()).toHaveLength(2);
	});

	test("the gate: sign-in, the transport rule and for a change the CSRF token", async () => {
		const t = await setup();
		put(t);
		const where = { machine: VM1 };
		const state = (context: Context) => () =>
			appRouter.createCaller(context).files.machine({ name: "vm1" });
		const nobody = { ...t.ctx, session: null } as Context;
		for (const call of [state(nobody), ...reads(t, where, nobody)])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		const plain = { ...t.ctx, peer: "192.168.1.20" } as Context;
		for (const call of [state(plain), ...reads(t, where, plain)])
			await expect(call()).rejects.toMatchObject({
				message: TRANSPORT_REFUSED_MESSAGE,
			});
		const forged = { ...t.ctx, csrfHeader: "wrong" } as Context;
		for (const call of changes(t, where, forged))
			await expect(call()).rejects.toMatchObject({
				message: "CSRF token missing or wrong",
			});
		expect(t.vm.started).toBe(0);
	});

	test.each(WAYS)(
		"with Terminals and consoles hidden everything is refused, by %s",
		async (_way, where) => {
			const t = await setup();
			put(t);
			setShells(t, "hidden");
			for (const call of [
				() => t.caller.files.machine({ name: "vm1" }),
				...reads(t, where),
				...changes(t, where),
			])
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(t.vm.started).toBe(0);
		},
	);

	test.each(WAYS)(
		"with Terminals and consoles at view a machine is read and not changed, by %s",
		async (_way, where) => {
			const t = await setup();
			put(t);
			setShells(t, "view");
			for (const call of changes(t, where))
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(t.vm.started).toBe(0);
			await t.caller.files.machine({ name: "vm1" });
			for (const call of reads(t, where)) await call();
			expect(readFileSync(join(t.machine, "a.txt"), "utf8")).toBe("x");
		},
	);

	test.each(WAYS)(
		"the Assistant and an API token are refused and the machine is not asked, by %s",
		async (_way, where) => {
			const t = await setup();
			put(t);
			const assistant = { ...t.ctx, assistant: { chatId: "c1" } } as Context;
			// a token that is live, so that it is the files' own rule that refuses it
			const token = {
				...t.ctx,
				session: { ...t.ctx.session, tokenId: "t1" },
				apiToken: { id: "t1", name: "ci" },
				services: { ...t.ctx.services, apiTokens: { isActive: () => true } },
			} as unknown as Context;
			for (const context of [assistant, token])
				for (const call of [
					() => appRouter.createCaller(context).files.machine({ name: "vm1" }),
					...reads(t, where, context),
					...changes(t, where, context),
				])
					await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(t.vm.started).toBe(0);
		},
	);

	test.each([
		["machine", { machine: VM1 }, `machine ${VM1}:`],
		["session", { session: VM, device: CONTROLLER }, `session ${VM}:`],
		["server", { server: "srv-0a1b2c3d" }, "server srv-0a1b2c3d:"],
	])(
		"a change that is refused is audited as the %s's it named, not as this server's",
		async (_what, where, prefix) => {
			const t = await setup();
			put(t);
			setShells(t, "hidden");
			const caller = t.caller;
			for (const call of [
				...changes(t, where),
				() =>
					caller.files.extract({
						path: join(t.machine, "z.zip"),
						target: "folder",
						onConflict: "ask",
						removeZip: false,
						...where,
					}),
				() =>
					caller.files.archivePrepare({
						dir: t.machine,
						names: ["a.txt"],
						...where,
					}),
			])
				await expect(call()).rejects.toThrow();
			const targets = t.rows().map((r) => r.target ?? "");
			expect(targets).toHaveLength(7);
			for (const target of targets)
				for (const part of target.split(" -> "))
					expect(part.startsWith(`${prefix}${t.machine}`), target).toBe(true);
		},
	);

	test("the ticket of a zip names the machine, so the download is made of its files", async () => {
		const t = await setup();
		put(t);
		const tickets = t.ctx.services.archiveTickets;
		if (!tickets) throw new Error("tickets expected");
		const { ticket } = await t.caller.files.archivePrepare({
			dir: t.machine,
			names: ["a.txt"],
			machine: VM1,
		});
		const session = t.ctx.session?.id ?? "";
		expect(tickets.take(session, ticket)?.where).toEqual({ machine: VM1 });
	});

	test("a share link for a machine's file holds the machine's file, not this server's file of that path", async () => {
		const t = await setup();
		const path = join(t.machine, "a.txt");
		writeFileSync(path, "of the machine");
		mkdirSync(join(t.hostRoot, t.machine), { recursive: true });
		writeFileSync(join(t.hostRoot, path), "of this server");
		let read = "";
		const shareFromFiles = vi.fn(
			async (service: FilesService, file: string, options: object) => {
				const found = await service.read(file, {});
				if (found.kind === "text") read = found.content;
				expect(options).toEqual({});
				return {
					state: "running" as const,
					jobId: "j1",
					copiedBytes: 0,
					totalBytes: 1,
				};
			},
		);
		const drop = { devices: { touch: () => "d1" }, links: { shareFromFiles } };
		await appRouter
			.createCaller({
				...t.ctx,
				services: { ...t.ctx.services, drop: drop as never },
			})
			.drop.links.shareFromFiles({ path, machine: VM1 });
		expect(read).toBe("of the machine");
	});
});

/** A procedure whose input has the `FilesWhere` shape, however it was built. */
function takesFilesWhere(procedure: unknown): boolean {
	type Schema = { shape?: object; unwrap?: () => Schema };
	const inputs = (procedure as { _def: { inputs: Schema[] } })._def.inputs;
	return inputs.some((input) => {
		const object = input.shape ? input : input.unwrap?.();
		const shape = object?.shape;
		return !!shape && "session" in shape && "server" in shape;
	});
}

describe("a call that names a machine is never answered with this server's files", () => {
	/** One call of every procedure that takes `FilesWhere`. A new one belongs here, or this test fails. */
	const calls: Record<
		string,
		(
			caller: ReturnType<typeof appRouter.createCaller>,
			t: Setup,
			where: object,
		) => Promise<unknown>
	> = {
		"files.home": (c, _t, w) => c.files.home(w),
		"files.list": (c, t, w) => c.files.list({ path: t.machine, ...w }),
		"files.stat": (c, t, w) => c.files.stat({ path: at(t), ...w }),
		"files.info": (c, t, w) => c.files.info({ path: at(t), ...w }),
		"files.count": (c, t, w) => c.files.count({ path: t.machine, ...w }),
		"files.read": (c, t, w) => c.files.read({ path: at(t), ...w }),
		"files.tree": (c, t, w) => c.files.tree({ path: t.machine, ...w }),
		"files.grep": (c, t, w) =>
			c.files.grep({ path: t.machine, pattern: "x", ...w }),
		"files.save": (c, t, w) =>
			c.files.save({
				path: at(t),
				content: "y",
				token: "1:1",
				force: true,
				...w,
			}),
		"files.archivePrepare": (c, t, w) =>
			c.files.archivePrepare({ dir: t.machine, names: ["a.txt"], ...w }),
		"files.create": (c, t, w) =>
			c.files.create({ path: join(t.machine, "n"), kind: "file", ...w }),
		"files.extract": (c, t, w) =>
			c.files.extract({
				path: join(t.machine, "z.zip"),
				target: "folder",
				onConflict: "ask",
				removeZip: false,
				...w,
			}),
		"files.copy": (c, t, w) =>
			c.files.copy({ from: at(t), to: join(t.machine, "c"), ...w }),
		"files.rename": (c, t, w) =>
			c.files.rename({ from: at(t), to: join(t.machine, "r"), ...w }),
		"files.remove": (c, t, w) =>
			c.files.remove({ path: at(t), recursive: false, ...w }),
		"drop.links.shareFromFiles": (c, t, w) =>
			c.drop.links.shareFromFiles({ path: at(t), ...w }),
	};
	const at = (t: Setup) => join(t.machine, "a.txt");

	test("the list is every procedure that takes it", () => {
		const found = Object.entries(appRouter._def.procedures)
			.filter(([, procedure]) => takesFilesWhere(procedure))
			.map(([path]) => path);
		expect(found.sort()).toEqual(Object.keys(calls).sort());
	});

	test.each(Object.keys(calls))("%s", async (name) => {
		const t = await setup();
		writeFileSync(at(t), "x");
		writeFileSync(
			join(t.machine, "z.zip"),
			buildZip([{ name: "in.txt", data: Buffer.from("x") }]),
		);
		// this server's file service, which fails the test when it is touched
		const touched: string[] = [];
		const trap = new Proxy(
			{},
			{
				get: (_t, property) => {
					if (property === "then") return undefined;
					touched.push(String(property));
					throw new Error("this server's files were used");
				},
			},
		) as FilesService;
		let asked: FilesService | undefined;
		const drop = {
			devices: { touch: () => "d1" },
			links: {
				shareFromFiles: async (service: FilesService) => {
					asked = service;
					return {
						state: "running",
						jobId: "j1",
						copiedBytes: 0,
						totalBytes: 1,
					};
				},
			},
		};
		const machines = new MachineFiles({
			host: () => trap,
			registry: { get: () => undefined },
			driver: () => t.vm.driver,
			vmsEnabled: () => true,
			maxUploadBytes: 1024,
			machines: () => [
				{ id: VM1, name: "vm1", state: "running", busy: null } as Machine,
			],
			enrolmentOf: () => ({ user: "devuser" }),
		});
		const caller = (served: MachineFiles | undefined) =>
			appRouter.createCaller({
				...t.ctx,
				services: {
					...t.ctx.services,
					files: trap,
					machineFiles: served,
					archiveTickets: new Tickets(),
					drop: drop as never,
				},
			});
		const call = calls[name] as (typeof calls)[string];
		await call(caller(machines), t, { machine: VM1 });
		if (asked) expect(asked.machine).toBe("vm1");
		else expect(new Set(t.vm.calls.map((c) => c[0]))).toEqual(new Set(["vm1"]));
		await expect(
			call(caller(machines), t, { machine: UNKNOWN }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			call(caller(undefined), t, { machine: VM1 }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(touched).toEqual([]);
	});
});
