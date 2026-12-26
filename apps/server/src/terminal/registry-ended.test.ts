import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealTerminal, type TerminalDriver } from "@neo/host";
import { TERMINAL_GONE } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { terminalSession } from "../db/schema.js";
import { TerminalRegistry } from "./registry.js";

// When a session counts as ended: only on tmux's certain word. The registry runs over the real driver; only ssh is faked.

const open: Db[] = [];
const dirs: string[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.$client.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function database(): Db {
	const db = openDb(":memory:");
	open.push(db);
	runMigrations(db);
	return db;
}

/** What one ssh with a tmux command gives back; an Error: the call itself failed (a time limit, ssh stopped). */
type Answer = { code?: number; stdout?: string; stderr?: string } | Error;

const SOCKET = "/tmp/tmux-1000/neo";
const SILENT = "terminal target host does not answer (Error)";
const connectError = (why: string): Answer => ({
	code: 1,
	stderr: `error connecting to ${SOCKET} (${why})\n`,
});

/** A host whose tmux has `alive`, reached by the real driver; `next` answers instead of it, once each. */
function rig() {
	const alive = new Set<string>();
	const next: { list: Answer[]; has: Answer[] } = { list: [], has: [] };
	const calls: string[] = [];
	const lineOf = (id: string) => `neo-${id}:1:0:bash:/home/user\n`;
	const hold: { list?: Promise<void> } = {};
	const driver = createRealTerminal({
		loginUser: "user",
		identity: {
			async open() {
				return {
					keyFile: "/run/neo/key",
					knownHostsFile: "/run/neo/known_hosts",
					async dispose() {},
				};
			},
		},
		async exec(_file, args) {
			const remote = args.at(-1) ?? "";
			const id = /neo-([a-z0-9]{10})/.exec(remote)?.[1] ?? "";
			const reply = (answer: Answer) => {
				if (answer instanceof Error) throw answer;
				return { code: 0, stdout: "", stderr: "", ...answer };
			};
			if (remote.includes("'list-sessions'")) {
				calls.push("list");
				// the answer is what was true when it was asked
				const answer = next.list.shift() ?? {
					stdout: [...alive].map(lineOf).join(""),
				};
				await hold.list;
				return reply(answer);
			}
			if (remote.includes("'has-session'")) {
				calls.push(`has ${id}`);
				return reply(
					next.has.shift() ??
						(alive.has(id)
							? {}
							: { code: 1, stderr: `can't find session: neo-${id}\n` }),
				);
			}
			if (remote.includes("'new-session'")) alive.add(id);
			if (remote.includes("'kill-session'")) alive.delete(id);
			return reply({});
		},
	});
	const db = database();
	let now = 1_000_000;
	let n = 0;
	const log: string[] = [];
	const errors: unknown[] = [];
	const registry = new TerminalRegistry({
		db,
		driver,
		user: "user",
		clock: () => now,
		newId: () => `session${String(n++).padStart(3, "0")}`,
		onError: (e) => errors.push(e),
		log: (line) => log.push(line),
	});
	const changes: string[][] = [];
	registry.events.on("change", (list) =>
		changes.push(list.map((s) => s.state)),
	);
	const create = async (name?: string) => {
		const made = await registry.create({ target: "host", name });
		now += 1000;
		return made;
	};
	return {
		registry,
		db,
		alive,
		next,
		calls,
		hold,
		log,
		errors,
		changes,
		create,
		state: (id: string) => registry.get(id)?.state,
	};
}

describe("a listing that misses a session", () => {
	test("one empty listing during a stall, then normal ones: the session never ends", async () => {
		const t = rig();
		const { id } = await t.create("work");
		t.next.list.push({ stdout: "" });
		await t.registry.reconcile();
		expect(t.state(id)).toBe("running");
		await t.registry.reconcile();
		expect(t.registry.get(id)).toMatchObject({
			state: "running",
			name: "work",
		});
		expect(t.calls).toContain(`has ${id}`);
		expect(t.log).toEqual([]);
	});

	test.each<[string, Answer, string[]]>([
		["success with no output", { stdout: "" }, []],
		[
			"no memory for the socket",
			connectError("Cannot allocate memory") as Answer,
			[SILENT],
		],
		[
			"a socket that is busy",
			connectError("Resource temporarily unavailable"),
			[SILENT],
		],
		[
			"no permission for the socket",
			connectError("Permission denied"),
			[SILENT],
		],
		["a line that is cut off", { stdout: "neo-session000:1" }, []],
		["a line that is something else", { stdout: "Last login: today\n" }, []],
		[
			"ssh cut off",
			{ code: 255, stdout: "neo-", stderr: "Broken pipe\n" },
			[SILENT],
		],
		["the time limit", new Error("Command failed: ssh"), [SILENT]],
	])("%s: the session stays", async (_what, answer, logged) => {
		const t = rig();
		const { id } = await t.create();
		t.next.list.push(answer);
		await t.registry.reconcile().catch(() => {});
		expect(t.state(id)).toBe("running");
		expect(t.log).toEqual(logged);
	});

	test.each<[string, Answer]>([
		["a connect error", connectError("Cannot allocate memory")],
		["ssh failing", { code: 255, stderr: "Connection timed out\n" }],
		["the time limit", new Error("Command failed: ssh")],
		["a server that died", { code: 1, stderr: "server exited unexpectedly\n" }],
		["a killed command", { code: 137 }],
	])(
		"asked again and answered with %s: the session stays",
		async (_w, answer) => {
			const t = rig();
			const { id } = await t.create();
			t.next.list.push({ stdout: "" });
			t.next.has.push(answer);
			await t.registry.reconcile();
			expect(t.state(id)).toBe("running");
			expect(t.errors).toHaveLength(1);
			expect(t.log).toEqual([SILENT]);
		},
	);
});

describe("tmux's certain word", () => {
	test.each<[string, Answer, string]>([
		[
			"no such session",
			{ code: 1, stderr: "can't find session: neo-session000\n" },
			"no such session",
		],
		[
			"a server without sessions",
			{ code: 1, stderr: "no current target\n" },
			"no such session",
		],
		[
			"no server",
			{ code: 1, stderr: `no server running on ${SOCKET}\n` },
			"no tmux server runs",
		],
		[
			"a socket that is gone",
			connectError("No such file or directory"),
			"no tmux server runs",
		],
	])(
		"%s ends the session at once, with one line in the log",
		async (_w, answer, said) => {
			const t = rig();
			const { id } = await t.create("private name");
			t.alive.clear();
			t.next.has.push(answer);
			await t.registry.reconcile({ fresh: true });
			expect(t.state(id)).toBe("ended");
			expect(t.log).toEqual([
				`terminal session ${id} on host ended: asked again, ${said}`,
			]);
		},
	);

	test("a shell that exits shows as ended in the same round", async () => {
		const t = rig();
		const { id } = await t.create();
		t.alive.delete(id);
		await t.registry.reconcile({ fresh: true });
		expect(t.state(id)).toBe("ended");
	});

	test("no server is asked about once, for all its sessions", async () => {
		const t = rig();
		const a = await t.create();
		const b = await t.create();
		t.alive.clear();
		t.next.has.push({ code: 1, stderr: `no server running on ${SOCKET}\n` });
		t.calls.length = 0;
		await t.registry.reconcile();
		expect([t.state(a.id), t.state(b.id)]).toEqual(["ended", "ended"]);
		expect(t.calls.filter((c) => c.startsWith("has"))).toHaveLength(1);
	});
});

describe("an ended row whose session a listing shows", () => {
	/** As the wrong listing left it on a real host: the row ended, the session alive. */
	const wronglyEnded = async () => {
		const t = rig();
		const made = await t.create("work");
		t.db.update(terminalSession).set({ state: "ended" }).run();
		return { t, id: made.id };
	};

	test("runs again, in the same row under the same name, and the page is told", async () => {
		const { t, id } = await wronglyEnded();
		t.changes.length = 0;
		await t.registry.reconcile();
		expect(t.registry.list()).toHaveLength(1);
		expect(t.registry.get(id)).toMatchObject({
			state: "running",
			name: "work",
		});
		expect(t.changes).toEqual([["running"]]);
		expect(t.log).toEqual([
			`terminal session ${id} on host is running again: a listing shows it`,
		]);
	});

	test("removed by the owner, it comes back under a readable name", async () => {
		const { t, id } = await wronglyEnded();
		await t.registry.remove(id);
		await t.registry.reconcile();
		expect(t.registry.get(id)).toMatchObject({
			state: "running",
			name: `Session ${id.slice(0, 4)}`,
		});
	});

	test("another target's listing does not speak for it", async () => {
		const { t, id } = await wronglyEnded();
		t.db.update(terminalSession).set({ target: "dev-box" }).run();
		await t.registry.reconcile();
		expect(t.state(id)).toBe("ended");
		expect(t.registry.list()).toHaveLength(1);
	});
});

describe("a listing asked before the owner ended a session", () => {
	const held = () => {
		let release = () => {};
		const promise = new Promise<void>((resolve) => {
			release = resolve;
		});
		return { promise, release: () => release() };
	};

	test("does not bring back a killed one", async () => {
		const t = rig();
		const { id } = await t.create();
		const gate = held();
		t.hold.list = gate.promise;
		const round = t.registry.reconcile();
		await new Promise((r) => setImmediate(r));
		await t.registry.kill(id);
		gate.release();
		await round;
		expect(t.state(id)).toBeUndefined();
	});

	test("does not bring back a killed one that was made while the listing was out", async () => {
		const t = rig();
		const gate = held();
		t.hold.list = gate.promise;
		// made while the listing is out: not among the rows the round started with
		t.alive.add("latecomer0");
		const round = t.registry.reconcile();
		await new Promise((r) => setImmediate(r));
		t.db
			.insert(terminalSession)
			.values({
				id: "latecomer0",
				name: "late",
				target: "host",
				user: "user",
				cwd: "/",
				createdAt: 2_000_000,
				lastActivityAt: 2_000_000,
				scrollbackLines: 100,
			})
			.run();
		await t.registry.kill("latecomer0");
		gate.release();
		await round;
		expect(t.registry.list()).toEqual([]);
	});
});

describe("a saved server", () => {
	const SERVER = "srv-0a1b2c3d";

	test("is not asked about further sessions once one question fails", async () => {
		const db = database();
		const asked: string[] = [];
		for (const id of ["aaaaaaaaaa", "bbbbbbbbbb"])
			db.insert(terminalSession)
				.values({
					id,
					name: id,
					target: SERVER,
					user: "user",
					cwd: "/",
					createdAt: 1,
					lastActivityAt: 1,
					scrollbackLines: 100,
				})
				.run();
		const registry = new TerminalRegistry({
			db,
			driver: {
				list: async () => [],
				has: async (id: string) => {
					asked.push(id);
					throw new Error("refused");
				},
			} as Partial<TerminalDriver> as TerminalDriver,
			user: "user",
			clock: () => 1_000_000,
		});
		await registry.reconcile();
		expect(asked).toEqual(["aaaaaaaaaa"]);
		expect(registry.list().map((s) => s.state)).toEqual(["running", "running"]);
		expect([...registry.unreachable()]).toEqual([SERVER]);
		// and it waits like after a listing that failed
		await registry.reconcile();
		expect(asked).toEqual(["aaaaaaaaaa"]);
	});
});

// Exit 127 is what a shell says when a program is not there, and also when one cannot be loaded for a moment.
describe("a saved server that exits 127", () => {
	const SERVER = "srv-0a1b2c3d";
	const LOADER =
		"tmux: error while loading shared libraries: libevent_core-2.1.so.7: cannot open shared object file: Cannot allocate memory\n";

	/** The server over the real driver, resolved as `ssh-servers/targets.ts` does; `server.tmux` is how its tmux answers. */
	function serverRig() {
		const server = {
			tmux: "there" as "there" | "unloadable" | "gone",
			present: true,
		};
		const alive = new Set<string>();
		const missing: string[] = [];
		const log: string[] = [];
		const shells: Array<() => void> = [];
		const dir = mkdtempSync(join(tmpdir(), "neo-ended-test-"));
		dirs.push(dir);
		const db = database();
		let now = 1_000_000;
		let n = 0;
		const start = () => {
			const driver = createRealTerminal({
				loginUser: "user",
				identity: {
					async open() {
						// this host's, which every round lists too
						return {
							keyFile: "/run/neo/key",
							knownHostsFile: "/run/neo/known_hosts",
							async dispose() {},
						};
					},
				},
				pinnedKeyDir: dir,
				tmuxConf: async () => null,
				resolver: {
					resolve: async () => ({
						host: "192.168.1.50",
						port: 22,
						user: "user",
						hostKeyAlias: null,
						server: {
							endpoint: {
								address: "192.168.1.50",
								port: 22,
								user: "user",
								signIn: { kind: "key", privateKey: "planted\n" },
								hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA",
							},
							...(server.present
								? { keep: "tmux" as const }
								: { keep: "neod" as const, noTmux: true }),
						},
					}),
					targets: async () => [],
					tmuxMissing(target) {
						missing.push(target);
						server.present = false;
					},
				},
				async exec(_file, args) {
					const remote = args.at(-1) ?? "";
					const said = (code: number, stdout = "", stderr = "") => ({
						code,
						stdout,
						stderr,
					});
					if (args.includes("user@localhost"))
						return said(1, "", "no server running on /tmp/tmux-1000/neo\n");
					if (remote.includes("command -v tmux"))
						return said(
							0,
							`neo-tmux:${server.tmux === "gone" ? "missing" : "there"}\n`,
						);
					if (server.tmux === "gone")
						return said(127, "", "sh: 1: tmux: not found\n");
					if (server.tmux === "unloadable") return said(127, "", LOADER);
					const id = /neo-([a-z0-9]{10})/.exec(remote)?.[1] ?? "";
					if (remote.includes("'list-sessions'"))
						return said(
							0,
							[...alive].map((s) => `neo-${s}:1:0:bash:/home/user\n`).join(""),
						);
					if (remote.includes("'has-session'"))
						return alive.has(id)
							? said(0)
							: said(1, "", `can't find session: neo-${id}\n`);
					if (remote.includes("'new-session'")) alive.add(id);
					return said(0);
				},
				// a login shell that shows its prompt and stays until the test ends it
				spawnPty: (() => {
					const exits: Array<(e: { exitCode: number }) => void> = [];
					shells.push(() => {
						for (const cb of exits) cb({ exitCode: 0 });
					});
					return {
						onData(cb: (data: string) => void) {
							setImmediate(() => cb("$ "));
							return { dispose() {} };
						},
						onExit: (cb: (e: { exitCode: number }) => void) =>
							void exits.push(cb),
						kill() {},
					};
				}) as never,
			});
			return new TerminalRegistry({
				db,
				driver,
				user: "user",
				clock: () => now,
				newId: () => `session${String(n++).padStart(3, "0")}`,
				log: (line) => log.push(line),
			});
		};
		let registry = start();
		return {
			server,
			alive,
			missing,
			log,
			shells,
			get registry() {
				return registry;
			},
			restart() {
				registry = start();
			},
			create: async () => {
				const made = await registry.create({ target: SERVER });
				now += 1000;
				return made.id;
			},
			/** A round after the wait of a server that did not answer. */
			async round() {
				now += 3_600_000;
				await registry.reconcile();
			},
			state: (id: string) => registry.get(id)?.state,
		};
	}

	test("a tmux that cannot be loaded for a moment ends nothing and leaves the server in tmux", async () => {
		const t = serverRig();
		const id = await t.create();
		t.server.tmux = "unloadable";
		await t.round();
		expect(t.state(id)).toBe("running");
		expect(t.missing).toEqual([]);
		expect(t.registry.get(id)?.answering?.state).toBe("silent");
		t.server.tmux = "there";
		await t.round();
		expect(t.registry.get(id)).toMatchObject({ state: "running" });
		expect(t.registry.get(id)?.answering).toBeUndefined();
	});

	test("tmux that is really not found ends no session neod knew in it, until the server says it is gone", async () => {
		const t = serverRig();
		const id = await t.create();
		t.server.tmux = "gone";
		await t.round();
		await t.round();
		expect(t.missing).toContain(SERVER);
		expect(t.state(id)).toBe("running");
		expect(t.registry.get(id)?.answering?.state).toBe("silent");
		// the program is back, the session is not
		t.server.tmux = "there";
		t.alive.clear();
		await t.round();
		expect(t.state(id)).toBe("ended");
	});

	test("a server that lost tmux: only the sessions that were in it count as not answering", async () => {
		const t = serverRig();
		const inTmux = await t.create();
		t.server.tmux = "gone";
		const plain = await t.create();
		let told: (string | undefined)[] = [];
		t.registry.events.on("change", (list) => {
			told = list.map((session) => session.answering?.state);
		});
		await t.round();
		expect(told).toEqual(["silent", undefined]);
		expect(t.registry.get(plain)).toMatchObject({ state: "running" });
		expect(t.registry.get(plain)?.answering).toBeUndefined();
		// the server does answer: new sessions start there, and it is not shown as unreachable
		expect(t.registry.unreachable().has(SERVER)).toBe(false);
		// still asked later and later: every question is a sign-in
		await t.round();
		expect(t.registry.get(inTmux)?.answering).toEqual({
			state: "silent",
			retrySeconds: 60,
		});
		await expect(t.registry.kill(inTmux)).rejects.toThrow(
			`tmux was not found on ${SERVER}, so the session could not be killed; it may still be running there`,
		);
		expect(t.state(inTmux)).toBe("running");
		// tmux is back and the server was tested again
		t.server.tmux = "there";
		t.server.present = true;
		await t.round();
		expect(told).toEqual([undefined, undefined]);
	});

	test("a server without tmux keeps plain shells: they end with their shell, without a question", async () => {
		const t = serverRig();
		t.server.tmux = "gone";
		const id = await t.create();
		await t.round();
		expect(t.state(id)).toBe("running");
		t.shells[0]?.();
		await t.round();
		expect(t.state(id)).toBe("ended");
	});

	test("after a restart of neod its own shells have ended, also behind a session that cannot be asked about", async () => {
		const t = serverRig();
		const inTmux = await t.create();
		t.server.tmux = "gone";
		const plain = await t.create();
		t.restart();
		await t.round();
		expect(t.state(inTmux)).toBe("running");
		expect(t.state(plain)).toBe("ended");
	});
});

describe("what the log holds", () => {
	test("one line when a target turns silent and one when it answers again, never what was said", async () => {
		const t = rig();
		await t.create();
		t.next.list.push(
			{ code: 1, stderr: "said by the other computer\n" },
			{ code: 1, stderr: "said by the other computer\n" },
		);
		for (let i = 0; i < 3; i++) await t.registry.reconcile().catch(() => {});
		expect(t.log).toEqual([SILENT, "terminal target host answers again"]);
	});

	test("says why the owner or a change of targets ended a session", async () => {
		const t = rig();
		const { id } = await t.create();
		t.next.list.push({ code: 1, stderr: "x" });
		await t.registry.remove(id, { forget: true });
		const other = await t.create();
		t.registry.endTarget("host");
		expect(t.log).toEqual([
			`terminal session ${id} on host ended: forgotten by the owner`,
			`terminal session ${other.id} on host ended: the target was removed`,
		]);
		// what an open tab is told: taken off the list is not ended by the owner
		expect(t.registry.goneBy(id)).toBe(TERMINAL_GONE.forgotten);
		expect(t.registry.goneBy(other.id)).toBeUndefined();
	});
});
