import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLoginGates, createRealTerminal } from "@neo/host";
import { PasswordRefusal, type SessionId, TerminalSession } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { TerminalResolvers } from "../boxes/terminal.js";
import { terminalSession } from "../db/schema.js";
import { TerminalRegistry } from "../terminal/registry.js";
import { ServerTerminalTargets } from "./targets.js";
import { hostKey, PASSWORD, servers, WHO } from "./test-support.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

/** A pty that stays open; nothing is read from it. */
const fakePty = () => {
	const events = new EventEmitter();
	let running = true;
	return {
		pid: 4242,
		// the shell shows its prompt at once
		onData: (fn: (chunk: Buffer) => void) => {
			setImmediate(() => fn(Buffer.from("$ ")));
			return { dispose() {} };
		},
		onExit: (fn: (e: { exitCode: number }) => void) => {
			events.on("exit", fn);
			return { dispose() {} };
		},
		write() {},
		resize() {},
		kill: () => {
			running = false;
			events.emit("exit", { exitCode: 0 });
		},
		running: () => running,
	};
};

/** As ssh does once a login is taken: the file its config's `LocalCommand` names, for each hop. */
const loggedIn = (args: string[]) => {
	const dir = dirname(args[args.indexOf("-F") + 1] ?? "");
	for (const hop of ["dest", "jump"]) writeFileSync(join(dir, `${hop}.in`), "");
};

/**
 * The real terminal driver over the real resolver of the servers, with every way of starting a program counted: what is not in
 * `started` was not started.
 */
function rig() {
	const t = servers();
	cleanup.push(t.close);
	const runtime = mkdtempSync("/tmp/neo-srv-t-");
	cleanup.push(() => rmSync(runtime, { recursive: true, force: true }));
	const targets = new ServerTerminalTargets({
		store: t.store,
		connections: t.connections,
		clock: () => t.clock.now,
	});
	const started: string[][] = [];
	/** Every ssh that got a terminal of its own, with whether it still runs. */
	const shells: ReturnType<typeof fakePty>[] = [];
	/** What the next programs end with: a test sets it to fail them. */
	const ssh: {
		code: number;
		stderr: string;
		held?: Promise<void>;
		/** The password is refused at the question for one session by name. */
		denyHas?: boolean;
	} = {
		code: 0,
		stderr: "",
	};
	const driver = createRealTerminal({
		loginUser: "user",
		// for the host's own sessions, which the list asks for first
		identity: {
			open: async () => ({
				keyFile: "/nowhere/key",
				knownHostsFile: "/nowhere/known_hosts",
				dispose: async () => {},
			}),
		},
		resolver: new TerminalResolvers(undefined, undefined, targets),
		pinnedKeyDir: runtime,
		tmuxConf: async () => null,
		gates: createLoginGates(),
		exec: async (_file, args) => {
			// the host's own list is not a saved server's
			if (args.some((a) => a.endsWith("localhost")))
				return { code: 0, stdout: "", stderr: "" };
			started.push(args);
			await ssh.held;
			if (ssh.denyHas && args.some((a) => a.includes("has-session")))
				return {
					code: 255,
					stdout: "",
					stderr: "user@192.168.1.50: Permission denied (password).\r\n",
				};
			if (ssh.code === 0) loggedIn(args);
			// the server's tmux has no session: asked for one by name, it says so
			if (ssh.code === 0 && args.some((a) => a.includes("has-session")))
				return { code: 1, stdout: "", stderr: "can't find session: neo-x\n" };
			return {
				code: ssh.code,
				stdout: ssh.code === 0 ? "neod-login:ok\n" : "",
				stderr: ssh.stderr,
			};
		},
		spawnPty: ((_file: string, args: string[]) => {
			started.push(args);
			if (ssh.code === 0) loggedIn(args);
			const pty = fakePty();
			shells.push(pty);
			return pty;
		}) as never,
		spawnProcess: () => {
			throw new Error("no piped process is expected here");
		},
	});
	const registry = new TerminalRegistry({
		db: t.db,
		driver,
		user: "tester",
		userFor: (target) => targets.userOf(target),
		clock: () => t.clock.now,
		serverBlocked: (target) => targets.blocked(target),
		noteSession: (target, error) => targets.noteSession(target, error),
	});
	/** A running session of a server in the list, as one kept in tmux. */
	const session = (target: string, id = "abcdefghij") => {
		t.db
			.insert(terminalSession)
			.values({
				id,
				name: "work",
				target,
				user: "user",
				cwd: "/",
				createdAt: t.clock.now - 1,
				lastActivityAt: t.clock.now,
				paneCommand: null,
				scrollbackLines: 1000,
			})
			.run();
		return id as SessionId;
	};
	const attach = (target: string, id = "abcdefghij" as SessionId) =>
		driver.attach(id, {
			target,
			mode: "control",
			cols: 80,
			rows: 24,
		});
	return {
		...t,
		targets,
		driver,
		registry,
		started,
		ssh,
		session,
		attach,
		shells,
		runtime,
	};
}

describe("resolve", () => {
	test("hands the driver the pinned endpoint, the names and where sessions live", async () => {
		const t = rig();
		const jump = await t.bastion();
		const web = await t.withPassword({ jumpId: jump.id });
		const at = await t.targets.resolve(web.id);
		expect(at).toMatchObject({
			host: "192.168.1.50",
			port: 22,
			user: "user",
			hostKeyAlias: null,
			server: {
				keep: "tmux",
				label: "web-02",
				jumpLabel: "bastion",
				endpoint: {
					hostKey: hostKey("a").key,
					signIn: { kind: "password", gate: `${web.id}/1` },
					jump: {
						address: "bastion.example.com",
						signIn: { kind: "password", gate: `${jump.id}/1` },
					},
				},
			},
		});
		const signIn = at.server?.endpoint.signIn;
		if (signIn?.kind !== "password") throw new Error("password");
		expect(signIn.password()).toBe(PASSWORD);
		expect(JSON.stringify(at)).not.toContain("PLANTED");
	});

	test("kept in neod when the owner says so or tmux is known to be missing", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		const keep = async () => (await t.targets.resolve(web.id)).server?.keep;
		expect(await keep()).toBe("tmux");
		t.targets.tmuxMissing(web.id);
		expect(await keep()).toBe("neod");
		expect(t.service.get(web.id).tmux).toBe(false);
		// for want of tmux: sessions from before may still run there
		const noTmux = async () => (await t.targets.resolve(web.id)).server?.noTmux;
		expect(await noTmux()).toBe(true);
		t.store.update(web.id, { tmuxPresent: true, keep: "neod" });
		expect(await keep()).toBe("neod");
		expect(await noTmux()).toBeUndefined();
	});

	test("an answer to the session list counts as reached only when the server was asked", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		const last = () => t.service.get(web.id).last;
		t.targets.noteListed(web.id, new Error("ssh down"));
		expect(last()).toMatchObject({ ok: false });
		// without tmux there, the list is neod's own shells: no ssh was made for it
		t.targets.tmuxMissing(web.id);
		t.targets.noteListed(web.id);
		expect(last()).toMatchObject({ ok: false });
		t.store.update(web.id, { tmuxPresent: true });
		t.targets.noteListed(web.id);
		expect(last()).toMatchObject({ ok: true });
	});

	test("refuses, and says why on the server's row: no trusted key, no jump host, nothing saved", async () => {
		const t = rig();
		const jump = await t.bastion();
		const web = await t.withPassword({ jumpId: jump.id });
		await t.service.update({ id: web.id, port: 2222 }, WHO);
		await expect(t.targets.resolve(web.id)).rejects.toThrow(
			"Trust web-02's host key first (Servers › web-02).",
		);
		expect(t.service.get(web.id).last).toMatchObject({
			ok: false,
			text: "Trust web-02's host key first (Servers › web-02).",
		});
		await t.service.trustHostKey(
			{ id: web.id, fingerprint: hostKey("a").fingerprint },
			WHO,
		);
		await expect(t.targets.resolve(web.id)).rejects.toThrow(
			"neod is not signed in to web-02.",
		);
		t.store.update(web.id, { jumpId: "srv-00000000" });
		await expect(t.targets.resolve(web.id)).rejects.toThrow(
			"There is no such server",
		);
		await expect(t.targets.resolve("srv-00000000")).rejects.toThrow(
			"There is no such server",
		);
		expect(t.started).toEqual([]);
	});

	test("the list of targets: the name, how the last use went, the colour and the jump host", async () => {
		const t = rig();
		const jump = await t.bastion();
		const web = await t.withPassword({ jumpId: jump.id, colour: "red" });
		t.store.update(jump.id, { lastOk: false });
		expect(await t.targets.targets()).toEqual([
			{
				id: jump.id,
				label: "bastion",
				kind: "server",
				state: "unreachable",
				colour: "blue",
			},
			{
				id: web.id,
				label: "web-02",
				kind: "server",
				state: "available",
				colour: "red",
				via: "bastion",
			},
		]);
	});
});

describe("TerminalResolvers", () => {
	test("a server id goes to the servers, a name with no server of that id to the machines", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		const asked: string[] = [];
		const resolvers = new TerminalResolvers(
			{
				resolve: async (target) => {
					asked.push(target);
					return {
						host: "10.0.0.5",
						port: 22,
						user: "vm",
						hostKeyAlias: null,
					};
				},
				targets: async () => [],
				tmuxMissing: (target) => asked.push(`tmux ${target}`),
			},
			undefined,
			t.targets,
		);
		expect((await resolvers.resolve(web.id)).user).toBe("user");
		// a machine that is named like a server's id
		await resolvers.resolve("srv-ffffffff");
		resolvers.tmuxMissing(web.id);
		resolvers.tmuxMissing("vm1");
		expect(asked).toEqual(["srv-ffffffff", "tmux vm1"]);
		expect((await resolvers.targets()).map((x) => x.id)).toEqual([web.id]);
	});
});

describe("a marked password starts nothing", () => {
	test.each(PasswordRefusal.options)(
		"%s: ten reconnects of a tab and three rounds of the list start no ssh",
		async (reason) => {
			const t = rig();
			const web = await t.withPassword();
			const id = t.session(web.id);
			t.connections.endpoint(t.store.require(web.id)).report({
				hop: "dest",
				result: "refused",
				reason,
			});
			for (let i = 0; i < 10; i += 1)
				await expect(t.attach(web.id)).rejects.toThrow("web-02");
			for (let i = 0; i < 3; i += 1) {
				await t.registry.reconcile();
				t.clock.now += 30_000;
			}
			expect(t.started).toEqual([]);
			// its sessions stay as they are
			expect(t.registry.get(id)?.state).toBe("running");
			expect(t.registry.unreachable().has(web.id)).toBe(true);

			t.service.retryPassword(web.id, WHO);
			await t.attach(web.id);
			// the login check first, alone, then the session
			expect(t.started[0]?.at(-1)).toContain("neod-login:ok");
			expect(
				t.started.filter((a) => a.at(-1)?.includes("neod-login:ok")),
			).toHaveLength(1);
		},
	);

	test("a refused login stops the next ones at once, also the list's", async () => {
		const t = rig();
		const web = await t.withPassword();
		t.session(web.id);
		t.ssh.code = 255;
		t.ssh.stderr = "user@192.168.1.50: Permission denied (password).\r\n";
		// the fake asks no askpass, so ssh says the server took no password
		await expect(t.attach(web.id)).rejects.toThrow("web-02");
		expect(t.started).toHaveLength(1);
		expect(t.service.get(web.id).refused?.by).toBe("dest");
		for (let i = 0; i < 5; i += 1)
			await expect(t.attach(web.id)).rejects.toThrow("web-02");
		await t.registry.reconcile();
		expect(t.started).toHaveLength(1);
	});

	// a session ends only on tmux's own word, and asking for it must not send a refused password again
	test("a password refused at the question for one session keeps it, and nothing more is asked", async () => {
		const t = rig();
		const web = await t.withPassword();
		t.session(web.id);
		t.ssh.denyHas = true;
		await t.registry.reconcile();
		const started = t.started.length;
		expect(t.started.at(-1)?.join(" ")).toContain("has-session");
		expect(t.service.get(web.id).refused?.by).toBe("dest");
		for (let i = 0; i < 3; i += 1) {
			t.clock.now += 3_600_000;
			await t.registry.reconcile();
		}
		expect(t.started).toHaveLength(started);
		const session = t.registry.get("abcdefghij");
		expect(session?.state).toBe("running");
		expect(session?.answering).toBeUndefined();
	});

	test("a jump host's password blocks every server behind it, and entering it once frees them all", async () => {
		const t = rig();
		const jump = await t.bastion();
		const web = await t.withPassword({ jumpId: jump.id });
		const db1 = await t.service.add(
			t.addInput({
				name: "db-01",
				address: "192.168.1.51",
				jumpId: jump.id,
			}),
			WHO,
		);
		t.session(web.id, "aaaaaaaaaa");
		t.session(db1.id, "bbbbbbbbbb");
		t.connections.endpoint(t.store.require(web.id)).report({
			hop: "jump",
			result: "refused",
			reason: "password",
		});
		for (const id of [web.id, db1.id])
			await expect(t.attach(id)).rejects.toThrow(
				/^bastion refused the saved password for jumper\./,
			);
		await t.registry.reconcile();
		expect(t.started).toEqual([]);
		await t.service.setPassword(
			{ id: jump.id, password: "pw-JUMP-PLANTED-41b2" },
			WHO,
		);
		await t.attach(web.id, "aaaaaaaaaa" as SessionId);
		await t.attach(db1.id, "bbbbbbbbbb" as SessionId);
		expect(t.started.length).toBeGreaterThan(1);
	});
});

describe("a session kept in neod when its server goes or changes", () => {
	const kept = async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		t.store.update(web.id, { keep: "neod" });
		return { t, web };
	};

	test("ending the server's sessions ends the ssh and its key file, and Kill has nothing left to do", async () => {
		const { t, web } = await kept();
		const { id } = await t.registry.create({ target: web.id });
		expect(t.shells.map((pty) => pty.running())).toEqual([true]);
		t.registry.endTarget(web.id);
		expect(t.shells.map((pty) => pty.running())).toEqual([false]);
		await t.driver.drain?.();
		expect(readdirSync(t.runtime)).toEqual([]);
		expect(t.registry.get(id)?.state).toBe("ended");
		await t.registry.kill(id as SessionId);
		expect(await t.driver.list(web.id)).toEqual([]);
	});

	test("ending only what neod keeps leaves a tmux session in the list and on the server", async () => {
		const { t, web } = await kept();
		const inNeod = await t.registry.create({ target: web.id });
		const inTmux = t.session(web.id);
		const before = t.started.length;
		t.registry.endKept(web.id);
		expect(t.registry.get(inNeod.id)?.state).toBe("ended");
		expect(t.registry.get(inTmux)?.state).toBe("running");
		expect(t.shells.map((pty) => pty.running())).toEqual([false]);
		// nothing was sent to the server for it
		expect(t.started).toHaveLength(before);
	});

	test("one that is being opened meanwhile is ended too, and not listed", async () => {
		const { t, web } = await kept();
		const opening = t.registry.create({ target: web.id });
		t.registry.endKept(web.id);
		await expect(opening).rejects.toThrow(
			"The server was changed while the session was opened. Try again.",
		);
		expect(t.shells.map((pty) => pty.running())).not.toContain(true);
		expect(t.registry.list()).toEqual([]);
	});
});

describe("what a server's answers may do to the session list", () => {
	/** A registry over a driver that lists what the test says, for the host nothing. */
	const listing = (t: ReturnType<typeof rig>, of: () => string[]) =>
		new TerminalRegistry({
			db: t.db,
			driver: {
				list: async (target?: string) =>
					target === undefined
						? []
						: of().map((id) => ({
								id,
								name: `neo-${id}`,
								createdAt: t.clock.now,
								attachedClients: 0,
								paneCommand: "sh",
								cwd: "/",
							})),
				// an id of an earlier round is gone: tmux says so
				has: async () => "no-session",
				adopt: async () => {
					throw new Error("nothing is adopted here");
				},
			} as never,
			user: "tester",
			clock: () => t.clock.now,
		});

	test("new ids every round do not grow it without end", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		const kept = t.session(web.id);
		let round = 0;
		const registry = listing(t, () => {
			round += 1;
			return [
				kept,
				...Array.from({ length: 150 }, (_, i) =>
					`r${round}s${i}`.padEnd(10, "x"),
				),
			];
		});
		for (let i = 0; i < 4; i += 1) {
			await registry.reconcile();
			t.clock.now += 30_000;
		}
		expect(registry.list().length).toBeLessThanOrEqual(200);
		expect(registry.get(kept)?.state).toBe("running");
	});

	// many may stand behind one jump host, whose sshd drops connections that come all at once
	test("at most five servers are asked at a time", async () => {
		const t = rig();
		for (let i = 0; i < 12; i += 1)
			t.session(`srv-${String(i).padStart(8, "0")}`, `s${i}`.padEnd(10, "x"));
		let running = 0;
		let most = 0;
		let asked = 0;
		const registry = new TerminalRegistry({
			db: t.db,
			driver: {
				list: async (target?: string) => {
					if (target === undefined) return [];
					asked += 1;
					running += 1;
					most = Math.max(most, running);
					await new Promise((resolve) => setTimeout(resolve, 10));
					running -= 1;
					return [];
				},
			} as never,
			user: "tester",
			clock: () => t.clock.now,
		});
		await registry.reconcile();
		expect({ asked, most }).toEqual({ asked: 12, most: 5 });
	});

	test("a session made while its server is asked is not added a second time", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		const kept = t.session(web.id);
		const made = "bcdefghijk";
		const registry = listing(t, () => {
			t.session(web.id, made);
			return [kept, made];
		});
		await registry.reconcile();
		expect(registry.unreachable().has(web.id)).toBe(false);
		expect(registry.get(made)?.state).toBe("running");
	});

	test("a stored row with values no session has does not break the list", () => {
		const t = rig();
		t.session("srv-0a1b2c3d");
		t.db
			.update(terminalSession)
			.set({
				name: "",
				createdAt: 1e23,
				lastActivityAt: 1.5,
				cwd: `/a\u0007${"b".repeat(9000)}`,
				paneCommand: "x\u001b[2J".repeat(100),
			})
			.run();
		const [row] = z.array(TerminalSession).parse(listing(t, () => []).list());
		expect(row).toMatchObject({ createdAt: 0, lastActivityAt: 0 });
		expect(row?.name).not.toBe("");
		expect(row?.cwd.length).toBeLessThanOrEqual(4096);
	});
});

describe("the session list", () => {
	test("asks only servers that have running sessions", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		await t.service.add(
			t.addInput({ name: "db-01", address: "192.168.1.51" }),
			WHO,
		);
		await t.registry.reconcile();
		expect(t.started).toEqual([]);
		t.session(web.id);
		await t.registry.reconcile();
		expect(t.started).toHaveLength(2);
		expect(t.started[0]?.join(" ")).toContain("list-sessions");
		expect(t.started[1]?.join(" ")).toContain("has-session");
		// tmux did not list it and, asked by name, does not have it: it has ended, and the server is not asked again
		expect(t.registry.get("abcdefghij")?.state).toBe("ended");
		await t.registry.reconcile();
		expect(t.started).toHaveLength(2);
	});

	test("a server that cannot be reached keeps its sessions and is asked again later and later", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		t.session(web.id);
		t.ssh.code = 255;
		t.ssh.stderr =
			"ssh: connect to host 192.168.1.50 port 22: Connection timed out";
		/** Rounds of the list every 30 s; the times at which the server was asked. */
		const asked: number[] = [];
		for (let second = 0; second <= 2700; second += 30) {
			const before = t.started.length;
			await t.registry.reconcile();
			if (t.started.length > before) asked.push(second);
			t.clock.now += 30_000;
		}
		expect(asked).toEqual([0, 30, 90, 210, 450, 930, 1530, 2130]);
		expect(t.registry.get("abcdefghij")?.state).toBe("running");
		expect(t.registry.unreachable().has(web.id)).toBe(true);
		// letting the tabs go (a change of the server) asks again at once
		t.registry.closeTarget(web.id);
		const before = t.started.length;
		await t.registry.reconcile();
		expect(t.started.length).toBe(before + 1);
		// waiting again; a Test that signs in says the server is there, and the registry is told (`sessions` here only records)
		await t.registry.reconcile();
		expect(t.started.length).toBe(before + 1);
		await expect(t.service.test(web.id)).resolves.toMatchObject({ ok: true });
		expect(t.events).toContain(`again ${web.id}`);
		t.registry.askAgain(web.id);
		await t.registry.reconcile();
		expect(t.started.length).toBe(before + 2);
	});

	test("a server that is slow to answer holds up no round that does not ask for servers", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		t.session(web.id);
		let release = () => {};
		t.ssh.held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = t.registry.reconcile();
		await new Promise((r) => setTimeout(r, 10));
		// what a closed tab of this computer waits for
		await t.registry.reconcile({ fresh: true, servers: false });
		release();
		await slow;
		expect(t.started.length).toBeGreaterThan(0);
	});

	test("sessions kept in neod are listed without ssh", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput({ keep: "neod" }), WHO);
		t.session(web.id);
		await t.registry.reconcile();
		expect(t.started).toEqual([]);
		// neod holds no shell of it: the session is over
		expect(t.registry.get("abcdefghij")?.state).toBe("ended");
	});

	test("a create that fails says why on the server's row", async () => {
		const t = rig();
		const web = await t.service.add(t.addInput(), WHO);
		t.ssh.code = 255;
		t.ssh.stderr =
			"ssh: connect to host 192.168.1.50 port 22: Connection refused";
		await expect(t.registry.create({ target: web.id })).rejects.toThrow();
		expect(t.service.get(web.id).last).toMatchObject({
			ok: false,
			text: "web-02 (192.168.1.50:22) cannot be reached: connection refused. Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
		});
	});
});
