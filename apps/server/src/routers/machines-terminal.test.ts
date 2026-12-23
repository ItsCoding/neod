import type { SpawnTextPty, TextPty } from "@neo/host";
import { type Machine, type MachineDetail, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit, knownHost } from "../db/schema.js";
import { TerminalAccessService } from "../machines/terminal-access.js";
import { TerminalTargets } from "../terminal/targets.js";
import type { VaultEnv } from "../vault/keys.js";
import { appRouter } from "./index.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const BLOB =
	"AAAAC3NzaC1lZDI1NTE5AAAAIPbrfeNtUF9BKy6j+e7Bo2bsJagL/4OKc3Dj43SY2ksv";
const PASSWORD = "an-actual-vm-password";

let db: Db;
let features: string[];
let csrfOk: boolean;
let machines: Partial<Machine>[];
let wrongPassword: boolean;
let ended: string[];
let spawned: string[][];
let sudoMode: "ok" | "wrong" | "nosudo";
let installWrites: string[];
let enrolledNames: string[];

beforeEach(() => {
	enrolledNames = [];
	sudoMode = "ok";
	installWrites = [];
	nics = [{ source: { kind: "nat" } }];
	freshId = UUID;
	freshIp = "192.168.122.41";
	db = openDb(":memory:");
	runMigrations(db);
	features = ["machines", "terminal", "terminal.vms"];
	csrfOk = true;
	wrongPassword = false;
	ended = [];
	spawned = [];
	machines = [
		{
			id: UUID,
			name: "dev-box",
			box: "local",
			state: "running",
			ip: "192.168.122.41",
		},
	];
	// The vault's default key, as the key procedures would have stored it.
	db.$client
		.prepare(
			"insert into ssh_key (id, name, public_key, private_key_enc, fingerprint, is_default, created_at) values ('k1', 'default', ?, 'x', 'SHA256:abc', 1, 1)",
		)
		.run(`ssh-ed25519 ${BLOB} neo@host`);
});
afterEach(() => db.$client.close());

const fakePty: SpawnTextPty = (_file, args) => {
	spawned.push(args);
	let data: (s: string) => void = () => {};
	let exit: (code: number | null) => void = () => {};
	// The install script (2c.7) is recognised by its sudo prompt text.
	if (args.at(-1)?.includes("neo-sudo:"))
		return {
			onData(cb) {
				data = cb;
				queueMicrotask(() => data("neo-sudo:"));
			},
			onExit(cb) {
				exit = cb;
			},
			write(text) {
				installWrites.push(text);
				queueMicrotask(() => {
					if (sudoMode === "ok") {
						data("neo-tmux:ok\r\n");
						exit(0);
					} else if (sudoMode === "wrong") {
						data("\r\nSorry, try again.\r\nneo-sudo:");
					} else {
						data("\r\ndevuser is not in the sudoers file.\r\n");
						exit(1);
					}
				});
			},
			kill() {
				exit(null);
			},
		} satisfies TextPty;
	return {
		onData(cb) {
			data = cb;
			queueMicrotask(() => data("user@x's password: "));
		},
		onExit(cb) {
			exit = cb;
		},
		write() {
			queueMicrotask(() => {
				if (wrongPassword) {
					data("Permission denied, please try again.\r\n");
					exit(255);
				} else {
					data("neo-enrol:tmux=no\r\nneo-enrol:ok\r\n");
					exit(0);
				}
			});
		},
		kill() {},
	} satisfies TextPty;
};

let nics: { source: { kind: string } }[];
/** What the machine's box answers right now, beside what the list remembers. */
let freshId: string;
let freshIp: string | null;
/** What the driver lists (every box apart); null: the same as the panel's list, which holds one entry per name. */
let driverList: Machine[] | null = null;
afterEach(() => {
	driverList = null;
});

function context(): Context {
	const vault: VaultEnv = { db, dataKey: Buffer.alloc(32, 1), now: () => 5 };
	const targets = new TerminalTargets({
		db,
		machines: () => machines as Machine[],
	});
	const access = new TerminalAccessService({
		db,
		targets,
		machines: () => machines as Machine[],
		vault,
		identity: {
			async open() {
				return {
					keyFile: "/nowhere",
					knownHostsFile: "/nowhere",
					async dispose() {},
				};
			},
		},
		registry: { endTarget: (t) => void ended.push(t) },
		clock: () => 1000,
		tmuxConf: async () => "set -g status off\n",
		spawnPty: fakePty,
		timeoutMs: 500,
		onEnrolled: (m) => void enrolledNames.push(m.name),
		detail: async () =>
			({ id: freshId, nics }) as Pick<MachineDetail, "id" | "nics">,
		address: async () => freshIp,
		machinesAll: async () => driverList ?? (machines as Machine[]),
	});
	return {
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "10.1.1.1",
		network: "lan",
		services: { terminalAccess: access },
		deps: {
			db,
			clock: () => 1000,
			config: { features },
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	} as unknown as Context;
}

const caller = () => appRouter.createCaller(context());
const input = { name: "dev-box", user: "devuser", password: PASSWORD };
const code = (error: unknown): string | undefined => {
	if (error instanceof NeoError) return error.code;
	const cause = (error as { cause?: unknown }).cause;
	return cause instanceof NeoError ? cause.code : undefined;
};
const failure = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) => error,
	);

describe("machines.terminal", () => {
	test("a machine on the NAT network of another box is refused before the password goes anywhere", async () => {
		// its address is one of that box's own network: from here it is nothing, or another machine
		machines = [{ ...machines[0], box: "box-0000b0b2" }];
		const error = await failure(caller().machines.terminal.enroll(input));
		expect(code(error)).toBe("CONFLICT");
		expect((error as Error).message).toBe(
			"dev-box has a network card that is not on the LAN bridge of its box, so neod may not reach it from here. Connect it to the LAN bridge in its hardware settings, restart it, and try again",
		);
		expect(spawned).toEqual([]);
		// any card that is not on a bridge, not only a NAT one
		nics = [{ source: { kind: "bridge" } }, { source: { kind: "other" } }];
		expect(code(await failure(caller().machines.terminal.enroll(input)))).toBe(
			"CONFLICT",
		);
		expect(spawned).toEqual([]);
	});

	test.each([
		[
			"another machine answers to the name",
			() => {
				freshId = "6b1f0c2e-3d5a-4f6b-9a0e-000000000000";
			},
			/Another machine answers to the name dev-box/,
		],
		[
			"the box has another address for it now",
			() => {
				freshIp = "192.168.122.99";
			},
			/dev-box has the address 192\.168\.122\.99 now, not 192\.168\.122\.41/,
		],
		[
			"the box answers no address for it",
			() => {
				freshIp = null;
			},
			/cannot read the address of dev-box.*Try again in a moment, or install the guest agent in it$/,
		],
		[
			"two machines have the name",
			() => {
				// the panel's list keeps one of them; only the driver's list has both
				driverList = [
					...(machines as Machine[]),
					{ ...(machines[0] as Machine), box: "local" },
				];
			},
			/Two machines are named dev-box/,
		],
	])("no password goes out when %s", async (_, change, text) => {
		machines = [{ ...machines[0], box: "box-0000b0b2" }];
		nics = [{ source: { kind: "bridge" } }];
		change();
		const error = await failure(caller().machines.terminal.enroll(input));
		expect(code(error)).toBe("CONFLICT");
		expect((error as Error).message).toMatch(text);
		expect(spawned).toEqual([]);
	});

	test("a machine of another box on the LAN bridge, and one of this box on NAT, are set up", async () => {
		await caller().machines.terminal.enroll(input);
		machines = [{ ...machines[0], box: "box-0000b0b2" }];
		nics = [{ source: { kind: "bridge" } }];
		await caller().machines.terminal.enroll(input);
		expect(spawned).toHaveLength(2);
	});

	test("status before and after the enrolment", async () => {
		expect(
			await caller().machines.terminal.status({ name: "dev-box" }),
		).toEqual({ enrolled: false, user: null, tmux: null });
		const done = await caller().machines.terminal.enroll(input);
		expect(done).toEqual({ enrolled: true, user: "devuser", tmux: false });
		// Whether tmux was there is stored, so another process (a restart of neo) knows it too.
		expect(
			await caller().machines.terminal.status({ name: "dev-box" }),
		).toEqual({ enrolled: true, user: "devuser", tmux: false });
	});

	test("a finished enrolment tells Maintenance, a failed one does not", async () => {
		wrongPassword = true;
		await failure(caller().machines.terminal.enroll(input));
		expect(enrolledNames).toEqual([]);
		wrongPassword = false;
		await caller().machines.terminal.enroll(input);
		expect(enrolledNames).toEqual(["dev-box"]);
	});

	test("the enrolment is audited with the machine, the account and the host key but never the password", async () => {
		await caller().machines.terminal.enroll(input);
		const rows = db.select().from(audit).all();
		const row = rows.find((r) =>
			r.action.startsWith("machine.terminal.enroll"),
		);
		expect(row).toMatchObject({
			actor: "owner-1",
			target: "dev-box",
			ip: "10.1.1.1",
		});
		expect(row?.action).toContain("devuser");
		expect(JSON.stringify(rows)).not.toContain(PASSWORD);
		expect(JSON.stringify(spawned)).not.toContain(PASSWORD);
	});

	test("enroll needs CSRF; status needs only a session", async () => {
		csrfOk = false;
		expect(code(await failure(caller().machines.terminal.enroll(input)))).toBe(
			"FORBIDDEN",
		);
		expect(code(await failure(caller().machines.terminal.remove(input)))).toBe(
			"FORBIDDEN",
		);
		expect(spawned).toHaveLength(0);
		expect(
			await caller().machines.terminal.status({ name: "dev-box" }),
		).toMatchObject({ enrolled: false });
	});

	test("everything needs terminal.vms", async () => {
		features = ["machines", "terminal"];
		for (const call of [
			() => caller().machines.terminal.status({ name: "dev-box" }),
			() => caller().machines.terminal.enroll(input),
			() => caller().machines.terminal.remove({ name: "dev-box" }),
		])
			expect(code(await failure(call()))).toBe("UNAVAILABLE");
	});

	test("a hostile user name or machine name is refused by the schema before anything runs", async () => {
		for (const over of [
			{ user: "root; reboot" },
			{ user: "-oProxyCommand=x" },
			{ user: "Sam" },
			{ name: "Dev Box" },
			{ name: "../x" },
			{ password: "" },
			{ password: "x".repeat(1025) },
		])
			await expect(
				caller().machines.terminal.enroll({ ...input, ...over }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(spawned).toHaveLength(0);
	});

	test("a stopped machine, a machine without an address and an unknown one are refused without ssh", async () => {
		machines = [{ id: UUID, name: "dev-box", state: "stopped", ip: null }];
		expect(code(await failure(caller().machines.terminal.enroll(input)))).toBe(
			"CONFLICT",
		);
		machines = [{ id: UUID, name: "dev-box", state: "running", ip: null }];
		expect(code(await failure(caller().machines.terminal.enroll(input)))).toBe(
			"CONFLICT",
		);
		machines = [];
		expect(code(await failure(caller().machines.terminal.enroll(input)))).toBe(
			"NOT_FOUND",
		);
		expect(spawned).toHaveLength(0);
	});

	test("a wrong password is INVALID, nothing is stored; the fifth wrong one blocks that address for a while", async () => {
		wrongPassword = true;
		const context1 = context();
		const call = () =>
			appRouter.createCaller(context1).machines.terminal.enroll(input);
		for (let i = 0; i < 5; i++)
			expect(code(await failure(call()))).toBe("INVALID");
		expect(
			db.$client
				.prepare("select count(*) from vm_terminal_target")
				.pluck()
				.get(),
		).toBe(0);
		// The sixth is refused before ssh starts.
		const before = spawned.length;
		expect(code(await failure(call()))).toBe("FORBIDDEN");
		expect(spawned).toHaveLength(before);
	});

	test("a deleted machine takes its enrolment and host keys with it; a new machine of that name enrols cleanly", async () => {
		const ctx = context();
		const hostKey = (uuid: string) => ({
			host: `neo-vm-${uuid}`,
			port: 22,
			keyType: "ssh-ed25519",
			fingerprint: "SHA256:x",
			publicKey: `ssh-ed25519 ${BLOB}`,
			firstSeenAt: 1,
		});
		const call = () => appRouter.createCaller(ctx);
		await call().machines.terminal.enroll(input);
		db.insert(knownHost).values(hostKey(UUID)).run();
		ctx.services.terminalAccess?.machineDeleted(
			{ id: UUID, name: "dev-box" },
			{ actor: "owner-1" },
		);
		expect(db.select().from(knownHost).all()).toEqual([]);
		expect(ended).toEqual(["dev-box"]);
		const rows = () =>
			db.$client.prepare("select count(*) from vm_terminal_target").pluck();
		expect(rows().get()).toBe(0);
		// The same name, a new machine: enrolment works and "Remove" finds the new row.
		const NEW = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
		machines = [
			{
				id: NEW,
				name: "dev-box",
				box: "local",
				state: "running",
				ip: "192.168.122.50",
			},
		];
		await call().machines.terminal.enroll(input);
		expect(rows().get()).toBe(1);
		await call().machines.terminal.remove({ name: "dev-box" });
		expect(rows().get()).toBe(0);
	});

	test("a row left by an older delete does not block a new machine of that name, and its host keys go", async () => {
		await caller().machines.terminal.enroll(input);
		db.insert(knownHost)
			.values({
				host: `neo-vm-${UUID}`,
				port: 22,
				keyType: "ssh-ed25519",
				fingerprint: "SHA256:x",
				publicKey: `ssh-ed25519 ${BLOB}`,
				firstSeenAt: 1,
			})
			.run();
		const NEW = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
		machines = [
			{
				id: NEW,
				name: "dev-box",
				box: "local",
				state: "running",
				ip: "192.168.122.50",
			},
		];
		expect(await caller().machines.terminal.enroll(input)).toMatchObject({
			enrolled: true,
		});
		expect(
			db.$client
				.prepare("select count(*) from vm_terminal_target")
				.pluck()
				.get(),
		).toBe(1);
		expect(db.select().from(knownHost).all()).toEqual([]);
	});

	test("remove forgets the enrolment and the machine's host keys, drops its sessions from the list, and says it is gone", async () => {
		await caller().machines.terminal.enroll(input);
		db.insert(knownHost)
			.values({
				host: `neo-vm-${UUID}`,
				port: 22,
				keyType: "ssh-ed25519",
				fingerprint: "SHA256:x",
				publicKey: `ssh-ed25519 ${BLOB}`,
				firstSeenAt: 1,
			})
			.run();
		const removed = await caller().machines.terminal.remove({
			name: "dev-box",
		});
		expect(removed).toEqual({ enrolled: false, user: null, tmux: null });
		expect(ended).toEqual(["dev-box"]);
		expect(db.select().from(knownHost).all()).toEqual([]);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("machine.terminal.remove");
		expect(
			code(
				await failure(caller().machines.terminal.remove({ name: "dev-box" })),
			),
		).toBe("NOT_FOUND");
	});
});

describe("machines.terminal.installTmux", () => {
	const install = { name: "dev-box", password: PASSWORD };

	test("installs tmux with the sudo password typed once, remembers it, audits it, and the password is nowhere else", async () => {
		await caller().machines.terminal.enroll(input);
		spawned = [];
		const done = await caller().machines.terminal.installTmux(install);
		expect(done).toEqual({ enrolled: true, user: "devuser", tmux: true });
		expect(installWrites).toEqual([`${PASSWORD}\n`]);
		// Another process of neo (a restart) reads the stored flag.
		expect(
			await caller().machines.terminal.status({ name: "dev-box" }),
		).toMatchObject({ tmux: true });
		const rows = db.select().from(audit).all();
		expect(
			rows.find((r) => r.action.startsWith("machine.terminal.install-tmux")),
		).toMatchObject({
			actor: "owner-1",
			target: "dev-box",
			action: "machine.terminal.install-tmux devuser installed",
		});
		expect(JSON.stringify(rows)).not.toContain(PASSWORD);
		expect(JSON.stringify(spawned)).not.toContain(PASSWORD);
	});

	test("needs CSRF, terminal.vms, and an enrolled running machine; nothing starts otherwise", async () => {
		await caller().machines.terminal.enroll(input);
		spawned = [];
		csrfOk = false;
		expect(
			code(await failure(caller().machines.terminal.installTmux(install))),
		).toBe("FORBIDDEN");
		csrfOk = true;
		features = ["machines", "terminal"];
		expect(
			code(await failure(caller().machines.terminal.installTmux(install))),
		).toBe("UNAVAILABLE");
		features = ["machines", "terminal", "terminal.vms"];
		machines = [{ id: UUID, name: "dev-box", state: "stopped", ip: null }];
		expect(
			code(await failure(caller().machines.terminal.installTmux(install))),
		).toBe("CONFLICT");
		machines = [
			{ id: UUID, name: "dev-box", state: "running", ip: "192.168.122.41" },
		];
		await caller().machines.terminal.remove({ name: "dev-box" });
		expect(
			code(await failure(caller().machines.terminal.installTmux(install))),
		).toBe("CONFLICT");
		expect(spawned).toHaveLength(0);
	});

	test("a hostile machine name or password is refused by the schema", async () => {
		for (const over of [
			{ name: "Dev Box" },
			{ name: "../x" },
			{ password: "" },
			{ password: "x".repeat(1025) },
		])
			await expect(
				caller().machines.terminal.installTmux({ ...install, ...over }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("a wrong sudo password is INVALID, answered once, counted by the enrolment's rate limit, and the flag is not changed", async () => {
		await caller().machines.terminal.enroll(input);
		sudoMode = "wrong";
		const ctx = context();
		const call = () =>
			appRouter.createCaller(ctx).machines.terminal.installTmux(install);
		for (let i = 0; i < 5; i++)
			expect(code(await failure(call()))).toBe("INVALID");
		expect(installWrites).toHaveLength(5);
		expect(
			await caller().machines.terminal.status({ name: "dev-box" }),
		).toMatchObject({ tmux: false });
		const before = spawned.length;
		expect(code(await failure(call()))).toBe("FORBIDDEN");
		expect(spawned).toHaveLength(before);
		expect(JSON.stringify(db.select().from(audit).all())).not.toContain(
			PASSWORD,
		);
	});

	test("a user without sudo rights gets the sentence and the failure is audited with the code only", async () => {
		await caller().machines.terminal.enroll(input);
		sudoMode = "nosudo";
		const error = await failure(
			caller().machines.terminal.installTmux(install),
		);
		expect(code(error)).toBe("CONFLICT");
		expect(String((error as Error).message)).toContain(
			"devuser cannot use sudo; install tmux as root in dev-box",
		);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("machine.terminal.install-tmux devuser failed (CONFLICT)");
	});

	test("two installs at once in one machine: the second is refused", async () => {
		await caller().machines.terminal.enroll(input);
		const ctx = context();
		const run = () =>
			appRouter.createCaller(ctx).machines.terminal.installTmux(install);
		const first = run();
		expect(code(await failure(run()))).toBe("CONFLICT");
		await first;
	});
});
