import { createRealTerminal, type TerminalDriver } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { terminalSession } from "../db/schema.js";
import { TerminalRegistry } from "./registry.js";

// When a session counts as ended: only on tmux's certain word. The registry runs over the real driver; only ssh is faked.

const open: Db[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.$client.close();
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

	test.each<[string, Answer]>([
		["success with no output", { stdout: "" }],
		[
			"no memory for the socket",
			connectError("Cannot allocate memory") as Answer,
		],
		["a socket that is busy", connectError("Resource temporarily unavailable")],
		["no permission for the socket", connectError("Permission denied")],
		["a line that is cut off", { stdout: "neo-session000:1" }],
		["a line that is something else", { stdout: "Last login: today\n" }],
		["ssh cut off", { code: 255, stdout: "neo-", stderr: "Broken pipe\n" }],
		["the time limit", new Error("Command failed: ssh")],
	])("%s: the session stays", async (_what, answer) => {
		const t = rig();
		const { id } = await t.create();
		t.next.list.push(answer);
		await t.registry.reconcile().catch(() => {});
		expect(t.state(id)).toBe("running");
		expect(t.log).toEqual([]);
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
			expect(t.log).toEqual([]);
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
		expect(t.state(id)).toBe("ended");
	});

	test("does not bring back a killed and removed one", async () => {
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
		await t.registry.remove("latecomer0");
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
